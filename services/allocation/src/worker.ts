import { systemClock } from "@ph/clock";
import { causedBy, createPool, log, runConsumer, type ConsumerOptions, type Cause } from "@ph/messaging";
import { createStorage, storageFromEnv } from "@ph/storage";
import { generateCard } from "./cards.js";
import { BUCKETS, config, QUEUES } from "./config.js";
import { handleRegistrationEvent, REGISTRATION_EVENTS } from "./events.js";
import { executeRun } from "./runs.js";

/**
 * Allocation's workers. WORKER picks which one this container runs, so each kind scales on its own:
 *   WORKER=events     keeps the candidate copy in step with registration's events
 *   WORKER=allocator  executes allocation runs, one at a time (a run is one long transaction)
 *   WORKER=cards-bulk    generates admit cards from the bulk release, a batch at a time
 *   WORKER=cards-urgent  generates single urgent cards (photo change, reissue); never behind the bulk queue
 *
 * Crash-only: if the broker connection drops, the process exits and Docker restarts it. Correctness comes from the
 * inbox (redelivery is safe), not from clever reconnection code.
 */
const kind = process.env.WORKER;
const pool = createPool(config.databaseUrl, 10);
const storage = {
  cards: createStorage(storageFromEnv(BUCKETS.cards)),
  photos: createStorage(storageFromEnv(BUCKETS.photos)),
};
if (kind?.startsWith("cards")) await storage.cards.ensureBucket();

/** A batch is one transaction: killed halfway, none of its cards are marked; redelivered, made cards are skipped. */
async function generateBatch(cardIds: string[], tx: Parameters<typeof generateCard>[0], cause: Cause) {
  let generated = 0;
  for (const id of cardIds) if ((await generateCard(tx, id, storage, systemClock, cause)) === "generated") generated++;
  log.info({ cards: cardIds.length, generated, skipped: cardIds.length - generated }, "card batch done");
}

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
  "cards-bulk": {
    queue: QUEUES.cardsBulk,
    prefetch: 1,
    handler: async (message, tx) => generateBatch((message.data as { cardIds: string[] }).cardIds, tx, causedBy(message)),
  },
  "cards-urgent": {
    queue: QUEUES.cardsUrgent,
    prefetch: 5,
    handler: async (message, tx) => generateBatch([(message.data as { cardId: string }).cardId], tx, causedBy(message)),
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
