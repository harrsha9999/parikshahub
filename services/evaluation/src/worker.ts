import { systemClock } from "@ph/clock";
import { causedBy, createPool, cycleClock, log, runConsumer, type ConsumerOptions } from "@ph/messaging";
import { createStorage, storageFromEnv } from "@ph/storage";
import { BUCKETS, config, QUEUES } from "./config.js";
import { coordinateOnce } from "./normalisation.js";
import { handleRegistrationEvent } from "./objections.js";
import { scoreSheets } from "./scoring.js";
import { ingestSheet } from "./sheets.js";

/**
 * Evaluation's workers, one kind per container so each scales on its own:
 *   WORKER=ingest  reads newly uploaded sheets (quarantine, review queue, attendance and duplicate checks)
 *   WORKER=scorer  scores batches of sheets against an answer key version
 * Crash-only: on a lost broker connection the process exits and Docker restarts it.
 */
const kind = process.env.WORKER;
const pool = createPool(config.databaseUrl, 12);
const storage = createStorage(storageFromEnv(BUCKETS.sheets));

const workers: Record<string, ConsumerOptions> = {
  ingest: {
    queue: QUEUES.ingest,
    prefetch: 10,
    handler: async (message, tx) => {
      const { sheetId } = message.data as { sheetId: string };
      await ingestSheet(tx, storage, sheetId, causedBy(message), await cycleClock(tx, message.cycleId));
    },
  },
  events: {
    queue: "evaluation.registration-events",
    bindings: ["objection.paid", "cycle.clock_set"],
    prefetch: 20,
    handler: async (message, tx) => handleRegistrationEvent(message, tx, systemClock),
  },
  scorer: {
    queue: QUEUES.score,
    prefetch: 2,
    handler: async (message, tx) => {
      const { keyVersion, sheetIds } = message.data as { keyVersion: number; sheetIds: string[] };
      const result = await scoreSheets(tx, message.cycleId, keyVersion, sheetIds, await cycleClock(tx, message.cycleId));
      if (sheetIds.length > 1) log.info({ keyVersion, ...result }, "score batch done");
    },
  },
};

// The coordinator is a loop, not a queue consumer: it follows each key revision through re-scoring to normalisation.
if (kind === "coordinator") {
  let running = true;
  process.on("SIGTERM", () => (running = false));
  log.info("revision coordinator started");
  while (running) {
    await coordinateOnce(pool, systemClock).catch((err) => log.warn({ err }, "coordinator pass failed"));
    await new Promise((r) => setTimeout(r, 2000));
  }
  await pool.end();
  process.exit(0);
}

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
