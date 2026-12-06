import { fileURLToPath } from "node:url";
import { createClient } from "redis";
import { createPool, log, runMessagingMigrations, runMigrations } from "@ph/messaging";
import { createStorage, storageFromEnv } from "@ph/storage";
import { createApp, type Cache } from "./app.js";
import { config } from "./config.js";

/**
 * The public read API: result lookups. Depends only on its own database and Redis. If Redis is down it serves from
 * its database; if every other service is down it still answers, because everything it needs was loaded in advance.
 */
const pool = createPool(config.databaseUrl, 40);
await runMessagingMigrations(pool);
await runMigrations(pool, fileURLToPath(new URL("../drizzle", import.meta.url)), "__public_read_migrations");

let cache: Cache | null = null;
try {
  const redis = createClient({ url: config.redisUrl, socket: { reconnectStrategy: (n) => Math.min(n * 200, 5000) } });
  redis.on("error", (err: Error) => log.warn({ err: err.message }, "redis unavailable; serving from the database"));
  await redis.connect();
  cache = {
    get: (k) => (redis.isReady ? redis.get(k) : Promise.resolve(null)),
    set: async (k, v, ttl) => {
      if (redis.isReady) await redis.set(k, v, { EX: ttl });
    },
  };
} catch (err) {
  log.warn({ err }, "redis not reachable at start; serving from the database only");
}

// Admit card PDFs live in object storage; this service only reads them.
let cardFiles = null;
try {
  cardFiles = createStorage(storageFromEnv("admit-cards"));
} catch (err) {
  log.warn({ err }, "object storage not configured: card PDFs cannot be served by this instance");
}
const server = createApp(pool, cache, cardFiles).listen(config.port, () => log.info({ port: config.port }, "public-read API listening"));
process.on("SIGTERM", () => {
  server.close();
  void pool.end().then(() => process.exit(0));
});
