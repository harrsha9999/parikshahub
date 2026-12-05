import amqp, { type Channel, type ChannelModel, type ConfirmChannel } from "amqplib";
import { log } from "./log.js";

/** The topic exchange every event is published to. Routing key = event type, e.g. "payment.succeeded". */
export const EVENTS_EXCHANGE = "ph.events";

/** The default exchange: publishing to it with routing key = queue name puts a job straight into that queue. */
export const DIRECT_TO_QUEUE = "";

/** How long a failed message waits before each retry. After the last one it goes to the dead-letter queue. */
export const DEFAULT_RETRY_DELAYS_MS = [5_000, 30_000, 300_000] as const;

/** A message that crashes its worker this many times is dead-lettered by RabbitMQ itself. */
export const DELIVERY_LIMIT = 10;

export const retryQueueName = (queue: string, delayMs: number) => `${queue}.retry.${delayMs}ms`;
export const deadLetterQueueName = (queue: string) => `${queue}.dlq`;

export interface QueueTopology {
  /** Queue name, by convention "<service>.<purpose>", e.g. "allocation.payments" or "cards.generate.urgent". */
  queue: string;
  /** Event types this queue subscribes to on ph.events. Empty for job queues, which are sent to directly. */
  bindings?: readonly string[];
  retryDelaysMs?: readonly number[];
}

/**
 * Declare a consumer's queues. Safe to run every time a process starts: RabbitMQ creates what is missing and
 * leaves what already exists (it refuses if the settings differ, which catches configuration mistakes early).
 *
 *   main queue      quorum (replicated, on disk); dead-letters to .dlq when a message keeps crashing the worker
 *   .retry.<n>ms    holds a failed message for n ms, then dead-letters it back to the main queue
 *   .dlq            messages that failed every retry or could not be read, kept for a person to inspect
 */
export async function declareTopology(channel: Channel, topology: QueueTopology): Promise<void> {
  const { queue, bindings = [], retryDelaysMs = DEFAULT_RETRY_DELAYS_MS } = topology;
  const dlq = deadLetterQueueName(queue);

  await channel.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });

  await channel.assertQueue(dlq, { durable: true, arguments: { "x-queue-type": "quorum" } });

  await channel.assertQueue(queue, {
    durable: true,
    arguments: {
      "x-queue-type": "quorum",
      "x-delivery-limit": DELIVERY_LIMIT,
      "x-dead-letter-exchange": DIRECT_TO_QUEUE,
      "x-dead-letter-routing-key": dlq,
      // Dead-letter without risk of loss: RabbitMQ keeps the message until the dead-letter queue has confirmed it.
      "x-dead-letter-strategy": "at-least-once",
      "x-overflow": "reject-publish",
    },
  });

  for (const delayMs of retryDelaysMs) {
    await channel.assertQueue(retryQueueName(queue, delayMs), {
      durable: true,
      arguments: {
        "x-queue-type": "quorum",
        "x-message-ttl": delayMs,
        "x-dead-letter-exchange": DIRECT_TO_QUEUE,
        "x-dead-letter-routing-key": queue,
        "x-dead-letter-strategy": "at-least-once",
        "x-overflow": "reject-publish",
      },
    });
  }

  for (const eventType of bindings) {
    await channel.bindQueue(queue, EVENTS_EXCHANGE, eventType);
  }
}

/** Connect to RabbitMQ once. Callers decide what a lost connection means for them (see Broker and runConsumer). */
export async function connectBroker(url: string): Promise<ChannelModel> {
  const connection = await amqp.connect(url, { clientProperties: { connection_name: process.env.SERVICE_NAME ?? "ph" } });
  connection.on("error", (err: Error) => log.warn({ err }, "broker connection error"));
  return connection;
}

/**
 * A publishing connection that survives broker restarts by reconnecting on next use.
 * Used by the outbox relay, which lives inside service APIs: when RabbitMQ is down, the API keeps serving and
 * messages wait safely in the outbox table; the relay simply tries again later.
 */
export class Broker {
  private connection: ChannelModel | null = null;
  private channel: ConfirmChannel | null = null;

  constructor(private readonly url: string) {}

  /** A confirm channel: RabbitMQ acknowledges each published message once it has safely stored it. */
  async confirmChannel(): Promise<ConfirmChannel> {
    if (this.channel) return this.channel;
    const connection = await connectBroker(this.url);
    const channel = await connection.createConfirmChannel();
    const reset = () => {
      this.connection = null;
      this.channel = null;
    };
    connection.on("close", reset);
    channel.on("close", reset);
    channel.on("error", (err: Error) => log.warn({ err }, "broker channel error"));
    await channel.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });
    this.connection = connection;
    this.channel = channel;
    return channel;
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.connection = null;
    this.channel = null;
    await connection?.close().catch(() => undefined);
  }
}
