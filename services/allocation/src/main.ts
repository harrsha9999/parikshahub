import { fileURLToPath } from "node:url";
import { Broker, createPool, log, OutboxRelay, runMessagingMigrations, runMigrations } from "@ph/messaging";
import { createApp } from "./app.js";
import { config } from "./config.js";

/** The allocation API: migrates its database, starts its outbox relay, then serves HTTP. */
const pool = createPool(config.databaseUrl, 20);
await runMessagingMigrations(pool);
await runMigrations(pool, fileURLToPath(new URL("../drizzle", import.meta.url)), "__allocation_migrations");

const relay = new OutboxRelay(pool, new Broker(config.amqpUrl));
relay.start();

const server = createApp(pool).listen(config.port, () => log.info({ port: config.port }, "allocation API listening"));

async function shutdown() {
  server.close();
  await relay.stop();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
