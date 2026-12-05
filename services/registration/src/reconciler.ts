import { createPool, log, newCause, withTrace } from "@ph/messaging";
import { config } from "./config.js";
import { reconcileOnce } from "./payments.js";

/**
 * The payment reconciler worker: the safety net for gateway timeouts and lost callbacks. Runs as its own container
 * so it can be scaled, stopped or killed independently. Every pass is idempotent, so two copies running at once only
 * repeat harmless checks.
 */
const pool = createPool(config.databaseUrl, 5);
let running = true;
process.on("SIGTERM", () => (running = false));
process.on("SIGINT", () => (running = false));

log.info({ everyMs: config.reconcileIntervalMs, afterMs: config.reconcileAfterMs }, "payment reconciler started");
while (running) {
  const cause = newCause();
  try {
    const result = await withTrace({ traceId: cause.traceId }, () => reconcileOnce(pool, cause));
    if (result.checked || result.refunded) log.info(result, "reconcile pass");
  } catch (err) {
    log.warn({ err }, "reconcile pass failed; next pass will retry");
  }
  await new Promise((r) => setTimeout(r, config.reconcileIntervalMs));
}
await pool.end();
