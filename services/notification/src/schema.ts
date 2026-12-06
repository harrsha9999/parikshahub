import { bigint, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/**
 * Notification owns contact details (copied from registration's events), candidate notifications and their
 * deliveries per channel, and department messages (signed webhooks plus a catch-up feed).
 *
 * Invariant 9: every candidate is told on at least one channel, never twice on the same channel.
 *   - one notification per (candidate, key): the same news is never queued twice;
 *   - one delivery per (notification, channel), claimed BEFORE the vendor is called: whatever happens next
 *     (crash, timeout, silent drop), that channel is never used again for that notification; the other one is.
 */
export const contacts = pgTable("contacts", {
  candidateId: uuid("candidate_id").primaryKey(),
  cycleId: text("cycle_id").notNull(),
  phone: text("phone").notNull(),
  fullName: text("full_name"),
});

/** News owed to a candidate whose phone number has not arrived yet. Kept until it can be sent; never dropped. */
export const pendingNews = pgTable(
  "pending_news",
  {
    candidateId: uuid("candidate_id").notNull(),
    key: text("key").notNull(),
    cycleId: text("cycle_id").notNull(),
    text: text("text").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.candidateId, t.key] })],
);

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey(),
    cycleId: text("cycle_id").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    /** What the news is, e.g. "result:<cycle>:r2" or "moved:<cycle>:a1". */
    key: text("key").notNull(),
    text: text("text").notNull(),
    /** Planned first channel: SMS while the vendor can carry it within the window, WhatsApp for the rest. */
    primaryChannel: text("primary_channel", { enum: ["sms", "whatsapp"] }).notNull(),
    status: text("status", { enum: ["queued", "delivered", "unreached"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("notifications_once_per_news").on(t.candidateId, t.key),
    index("notifications_status_idx").on(t.status, t.createdAt),
  ],
);

export const deliveries = pgTable(
  "deliveries",
  {
    notificationId: uuid("notification_id").notNull(),
    channel: text("channel", { enum: ["sms", "whatsapp"] }).notNull(),
    /** sending: claimed, vendor called or about to be (outcome unknown until accepted/refused). */
    status: text("status", { enum: ["sending", "accepted", "delivered", "refused"] }).notNull(),
    vendorMessageId: text("vendor_message_id"),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
    receiptAt: timestamp("receipt_at", { withTimezone: true }),
    lastError: text("last_error"),
  },
  (t) => [
    primaryKey({ columns: [t.notificationId, t.channel] }),
    uniqueIndex("deliveries_vendor_id").on(t.vendorMessageId),
    index("deliveries_waiting_idx").on(t.status, t.attemptedAt),
  ],
);

/**
 * Messages to recruiting departments. seq is gap-free per department, so a department can tell if it missed one and
 * catch up from the feed. Webhooks are retried with growing back-off for up to 48 hours.
 */
export const departmentMessages = pgTable(
  "department_messages",
  {
    cycleId: text("cycle_id").notNull(),
    departmentCode: text("department_code").notNull(),
    seq: integer("seq").notNull(),
    revision: integer("revision").notNull(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    webhookUrl: text("webhook_url"),
    status: text("status", { enum: ["pending", "delivered", "expired"] }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.cycleId, t.departmentCode, t.seq] }),
    uniqueIndex("department_messages_once").on(t.cycleId, t.departmentCode, t.revision, t.type),
    index("department_messages_due_idx").on(t.status, t.nextAttemptAt),
  ],
);

/** Each exam cycle's clock offset, followed from registration's cycle.clock_set events (newest setting wins). */
export const cycleClocks = pgTable("cycle_clocks", {
  cycleId: text("cycle_id").primaryKey(),
  offsetMs: bigint("offset_ms", { mode: "number" }).notNull(),
  setAt: bigint("set_at", { mode: "number" }).notNull(),
});

/**
 * Everyone who registered (from applicant.registered), with or without a phone number. Invariant 9 uses it to tell
 * a real applicant we cannot reach (a violation) from an id that only exists in generated test data.
 */
export const applicants = pgTable("applicants", {
  candidateId: uuid("candidate_id").primaryKey(),
  cycleId: text("cycle_id").notNull(),
});
