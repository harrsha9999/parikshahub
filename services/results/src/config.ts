/** Settings, read once from environment variables. Defaults suit `docker compose up` on a laptop. */
export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://results:local-service-pw@127.0.0.1:55432/results",
  amqpUrl: process.env.AMQP_URL ?? "amqp://parikshahub:local-rabbit-pw@127.0.0.1:5672",
  evaluationUrl: process.env.EVALUATION_URL ?? "http://127.0.0.1:3003",
};
