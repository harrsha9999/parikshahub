/** Settings, read once from environment variables. Defaults suit `docker compose up` on a laptop. */
export const config = {
  /** Printed on the public site and admit cards. */
  boardName: process.env.BOARD_NAME ?? "Saptagiri State Recruitment Board",
  /** The platform's own name, shown first on the public site. */
  platformName: process.env.PLATFORM_NAME ?? "ParikshaHub",
  port: Number(process.env.PORT ?? 3000),
  databaseUrl:
    process.env.DATABASE_URL ?? "postgres://registration:local-service-pw@127.0.0.1:55432/registration",
  amqpUrl: process.env.AMQP_URL ?? "amqp://parikshahub:local-rabbit-pw@127.0.0.1:5672",
  /** Evaluation's API: a candidate's objections are filed there once registration has checked who is asking. */
  evaluationUrl: process.env.EVALUATION_URL ?? "http://127.0.0.1:3003",
  gatewayUrl: process.env.GATEWAY_URL ?? "http://127.0.0.1:4000/gateway",
  gatewaySecret: process.env.GATEWAY_SECRET ?? "local-gateway-secret",
  /** How long we wait for the gateway before giving up on a call (the order stays open; nothing is lost). */
  gatewayTimeoutMs: Number(process.env.GATEWAY_TIMEOUT_MS ?? 3_000),
  /** An open order with no verdict for this long is checked with the gateway's status query. */
  reconcileAfterMs: Number(process.env.RECONCILE_AFTER_MS ?? 60_000),
  reconcileIntervalMs: Number(process.env.RECONCILE_INTERVAL_MS ?? 5_000),
  /** Which version of applicant.registered this instance writes (1 or 2). Consumers read both. */
  applicantEventVersion: (Number(process.env.APPLICANT_EVENT_VERSION ?? 1) === 2 ? 2 : 1) as 1 | 2,
};
