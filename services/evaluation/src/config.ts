/** Settings, read once from environment variables. Defaults suit `docker compose up` on a laptop. */
export const config = {
  port: Number(process.env.PORT ?? 3000),
  /** Allocation: which centres and shifts have seated candidates, so every one must report attendance. */
  allocationUrl: process.env.ALLOCATION_URL ?? "http://127.0.0.1:3002",
  databaseUrl: process.env.DATABASE_URL ?? "postgres://evaluation:local-service-pw@127.0.0.1:55432/evaluation",
  amqpUrl: process.env.AMQP_URL ?? "amqp://parikshahub:local-rabbit-pw@127.0.0.1:5672",
  /** Sheets per scoring job. A crashed scorer redoes at most this many (already-scored ones are skipped). */
  scoreBatchSize: Number(process.env.SCORE_BATCH_SIZE ?? 500),
  /** How long a reviewer holds a sheet before it returns to the queue. */
  reviewClaimMs: Number(process.env.REVIEW_CLAIM_MS ?? 10 * 60_000),
};

export const QUEUES = {
  /** new sheets to read */
  ingest: "evaluation.ingest",
  /** batches of sheets to score against a key version */
  score: "evaluation.score",
} as const;

export const BUCKETS = { sheets: "answer-sheets" } as const;
