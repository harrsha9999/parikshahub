import { systemClock } from "@ph/clock";
import { causedBy, createPool, log, runConsumer, type ConsumerOptions } from "@ph/messaging";
import { config, QUEUES } from "./config.js";
import { handleRegistrationEvent, REGISTRATION_EVENTS } from "./events.js";
import { executeRun } from "./runs.js";

/**
 * Allocation's workers. WORKER picks which one this container runs, so each kind scales on its own:
 *   WORKER=events     keeps the candidate copy in step with registration's events
 *   WORKER=allocator  executes allocation runs, one at a time (a run is one long transaction)
 *
 * Crash-only: if the broker connection drops, the process exits and Docker restarts it. Correctness comes from the
 * inbox (redelivery is safe), not from clever reconnection code.
 */
const kind = process.env.WORKER;
const pool = createPool(config.databaseUrl, 10);

const workers: Record<string, ConsumerOptions> = {
  events: {
    queue: QUEUES.registrationEvents,
    bindings: REGISTRATION_EVENTS,
    prefetch: 20,
    handler: handleRegistrationEvent,
  },
  allocator: {
    queue: QUEUES.runs,
    prefetch: 1,
    handler: async (message, tx) => {
      const { runId } = message.data as { runId: string };
      await tx.query(`update allocation_runs set status = 'running' where id = $1 and status = 'queued'`, [runId]);
      await executeRun(tx, runId, causedBy(message), systemClock);
    },
  },
};

const options = kind ? workers[kind] : undefined;
if (!options) {
  log.error({ kind }, "set WORKER to one of: " + Object.keys(workers).join(", "));
  process.exit(2);
}

const consumer = await runConsumer(pool, config.amqpUrl, options);
process.on("SIGTERM", () => void consumer.stop());
const err = await consumer.closed;
log.warn({ err }, "broker connection closed; exiting so Docker restarts this worker");
await pool.end().catch(() => undefined);
process.exit(err ? 1 : 0);
