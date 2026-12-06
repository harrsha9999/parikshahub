import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

/** A connection pool to one service's database. */
export function createPool(connectionString: string, max = 10): pg.Pool {
  // DB_POOL_MAX lets an operator budget connections per container without a rebuild.
  const override = Number(process.env.DB_POOL_MAX);
  const pool = new pg.Pool({ connectionString, max: override > 0 ? override : max, idleTimeoutMillis: 10_000 });
  // An idle connection dropping (database restart) must not crash the process; the next query reconnects.
  pool.on("error", () => undefined);
  return pool;
}

/**
 * Create or update the outbox and inbox tables. Uses its own migrations table, so it never collides with the
 * service's own migrations in the same database.
 */
export async function runMessagingMigrations(pool: pg.Pool): Promise<void> {
  const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
  await runMigrations(pool, migrationsFolder, "__messaging_migrations");
}

/**
 * Apply a folder of Drizzle migrations, safely when several copies of a service start at the same moment:
 * a Postgres advisory lock (a named lock held by one connection at a time) lets one copy migrate while the others
 * wait, then find nothing left to do.
 */
export async function runMigrations(pool: pg.Pool, migrationsFolder: string, migrationsTable: string): Promise<void> {
  const lock = await pool.connect();
  try {
    await lock.query("select pg_advisory_lock(hashtext($1))", [migrationsTable]);
    await migrate(drizzle(pool), { migrationsFolder, migrationsTable });
  } finally {
    await lock.query("select pg_advisory_unlock(hashtext($1))", [migrationsTable]).catch(() => undefined);
    lock.release();
  }
}

/** Run `fn` in a transaction: commit if it returns, roll back if it throws. */
export async function inTransaction<T>(pool: pg.Pool, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Run read-only checks on one connection with a time limit, so a slow check answers with an error instead of
 * running on after the caller gave up (repeated console refreshes would otherwise pile up). Used by the invariant
 * endpoints.
 */
export async function withStatementTimeout<T>(pool: pg.Pool, ms: number, fn: (db: pg.Pool) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(`set statement_timeout = ${Math.max(1000, Math.floor(ms))}`);
    return await fn(client as unknown as pg.Pool);
  } finally {
    await client.query("reset statement_timeout").catch(() => undefined);
    client.release();
  }
}
