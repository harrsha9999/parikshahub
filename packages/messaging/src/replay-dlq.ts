import { replayDeadLetters } from "./dead-letters.js";

/**
 * Operator command: replay a queue's dead letters after fixing what made them fail.
 *   docker compose exec allocation node packages/messaging/dist/replay-dlq.js cards.generate.bulk [max]
 */
const [queue, max] = process.argv.slice(2);
if (!queue) {
  console.error("usage: replay-dlq.js <queue> [max]");
  process.exit(2);
}
const amqpUrl = process.env.AMQP_URL ?? "amqp://parikshahub:local-rabbit-pw@127.0.0.1:5672";
const result = await replayDeadLetters(amqpUrl, queue, max ? Number(max) : undefined);
console.log(JSON.stringify({ queue, ...result }));
