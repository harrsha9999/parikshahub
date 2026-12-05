import { fileURLToPath } from "node:url";
import { Broker, createPool, log, OutboxRelay, runMessagingMigrations, runMigrations } from "@ph/messaging";
import { createApp } from "./app.js";
import { config } from "./config.js";

/** The notification API: vendor receipts, campaigns, the department feed and public key. */
const pool = createPool(config.databaseUrl, 30);
await runMessagingMigrations(pool);
await runMigrations(pool, fileURLToPath(new URL("../drizzle", import.meta.url)), "__notification_migrations");
const relay = new OutboxRelay(pool, new Broker(config.amqpUrl), { batchSize: 500 });
relay.start();
const server = createApp(pool).listen(config.port, () => log.info({ port: config.port }, "notification API listening"));
process.on("SIGTERM", () => {
  server.close();
  void relay.stop().then(() => pool.end()).then(() => process.exit(0));
});
