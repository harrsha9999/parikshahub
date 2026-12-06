import type { ConfirmChannel, ConsumeMessage } from "amqplib";
import type { Pool, PoolClient } from "pg";
import {
  connectBroker,
  deadLetterQueueName,
  declareTopology,
  DEFAULT_RETRY_DELAYS_MS,
  DIRECT_TO_QUEUE,
  retryQueueName,
  type QueueTopology,
} from "./broker.js";
import { parseEnvelope, type Envelope } from "./envelope.js";
import { log, withTrace } from "./log.js";

/** Throw this from a handler when retrying cannot help (bad data, a rule broken): the message goes to the DLQ now. */
export class PermanentError extends Error {
  override readonly name = "PermanentError";
}

export type Handler = (message: Envelope, tx: PoolClient) => Promise<void>;

export interface ConsumerOptions extends QueueTopology {
  /** Name recorded in the inbox. Two consumers of the same event each handle it once. Defaults to the queue name. */
  consumerName?: string;
  /** Messages handled at the same time by this process. Also bounds memory: the broker holds the rest back. */
  prefetch?: number;
  handler: Handler;
}

export interface RunningConsumer {
  /** Resolves when the connection closes for any reason. Workers exit then, and Docker restarts them. */
  closed: Promise<Error | undefined>;
  stop(): Promise<void>;
}

const ATTEMPT_HEADER = "x-attempt";

/**
 * Consume a queue so that every message takes effect exactly once, whatever happens to this process.
 *
 * Per message: parse, then in ONE database transaction record the message id in the inbox and run the handler,
 * then commit, then acknowledge to RabbitMQ.
 *   - killed before commit: nothing was saved and nothing acknowledged, so RabbitMQ redelivers; the work is redone.
 *   - killed after commit, before ack: RabbitMQ redelivers; the inbox already has the id, so it is skipped.
 *   - handler throws: rolled back, then moved to the next retry queue (5 s, 30 s, 5 min), then to the DLQ.
 *   - unreadable message: straight to the DLQ and logged as an error; it never blocks the messages behind it.
 */
export async function runConsumer(pool: Pool, amqpUrl: string, options: ConsumerOptions): Promise<RunningConsumer> {
  const { queue, handler, prefetch = 10 } = options;
  const consumerName = options.consumerName ?? queue;
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;

  const connection = await connectBroker(amqpUrl);
  const channel = await connection.createConfirmChannel();
  await declareTopology(channel, options);
  await channel.prefetch(prefetch);

  // The worker must exit (and Docker restart it) whenever it can no longer receive messages: the connection closes,
  // the CHANNEL closes (RabbitMQ closes it when a delivery stays unacknowledged past its consumer timeout, for
  // example after the machine slept), or the broker cancels the consumer (queue deleted). Otherwise the process
  // stays up and silently consumes nothing.
  let markClosed: (err: Error | undefined) => void = () => undefined;
  const closed = new Promise<Error | undefined>((resolve) => {
    let lastError: Error | undefined;
    markClosed = (err) => resolve(err ?? lastError);
    connection.on("error", (err: Error) => (lastError = err));
    connection.on("close", () => resolve(lastError));
    channel.on("error", (err: Error) => (lastError = err));
    channel.on("close", () => resolve(lastError ?? new Error("broker channel closed")));
  });

  const { consumerTag } = await channel.consume(queue, (msg) => {
    if (msg) void handleOne(msg);
    else markClosed(new Error(`the broker cancelled the consumer of ${queue}`));
  });
  log.info({ queue, consumerName, prefetch }, "consumer started");

  async function handleOne(msg: ConsumeMessage): Promise<void> {
    let envelope: Envelope;
    try {
      envelope = parseEnvelope(msg.content);
    } catch (err) {
      log.error({ err, queue, messageId: msg.properties.messageId }, "unreadable message moved to dead-letter queue");
      await moveTo(channel, deadLetterQueueName(queue), msg, { "x-error": describe(err), "x-failed-at": "parse" });
      return;
    }

    await withTrace({ traceId: envelope.traceId, messageId: envelope.id }, async () => {
      const client = await pool.connect();
      let committed = false;
      try {
        await client.query("begin");
        const inserted = await client.query(
          `insert into inbox (consumer, message_id, message_type) values ($1, $2, $3)
           on conflict do nothing`,
          [consumerName, envelope.id, envelope.type],
        );
        if (inserted.rowCount === 0) {
          await client.query("commit");
          committed = true;
          log.info({ queue, type: envelope.type }, "duplicate delivery skipped");
        } else {
          await handler(envelope, client);
          await client.query("commit");
          committed = true;
          log.info({ queue, type: envelope.type }, "message handled");
        }
      } catch (err) {
        if (!committed) await client.query("rollback").catch(() => undefined);
        client.release();
        await retryOrDeadLetter(msg, envelope, err);
        return;
      }
      client.release();
      channel.ack(msg);
    });
  }

  async function retryOrDeadLetter(msg: ConsumeMessage, envelope: Envelope, err: unknown): Promise<void> {
    const attempt = Number(msg.properties.headers?.[ATTEMPT_HEADER] ?? 0) + 1;
    const delay = retryDelays[attempt - 1];
    if (err instanceof PermanentError || delay === undefined) {
      log.error({ err, queue, type: envelope.type, attempt }, "message failed for good; moved to dead-letter queue");
      await moveTo(channel, deadLetterQueueName(queue), msg, { "x-error": describe(err), [ATTEMPT_HEADER]: attempt });
    } else {
      log.warn({ err, queue, type: envelope.type, attempt, retryInMs: delay }, "handler failed; will retry");
      await moveTo(channel, retryQueueName(queue, delay), msg, { [ATTEMPT_HEADER]: attempt });
    }
  }

  return {
    closed,
    async stop() {
      await channel.cancel(consumerTag).catch(() => undefined);
      await connection.close().catch(() => undefined);
    },
  };
}

/**
 * Publish a copy to another queue, wait for RabbitMQ to confirm it, and only then acknowledge the original.
 * If we crash in between, the original is redelivered: a message may be copied twice, but is never lost.
 */
async function moveTo(
  channel: ConfirmChannel,
  targetQueue: string,
  msg: ConsumeMessage,
  extraHeaders: Record<string, unknown>,
): Promise<void> {
  channel.publish(DIRECT_TO_QUEUE, targetQueue, msg.content, {
    ...msg.properties,
    persistent: true,
    headers: { ...msg.properties.headers, ...extraHeaders },
  });
  await channel.waitForConfirms();
  channel.ack(msg);
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
