import type { Clock } from "@ph/clock";
import type { PoolClient, Pool } from "pg";
import { Broker, DIRECT_TO_QUEUE, EVENTS_EXCHANGE } from "./broker.js";
import { createEnvelope, type Cause, type Envelope, type NewMessage } from "./envelope.js";
import { log } from "./log.js";

/**
 * Record an event to announce, inside the caller's transaction. Nothing is sent yet: if the transaction rolls back,
 * the event disappears with the change it describes, so state and announcements never disagree.
 */
export async function publishEvent<T>(
  tx: PoolClient,
  message: NewMessage<T>,
  cause: Cause,
  clock: Clock,
): Promise<Envelope<T>> {
  const envelope = createEnvelope(message, cause, clock);
  await insertOutboxRow(tx, EVENTS_EXCHANGE, envelope.type, envelope);
  return envelope;
}

/**
 * Record many events at once (one statement), inside the caller's transaction. For bulk changes such as an admit card
 * release, where one event per card would otherwise mean one insert per card.
 */
export async function publishEvents<T>(tx: PoolClient, messages: NewMessage<T>[], cause: Cause, clock: Clock): Promise<number> {
  if (messages.length === 0) return 0;
  const envelopes = messages.map((m) => createEnvelope(m, cause, clock));
  for (let i = 0; i < envelopes.length; i += 5000) {
    const part = envelopes.slice(i, i + 5000);
    await tx.query(
      `insert into outbox (message_id, exchange, routing_key, envelope)
       select m, $1, r, e::jsonb from unnest($2::uuid[], $3::text[], $4::text[]) as t(m, r, e)`,
      [EVENTS_EXCHANGE, part.map((e) => e.id), part.map((e) => e.type), part.map((e) => JSON.stringify(e))],
    );
  }
  return envelopes.length;
}

/** Record a job for a specific worker queue (e.g. "cards.generate.urgent"), inside the caller's transaction. */
export async function sendJob<T>(
  tx: PoolClient,
  queue: string,
  message: NewMessage<T>,
  cause: Cause,
  clock: Clock,
): Promise<Envelope<T>> {
  const envelope = createEnvelope(message, cause, clock);
  await insertOutboxRow(tx, DIRECT_TO_QUEUE, queue, envelope);
  return envelope;
}

async function insertOutboxRow(tx: PoolClient, exchange: string, routingKey: string, envelope: Envelope): Promise<void> {
  await tx.query(
    `insert into outbox (message_id, exchange, routing_key, envelope) values ($1, $2, $3, $4)`,
    [envelope.id, exchange, routingKey, JSON.stringify(envelope)],
  );
}

export interface OutboxRelayOptions {
  /** Rows sent per round. */
  batchSize?: number;
  /** Pause between rounds when the outbox is empty. */
  idleDelayMs?: number;
  /** Pause after a failure (broker down, database down), doubling up to maxBackoffMs. */
  backoffMs?: number;
  maxBackoffMs?: number;
}

interface OutboxRow {
  seq: string;
  exchange: string;
  routing_key: string;
  envelope: Envelope;
}

/**
 * Sends outbox rows to RabbitMQ in order and marks them published once RabbitMQ confirms it has stored them.
 *
 * Crash between "RabbitMQ confirmed" and "row marked": the row is still unpublished, so it is sent again on restart.
 * That duplicate is expected; consumers drop it through their inbox. Delivery is therefore at least once, and the
 * effect exactly once.
 *
 * FOR UPDATE SKIP LOCKED lets several relays (several copies of a service) share one outbox without sending the
 * same row at the same time.
 */
export class OutboxRelay {
  private running = false;
  private stopped: Promise<void> = Promise.resolve();
  private readonly batchSize: number;
  private readonly idleDelayMs: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;

  constructor(
    private readonly pool: Pool,
    private readonly broker: Broker,
    options: OutboxRelayOptions = {},
  ) {
    this.batchSize = options.batchSize ?? 100;
    this.idleDelayMs = options.idleDelayMs ?? 200;
    this.backoffMs = options.backoffMs ?? 500;
    this.maxBackoffMs = options.maxBackoffMs ?? 15_000;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = this.loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.stopped;
  }

  /** Send one batch. Returns how many rows were published. Exposed for tests and for draining at shutdown. */
  async relayOnce(): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const { rows } = await client.query<OutboxRow>(
        `select seq, exchange, routing_key, envelope
           from outbox
          where published_at is null
          order by seq
          limit $1
          for update skip locked`,
        [this.batchSize],
      );
      if (rows.length === 0) {
        await client.query("commit");
        return 0;
      }

      const channel = await this.broker.confirmChannel();
      for (const row of rows) {
        channel.publish(row.exchange, row.routing_key, Buffer.from(JSON.stringify(row.envelope)), {
          persistent: true,
          messageId: row.envelope.id,
          type: row.envelope.type,
          contentType: "application/json",
          headers: { "x-trace-id": row.envelope.traceId },
        });
      }
      // Resolves only when RabbitMQ has confirmed every message above; rejects if any was refused.
      await channel.waitForConfirms();

      await client.query(
        `update outbox set published_at = now(), publish_attempts = publish_attempts + 1 where seq = any($1::bigint[])`,
        [rows.map((r) => r.seq)],
      );
      await client.query("commit");
      log.debug({ count: rows.length }, "outbox batch published");
      return rows.length;
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async loop(): Promise<void> {
    let backoff = this.backoffMs;
    while (this.running) {
      try {
        const sent = await this.relayOnce();
        backoff = this.backoffMs;
        if (sent < this.batchSize) await sleep(this.idleDelayMs);
      } catch (err) {
        log.warn({ err, retryInMs: backoff }, "outbox relay failed; messages stay in the outbox and will be retried");
        await this.broker.close();
        await sleep(backoff);
        backoff = Math.min(backoff * 2, this.maxBackoffMs);
      }
    }
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
