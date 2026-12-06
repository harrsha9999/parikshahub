/** Settings, read once from environment variables. Defaults suit `docker compose up` on a laptop. */
export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://public_read:local-service-pw@127.0.0.1:55432/public_read",
  amqpUrl: process.env.AMQP_URL ?? "amqp://parikshahub:local-rabbit-pw@127.0.0.1:5672",
  redisUrl: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
  resultsUrl: process.env.RESULTS_URL ?? "http://127.0.0.1:3004",
  /** Only for the card signing public key and rebuilds; card answers never wait on it. */
  allocationUrl: process.env.ALLOCATION_URL ?? "http://127.0.0.1:3002",
};
