import { createPool, log, runConsumer } from "@ph/messaging";
import { config } from "./config.js";
import { handleEvent, PROJECTED_EVENTS } from "./projection.js";

/** The projector: builds the read model from events (cycle clocks, results revisions loaded before their minute). */
const pool = createPool(config.databaseUrl, 8);
const consumer = await runConsumer(pool, config.amqpUrl, {
  queue: "public-read.projector",
  bindings: PROJECTED_EVENTS,
  prefetch: 1,
  handler: handleEvent,
});
process.on("SIGTERM", () => void consumer.stop());
const err = await consumer.closed;
log.warn({ err }, "broker connection closed; exiting so Docker restarts this worker");
await pool.end().catch(() => undefined);
process.exit(err ? 1 : 0);
