import { sql } from "drizzle-orm";
import { bigserial, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Tables every service's database carries for safe messaging. Migrations live in packages/messaging/drizzle and
 * are applied by runMessagingMigrations() under their own migrations table.
 */

/**
 * Outbox: messages a service has decided to send, written in the SAME transaction as the change they announce.
 * The relay sends rows with published_at = null and fills published_at once the broker confirms.
 * Rows are kept after publishing: they are the service's history, used to rebuild read models (scenario 18).
 */
export const outbox = pgTable(
  "outbox",
  {
    /** Sending order. bigserial: an always-increasing 64-bit number. */
    seq: bigserial("seq", { mode: "bigint" }).primaryKey(),
    messageId: uuid("message_id").notNull().unique(),
    /** "ph.events" for events, "" (the default exchange) for jobs sent straight to a queue. */
    exchange: text("exchange").notNull(),
    /** The event type for events, or the queue name for jobs. */
    routingKey: text("routing_key").notNull(),
    envelope: jsonb("envelope").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishAttempts: integer("publish_attempts").notNull().default(0),
    lastError: text("last_error"),
  },
  (t) => [
    // Only unsent rows are indexed, so finding them stays fast however long the history grows.
    index("outbox_unpublished_idx").on(t.seq).where(sql`${t.publishedAt} is null`),
  ],
);

/**
 * Inbox: messages a consumer has already handled. Written in the SAME transaction as the handler's changes.
 * The primary key (consumer, message_id) makes the database refuse a second record of the same message,
 * which is what turns "delivered at least once" into "takes effect exactly once".
 */
export const inbox = pgTable(
  "inbox",
  {
    consumer: text("consumer").notNull(),
    messageId: uuid("message_id").notNull(),
    messageType: text("message_type").notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.consumer, t.messageId] })],
);
