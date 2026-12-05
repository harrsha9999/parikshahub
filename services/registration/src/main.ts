import { fileURLToPath } from "node:url";
import { Broker, createPool, log, OutboxRelay, runMessagingMigrations, runMigrations } from "@ph/messaging";
import { createStorage, storageFromEnv } from "@ph/storage";
import { createApp } from "./app.js";
import { config } from "./config.js";

/** The registration API: migrates its database, starts its outbox relay, then serves HTTP. */
const pool = createPool(config.databaseUrl, 20);
await runMessagingMigrations(pool);
await runMigrations(pool, fileURLToPath(new URL("../drizzle", import.meta.url)), "__registration_migrations");

const photos = createStorage(storageFromEnv("photos"));
await photos.ensureBucket();

const relay = new OutboxRelay(pool, new Broker(config.amqpUrl));
relay.start();

const server = createApp(pool, photos).listen(config.port, () => log.info({ port: config.port }, "registration API listening"));

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  server.close();
  await relay.stop();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
