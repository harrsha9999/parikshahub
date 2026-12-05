import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import amqp, { type ChannelModel, type ConfirmChannel } from "amqplib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ManualClock } from "@ph/clock";
import {
  Broker,
  createEnvelope,
  createPool,
  deadLetterQueueName,
  DIRECT_TO_QUEUE,
  inTransaction,
  newCause,
  OutboxRelay,
  publishEvent,
  retryQueueName,
  runConsumer,
  runMessagingMigrations,
  sendJob,
  type Envelope,
  type RunningConsumer,
} from "@ph/messaging";

/**
 * Integration tests against real Postgres and RabbitMQ (docker compose up -d postgres rabbitmq).
 * Each run gets its own database and its own queue names, and drops the database at the end.
 */
const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? "postgres://admin:local-admin-pw@127.0.0.1:55432/postgres";
const AMQP_URL = process.env.AMQP_URL ?? "amqp://parikshahub:local-rabbit-pw@127.0.0.1:5672";

const runId = randomUUID().slice(0, 8);
const dbName = `msgtest_${runId}`;
const databaseUrl = ADMIN_URL.replace(/\/[^/]*$/, `/${dbName}`);
const RETRIES = [200, 400, 800] as const;
const clock = new ManualClock("2027-02-01T05:00:00Z");

let admin: pg.Pool;
let pool: pg.Pool;
let broker: Broker;
let amqpConn: ChannelModel;
let rawChannel: ConfirmChannel;
const consumers: RunningConsumer[] = [];
const children: ChildProcess[] = [];
const declaredQueues: string[] = [];

const queueName = (name: string) => {
  const queue = `test.${runId}.${name}`;
  declaredQueues.push(queue, deadLetterQueueName(queue), ...RETRIES.map((d) => retryQueueName(queue, d)));
  return queue;
};

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`create database ${dbName}`);
  pool = createPool(databaseUrl, 20);
  await runMessagingMigrations(pool);
  await pool.query(`create table effects (id serial primary key, message_id uuid not null, note text)`);
  broker = new Broker(AMQP_URL);
  amqpConn = await amqp.connect(AMQP_URL);
  rawChannel = await amqpConn.createConfirmChannel();
});

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  for (const consumer of consumers) await consumer.stop();
  for (const queue of declaredQueues) await rawChannel.deleteQueue(queue).catch(() => undefined);
  await amqpConn?.close().catch(() => undefined);
  await broker?.close();
  await pool?.end();
  await admin?.query(`drop database if exists ${dbName} with (force)`);
  await admin?.end();
});

// ---- helpers --------------------------------------------------------------------------------------------------

async function effectsFor(messageId: string): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(`select count(*) as n from effects where message_id = $1`, [messageId]);
  return Number(rows[0]?.n ?? 0);
}

