/** Settings, read once from environment variables. Defaults suit `docker compose up` on a laptop. */
export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://notification:local-service-pw@127.0.0.1:55432/notification",
  amqpUrl: process.env.AMQP_URL ?? "amqp://parikshahub:local-rabbit-pw@127.0.0.1:5672",
  redisUrl: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
  resultsUrl: process.env.RESULTS_URL ?? "http://127.0.0.1:3004",
  smsUrl: process.env.SMS_URL ?? "http://127.0.0.1:4000/sms",
  whatsappUrl: process.env.WHATSAPP_URL ?? "http://127.0.0.1:4000/whatsapp",
  /** The SMS vendor's limit (brief: 100 a second), shared by every SMS sender through Redis. */
  smsPerSecond: Number(process.env.SMS_PER_SECOND ?? 100),
  /** Results must reach everyone within this window (brief: 30 minutes); it decides how much goes by SMS. */
  windowSeconds: Number(process.env.NOTIFY_WINDOW_SECONDS ?? 1800),
  /** No receipt after this long: treat as not reached and use the other channel. */
  smsReceiptTimeoutMs: Number(process.env.SMS_RECEIPT_TIMEOUT_MS ?? 60_000),
  whatsappReceiptTimeoutMs: Number(process.env.WHATSAPP_RECEIPT_TIMEOUT_MS ?? 300_000),
  /** 32-byte hex seed for the Ed25519 key that signs department webhooks. */
  webhookSigningSeed: process.env.WEBHOOK_SIGNING_SEED ?? "6c6f63616c2d6f6e6c792d776562686f6f6b2d7369676e696e672d736565642d31",
  /** First retry delay for department webhooks; doubles each time, for up to 48 hours. */
  webhookFirstRetryMs: Number(process.env.WEBHOOK_FIRST_RETRY_MS ?? 60_000),
  webhookGiveUpMs: Number(process.env.WEBHOOK_GIVE_UP_MS ?? 48 * 3600_000),
};

export const QUEUES = { sms: "notify.sms", whatsapp: "notify.whatsapp" } as const;
