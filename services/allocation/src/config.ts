/** Settings, read once from environment variables. Defaults suit `docker compose up` on a laptop. */
export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://allocation:local-service-pw@127.0.0.1:55432/allocation",
  amqpUrl: process.env.AMQP_URL ?? "amqp://parikshahub:local-rabbit-pw@127.0.0.1:5672",
};

/** Queue names this service consumes. */
export const QUEUES = {
  /** registration's applicant events -> allocation's candidate copy */
  registrationEvents: "allocation.registration-events",
  /** allocation run jobs, one at a time per worker */
  runs: "allocation.runs",
} as const;
