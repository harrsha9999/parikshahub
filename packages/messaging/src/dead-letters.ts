import { connectBroker, deadLetterQueueName, DIRECT_TO_QUEUE } from "./broker.js";
import { log } from "./log.js";

/**
 * Send dead-lettered messages back to their queue, once the cause of their failure is fixed.
 *
 * Each message is copied to the main queue with its attempt counter reset, RabbitMQ confirms the copy, and only
 * then is it removed from the dead-letter queue. A crash halfway can duplicate a message (the consumer's inbox
 * drops it), never lose one.
 */
export async function replayDeadLetters(amqpUrl: string, queue: string, max = 10_000): Promise<{ replayed: number }> {
  const connection = await connectBroker(amqpUrl);
  try {
    const channel = await connection.createConfirmChannel();
    const dlq = deadLetterQueueName(queue);
    let replayed = 0;
    while (replayed < max) {
      const msg = await channel.get(dlq, { noAck: false });
      if (!msg) break;
      const { "x-attempt": _attempt, "x-error": error, ...headers } = (msg.properties.headers ?? {}) as Record<string, unknown>;
      channel.publish(DIRECT_TO_QUEUE, queue, msg.content, {
        ...msg.properties,
        persistent: true,
        headers: { ...headers, "x-replayed-after-error": error ?? "unknown" },
      });
      await channel.waitForConfirms();
      channel.ack(msg);
      replayed++;
    }
    log.info({ queue, replayed }, "dead-lettered messages replayed");
    return { replayed };
  } finally {
    await connection.close().catch(() => undefined);
  }
}
