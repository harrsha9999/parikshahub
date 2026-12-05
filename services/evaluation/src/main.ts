import { fileURLToPath } from "node:url";
import { Broker, createPool, log, OutboxRelay, runMessagingMigrations, runMigrations } from "@ph/messaging";
import { createStorage, storageFromEnv } from "@ph/storage";
import { createApp } from "./app.js";
import { BUCKETS, config } from "./config.js";

/** The evaluation API: migrates its database, starts its outbox relay, then serves HTTP. */
const pool = createPool(config.databaseUrl, 30);
await runMessagingMigrations(pool);
await runMigrations(pool, fileURLToPath(new URL("../drizzle", import.meta.url)), "__evaluation_migrations");

const storage = createStorage(storageFromEnv(BUCKETS.sheets));
await storage.ensureBucket();

const relay = new OutboxRelay(pool, new Broker(config.amqpUrl), { batchSize: 500 });
relay.start();

const server = createApp(pool, storage).listen(config.port, () => log.info({ port: config.port }, "evaluation API listening"));

async function shutdown() {
  server.close();
  await relay.stop();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
