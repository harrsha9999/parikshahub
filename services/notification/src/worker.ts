import { createClient, type RedisClientType } from "redis";
import { systemClock } from "@ph/clock";
import { createPool, log, newCause, runConsumer, type ConsumerOptions } from "@ph/messaging";
import { sendBatch, sweepOnce } from "./candidates.js";
import { config, QUEUES } from "./config.js";
import { dispatchOnce } from "./departments.js";
import { handleEvent, NOTIFY_EVENTS } from "./events.js";

/**
 * Notification workers, one kind per container:
 *   WORKER=events      who to tell (results published, candidates moved) and contact details
 *   WORKER=sms         sends SMS batches within the vendor's 100/s (shared limit in Redis)
 *   WORKER=whatsapp    sends WhatsApp batches
 *   WORKER=sweeper     every 5 s: no receipt in time -> the other channel, once; both failed -> alert
 *   WORKER=dispatcher  every 2 s: signed department webhooks, in order, with back-off for up to 48 hours
 */
const kind = process.env.WORKER ?? "";
const pool = createPool(config.databaseUrl, 10);

async function loop(name: string, everyMs: number, pass: () => Promise<unknown>) {
  let running = true;
  process.on("SIGTERM", () => (running = false));
  log.info(`${name} started`);
  while (running) {
    await pass().catch((err) => log.warn({ err }, `${name} pass failed`));
    await new Promise((r) => setTimeout(r, everyMs));
  }
  await pool.end();
  process.exit(0);
}

if (kind === "sweeper") await loop("notification sweeper", 5000, () => sweepOnce(pool, newCause(), systemClock));
if (kind === "dispatcher") await loop("department webhook dispatcher", 2000, () => dispatchOnce(pool));

let options: ConsumerOptions | undefined;
if (kind === "events") {
  options = { queue: "notification.events", bindings: NOTIFY_EVENTS, prefetch: 1, handler: handleEvent };
} else if (kind === "sms" || kind === "whatsapp") {
  const redis = createClient({ url: config.redisUrl }) as RedisClientType;
  redis.on("error", (err: Error) => log.warn({ err: err.message }, "redis error"));
  await redis.connect();
  const channel = kind;
  options = {
    queue: QUEUES[channel],
    prefetch: 1,
    handler: async (message) => {
      const { notificationIds } = message.data as { notificationIds: string[] };
      await sendBatch(pool, redis, channel, notificationIds);
    },
  };
}
if (!options) {
  log.error({ kind }, "set WORKER to events, sms, whatsapp, sweeper or dispatcher");
  process.exit(2);
}
const consumer = await runConsumer(pool, config.amqpUrl, options);
process.on("SIGTERM", () => void consumer.stop());
const err = await consumer.closed;
log.warn({ err }, "broker connection closed; exiting so Docker restarts this worker");
await pool.end().catch(() => undefined);
process.exit(err ? 1 : 0);
