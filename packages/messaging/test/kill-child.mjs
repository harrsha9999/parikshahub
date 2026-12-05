// A worker process for the kill test. The test starts it, waits for it to be inside the handler, and kills it with
// SIGKILL (no cleanup at all, like pulling the plug).
//
//   MODE=hang    the handler writes its effect, prints IN_HANDLER, then never finishes (nothing is committed)
//   MODE=normal  the handler writes its effect and returns normally
import { createPool, runConsumer } from "@ph/messaging";

const pool = createPool(process.env.DATABASE_URL);
const consumer = await runConsumer(pool, process.env.AMQP_URL, {
  queue: process.env.QUEUE,
  retryDelaysMs: [200, 400, 800],
  prefetch: 1,
  handler: async (message, tx) => {
    await tx.query("insert into effects (message_id, note) values ($1, $2)", [message.id, process.env.MODE]);
    if (process.env.MODE === "hang") {
      console.log("IN_HANDLER");
      await new Promise(() => {}); // never resolves: the transaction stays open, uncommitted
    }
  },
});
console.log("READY");
const err = await consumer.closed;
process.exit(err ? 1 : 0);
