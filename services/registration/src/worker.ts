import { createPool, log, runConsumer } from "@ph/messaging";
import { config } from "./config.js";
import { handleObjectionEvent, OBJECTION_EVENTS } from "./events.js";

/**
 * Registration's event consumer (WORKER=events): objection payments requested and objections upheld, from
 * evaluation. Crash-only: on a lost broker connection it exits and Docker restarts it.
 */
const pool = createPool(config.databaseUrl, 8);
const consumer = await runConsumer(pool, config.amqpUrl, {
  queue: "registration.evaluation-events",
  bindings: OBJECTION_EVENTS,
  prefetch: 20,
  handler: handleObjectionEvent,
});
process.on("SIGTERM", () => void consumer.stop());
const err = await consumer.closed;
log.warn({ err }, "broker connection closed; exiting so Docker restarts this worker");
await pool.end().catch(() => undefined);
process.exit(err ? 1 : 0);