async function waitFor(check: () => Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

async function queueDepth(queue: string): Promise<number> {
  return (await rawChannel.checkQueue(queue)).messageCount;
}

/** Put raw bytes into a queue, as a broker redelivery or a bad producer would. */
async function putRaw(queue: string, body: Buffer | string): Promise<void> {
  rawChannel.publish(DIRECT_TO_QUEUE, queue, Buffer.from(body), { persistent: true });
  await rawChannel.waitForConfirms();
}

function testMessage(aggregateId = "applicant-1"): Envelope<{ amount: number }> {
  return createEnvelope(
    { type: "test.happened", cycleId: "cycle-test", aggregateId, data: { amount: 500 } },
    newCause(),
    clock,
  );
}

async function startConsumer(queue: string, handler: Parameters<typeof runConsumer>[2]["handler"], bindings?: string[]) {
  const consumer = await runConsumer(pool, AMQP_URL, {
    queue,
    handler,
    retryDelaysMs: RETRIES,
    ...(bindings ? { bindings } : {}),
  });
  consumers.push(consumer);
  return consumer;
}

const recordEffect = async (message: Envelope, tx: pg.PoolClient) => {
  await tx.query(`insert into effects (message_id, note) values ($1, 'ok')`, [message.id]);
};

// ---- tests ----------------------------------------------------------------------------------------------------

describe("outbox", () => {
  it("delivers an event saved in a transaction, end to end, and marks it published", async () => {
    const queue = queueName("e2e");
    const type = `test.e2e_${runId}`;
    await startConsumer(queue, recordEffect, [type]);

    const event = await inTransaction(pool, (tx) =>
      publishEvent(tx, { type, cycleId: "cycle-test", aggregateId: "applicant-1", data: { amount: 500 } }, newCause(), clock),
    );
    await new OutboxRelay(pool, broker).relayOnce();

    await waitFor(async () => (await effectsFor(event.id)) === 1, "event handled");
    const { rows } = await pool.query(`select published_at from outbox where message_id = $1`, [event.id]);
    expect(rows[0].published_at).not.toBeNull();
  });

  it("sends nothing when the transaction rolls back", async () => {
    const before = await pool.query(`select count(*) as n from outbox`);
    await expect(
      inTransaction(pool, async (tx) => {
        await sendJob(tx, "nowhere", { type: "test.never_sent", cycleId: "c", aggregateId: "a", data: {} }, newCause(), clock);
        throw new Error("business rule broken after the message was written");
      }),
    ).rejects.toThrow();
    const after = await pool.query(`select count(*) as n from outbox`);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });
});

describe("inbox", () => {
  it("a message delivered three times takes effect once", async () => {
    const queue = queueName("dupes");
    await startConsumer(queue, recordEffect);
    const message = testMessage();
    for (let i = 0; i < 3; i++) await putRaw(queue, JSON.stringify(message));

    await waitFor(async () => (await queueDepth(queue)) === 0, "all three deliveries consumed");
    await new Promise((r) => setTimeout(r, 300));
    expect(await effectsFor(message.id)).toBe(1);
  });

  it("a relay that crashed after sending but before marking resends, and the duplicate is dropped", async () => {
    const queue = queueName("relay-crash");
    await startConsumer(queue, recordEffect);
    const job = await inTransaction(pool, (tx) =>
      sendJob(tx, queue, { type: "test.job", cycleId: "c", aggregateId: "a", data: {} }, newCause(), clock),
    );

    // The crashed relay's work: the message reached RabbitMQ, but the row was never marked published.
    await putRaw(queue, JSON.stringify(job));
    await waitFor(async () => (await effectsFor(job.id)) === 1, "first copy handled");

    // After restart, the relay sees the row still unpublished and sends it again.
    const sent = await new OutboxRelay(pool, broker, { batchSize: 1000 }).relayOnce();
    expect(sent).toBeGreaterThanOrEqual(1);
    await waitFor(async () => (await queueDepth(queue)) === 0, "second copy consumed");
    await new Promise((r) => setTimeout(r, 300));
    expect(await effectsFor(job.id)).toBe(1);
  });
});

describe("retries and dead letters", () => {
  it("retries a failing handler with back-off, then takes effect once", async () => {
    const queue = queueName("flaky");
    let calls = 0;
    await startConsumer(queue, async (message, tx) => {
      calls++;
      if (calls <= 2) throw new Error("database briefly unavailable");
      await recordEffect(message, tx);
    });
    const message = testMessage();
    await putRaw(queue, JSON.stringify(message));

    await waitFor(async () => (await effectsFor(message.id)) === 1, "handled after retries");
    expect(calls).toBe(3);
  });

  it("a message that always fails ends in the DLQ and does not block the one behind it", async () => {
    const queue = queueName("poison");
    await startConsumer(queue, async (message, tx) => {
      if (message.aggregateId === "bad") throw new Error("always fails");
      await recordEffect(message, tx);
    });
    const bad = testMessage("bad");
    const good = testMessage("good");
    await putRaw(queue, JSON.stringify(bad));
    await putRaw(queue, JSON.stringify(good));

    await waitFor(async () => (await effectsFor(good.id)) === 1, "good message handled");
    await waitFor(async () => (await queueDepth(deadLetterQueueName(queue))) === 1, "bad message dead-lettered");
    expect(await effectsFor(bad.id)).toBe(0);
  });

  it("an unreadable message goes straight to the DLQ and does not block anything", async () => {
    const queue = queueName("corrupt");
    await startConsumer(queue, recordEffect);
    const good = testMessage();
    await putRaw(queue, "\u0000\u0001 this is not json");
    await putRaw(queue, JSON.stringify(good));

    await waitFor(async () => (await effectsFor(good.id)) === 1, "good message handled");
    await waitFor(async () => (await queueDepth(deadLetterQueueName(queue))) === 1, "corrupt message dead-lettered");
  });
});

describe("a worker killed mid-message", () => {
  const childScript = fileURLToPath(new URL("./kill-child.mjs", import.meta.url));

  function startChild(queue: string, mode: "hang" | "normal"): Promise<ChildProcess> {
    const child = spawn(process.execPath, [childScript], {
      env: { ...process.env, DATABASE_URL: databaseUrl, AMQP_URL, QUEUE: queue, MODE: mode, LOG_LEVEL: "warn" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(child);
    return new Promise((resolve, reject) => {
      child.stdout!.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes(mode === "hang" ? "IN_HANDLER" : "READY")) resolve(child);
      });
      child.on("exit", (code) => reject(new Error(`child exited early with code ${code}`)));
    });
  }

  it("leaves no effect when killed before commit, and exactly one after a restart", async () => {
    const queue = queueName("killed");
    const message = testMessage();

    // Declare the queue once so the message has somewhere to wait, then start the worker.
    const declare = await runConsumer(pool, AMQP_URL, { queue, retryDelaysMs: RETRIES, handler: async () => {} });
    await declare.stop();
    await putRaw(queue, JSON.stringify(message));

    const victim = await startChild(queue, "hang");
    victim.kill("SIGKILL");
    await new Promise<void>((r) => victim.once("exit", () => r()));

    // The effect was written but never committed, so it must not exist.
    expect(await effectsFor(message.id)).toBe(0);

    // A new copy of the worker picks the message up again and finishes it.
    await startChild(queue, "normal");
    await waitFor(async () => (await effectsFor(message.id)) === 1, "redelivered and handled");
    await new Promise((r) => setTimeout(r, 300));
    expect(await effectsFor(message.id)).toBe(1);
    const inbox = await pool.query(`select count(*) as n from inbox where message_id = $1`, [message.id]);
    expect(Number(inbox.rows[0].n)).toBe(1);
  });
});
