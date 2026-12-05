import { createPool, log, runConsumer } from "@ph/messaging";
import { config } from "./config.js";
import { handleEvent, RESULT_INPUT_EVENTS } from "./events.js";
import { publishDueOnce } from "./publish.js";

/**
 * Results' workers, one kind per container:
 *   WORKER=events     date of birth, cycle clocks, and building merit lists when marks are normalised
 *   WORKER=publisher  every second: revisions whose minute has come become published (and are announced)
 */
const kind = process.env.WORKER;
const pool = createPool(config.databaseUrl, 8);

if (kind === "publisher") {
  let running = true;
  process.on("SIGTERM", () => (running = false));
  log.info("results publisher started");
  while (running) {
    await publishDueOnce(pool).catch((err) => log.warn({ err }, "publisher pass failed"));
    await new Promise((r) => setTimeout(r, 1000));
  }
  await pool.end();
  process.exit(0);
}

if (kind !== "events") {
  log.error({ kind }, "set WORKER to events or publisher");
  process.exit(2);
}
const consumer = await runConsumer(pool, config.amqpUrl, {
  queue: "results.inputs",
  bindings: RESULT_INPUT_EVENTS,
  prefetch: 1,
  handler: handleEvent,
});
process.on("SIGTERM", () => void consumer.stop());
const err = await consumer.closed;
log.warn({ err }, "broker connection closed; exiting so Docker restarts this worker");
await pool.end().catch(() => undefined);
process.exit(err ? 1 : 0);
