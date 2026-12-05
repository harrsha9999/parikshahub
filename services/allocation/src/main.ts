import { fileURLToPath } from "node:url";
import { Broker, createPool, log, OutboxRelay, runMessagingMigrations, runMigrations } from "@ph/messaging";
import { createApp } from "./app.js";
import { createStorage, storageFromEnv } from "@ph/storage";
import { BUCKETS, config } from "./config.js";

/** The allocation API: migrates its database, starts its outbox relay, then serves HTTP. */
const pool = createPool(config.databaseUrl, 20);
await runMessagingMigrations(pool);
await runMigrations(pool, fileURLToPath(new URL("../drizzle", import.meta.url)), "__allocation_migrations");

const cards = createStorage(storageFromEnv(BUCKETS.cards));
await cards.ensureBucket();

const relay = new OutboxRelay(pool, new Broker(config.amqpUrl));
relay.start();

const server = createApp(pool, cards).listen(config.port, () => log.info({ port: config.port }, "allocation API listening"));

async function shutdown() {
  server.close();
  await relay.stop();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
