/** Settings, read once from environment variables. Defaults suit `docker compose up` on a laptop. */
export const config = {
  /** Printed on admit cards. */
  boardName: process.env.BOARD_NAME ?? "Saptagiri State Recruitment Board",
  platformName: process.env.PLATFORM_NAME ?? "ParikshaHub",
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://allocation:local-service-pw@127.0.0.1:55432/allocation",
  amqpUrl: process.env.AMQP_URL ?? "amqp://parikshahub:local-rabbit-pw@127.0.0.1:5672",
  /** 32-byte hex seed for the Ed25519 key that signs admit card QR codes. Local default; real value via .env. */
  cardSigningSeed:
    process.env.CARD_SIGNING_SEED ?? "6c6f63616c2d6f6e6c792d636172642d7369676e696e672d736565642d303031",
  /** Base address printed in QR codes; the verify page lives under it. */
  publicBaseUrl: process.env.PUBLIC_BASE_URL ?? "http://localhost:3002",
  /** Cards per bulk job. A killed worker redoes at most this many. */
  bulkBatchSize: Number(process.env.CARD_BATCH_SIZE ?? 200),
};

/** Queue names this service consumes. */
export const QUEUES = {
  /** registration's applicant events -> allocation's candidate copy */
  registrationEvents: "allocation.registration-events",
  /** allocation run jobs, one at a time per worker */
  runs: "allocation.runs",
  /** the big admit card release, in batches */
  cardsBulk: "cards.generate.bulk",
  /** single cards that must not wait behind the bulk run (photo change, reissue) */
  cardsUrgent: "cards.generate.urgent",
} as const;

export const BUCKETS = { cards: "admit-cards", photos: "photos" } as const;
