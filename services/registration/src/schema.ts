import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Registration owns exam cycles, applicants, the exam fee and the money ledger.
 * All money is in paise as integers (Rs 500 = 50000), never decimals.
 */

/** An exam cycle: one run of the exam. Scenario runs create their own, so they never touch demo data. */
export const cycles = pgTable("cycles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  feePaise: integer("fee_paise").notNull(),
  /** How far this cycle's clock is moved from real time. Lets tests jump to a deadline without waiting. */
  clockOffsetMs: bigint("clock_offset_ms", { mode: "number" }).notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** The published schedule (exam name, shift dates and times, reporting rules, instructions). Null: not public. */
  schedule: jsonb("schedule"),
  /** When the board closed applications (before allocating seats); no applications after it. */
  applicationsClosedAt: timestamp("applications_closed_at", { withTimezone: true }),
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
});

export const applicants = pgTable(
  "applicants",
  {
    id: uuid("id").primaryKey(),
    cycleId: text("cycle_id")
      .notNull()
      .references(() => cycles.id),
    /** Human-readable application number, e.g. PH-2027-000042. */
    applicationNo: text("application_no").notNull().unique(),
    fullName: text("full_name").notNull(),
    dateOfBirth: date("date_of_birth").notNull(),
    phone: text("phone").notNull(),
    /** Exactly three district codes, in order of preference. */
    districtPrefs: jsonb("district_prefs").$type<string[]>().notNull(),
    needsGroundFloor: boolean("needs_ground_floor").notNull().default(false),
    needsScribe: boolean("needs_scribe").notNull().default(false),
    feeWaiver: boolean("fee_waiver").notNull().default(false),
    /** A waiver is claimed at application and settled only when staff approve it (null when none was claimed). */
    waiverStatus: text("waiver_status", { enum: ["claimed", "approved", "rejected"] }),
    waiverDecidedBy: text("waiver_decided_by"),
    waiverNote: text("waiver_note"),
    /** pending until the fee is paid or waived. */
    feeStatus: text("fee_status", { enum: ["pending", "paid", "waived"] }).notNull().default("pending"),
    /** Application time from the cycle's clock. Allocation breaks ties by it. */
    appliedAt: timestamp("applied_at", { withTimezone: true }).notNull(),
    /** Change counter; copied into events as aggregateVersion so consumers can drop stale ones. */
    version: integer("version").notNull().default(1),
    /** 0 = no photo. Each upload gets a new number and a new object, so old cards can be told apart. */
    photoVersion: integer("photo_version").notNull().default(0),
    photoKey: text("photo_key"),
  },
  (t) => [index("applicants_cycle_idx").on(t.cycleId)],
);

export const ORDER_STATUSES = ["created", "pending", "paid", "failed", "duplicate_capture", "refunded"] as const;

/**
 * One row per attempt to collect the exam fee. Our id is sent to the gateway as the "receipt" (an idempotency key),
 * so retrying "create order" never makes a second gateway order.
 */
export const paymentOrders = pgTable(
  "payment_orders",
  {
    id: uuid("id").primaryKey(),
    applicantId: uuid("applicant_id")
      .notNull()
      .references(() => applicants.id),
    purpose: text("purpose", { enum: ["exam_fee", "objection"] }).notNull(),
    /** For objections: the objection batch being paid for. Empty for the exam fee. */
    referenceId: text("reference_id").notNull().default(""),
    amountPaise: integer("amount_paise").notNull(),
    /**
     * created: our row exists; the gateway order may not yet (its reply may have timed out).
     * pending: the gateway has the order; we wait for its verdict.
     * paid: the gateway confirmed capture. Final.
     * failed: the gateway said it failed. A later verified capture can still move it to paid.
     * duplicate_capture: captured, but the applicant already had a paid order; must be refunded.
     * refunded: that refund is done. Final.
     */
    status: text("status", { enum: ORDER_STATUSES }).notNull(),
    gatewayOrderId: text("gateway_order_id").unique(),
    gatewayPaymentId: text("gateway_payment_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
  },
  (t) => [
    // At most one open order per applicant, purpose and reference: pressing Pay again returns the same order.
    uniqueIndex("payment_orders_one_open_v2")
      .on(t.applicantId, t.purpose, t.referenceId)
      .where(sql`${t.status} in ('created', 'pending')`),
    // At most one paid order per applicant, purpose and reference, ever (one exam fee; one payment per objection
    // batch). Invariant 1, enforced by the database.
    uniqueIndex("payment_orders_one_paid_v2")
      .on(t.applicantId, t.purpose, t.referenceId)
      .where(sql`${t.status} = 'paid'`),
    index("payment_orders_open_idx").on(t.status, t.updatedAt),
    check("payment_orders_amount_positive", sql`${t.amountPaise} > 0`),
  ],
);

/**
 * Every rupee in or out, append-only. One line per (order, kind), so a duplicate callback cannot add a second
 * charge, and a repeated refund cannot add a second refund.
 */
export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: serial("id").primaryKey(),
    applicantId: uuid("applicant_id")
      .notNull()
      .references(() => applicants.id),
    orderId: uuid("order_id").references(() => paymentOrders.id),
    kind: text("kind", { enum: ["fee_charge", "fee_refund", "fee_waiver", "objection_charge", "objection_refund"] }).notNull(),
    amountPaise: integer("amount_paise").notNull(),
    gatewayRef: text("gateway_ref"),
    /** For an objection refund: the objection item it refunds. Empty otherwise. */
    refItem: text("ref_item").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    // One line per (order, kind, item): a repeated callback or refund attempt can never add a second line.
    uniqueIndex("ledger_one_per_order_kind_item").on(t.orderId, t.kind, t.refItem),
    uniqueIndex("ledger_one_waiver").on(t.applicantId).where(sql`${t.kind} = 'fee_waiver'`),
  ],
);

/** An objection batch evaluation asked us to collect payment for (from objection.batch_created). */
export const objectionRequests = pgTable("objection_requests", {
  batchId: uuid("batch_id").primaryKey(),
  cycleId: text("cycle_id").notNull(),
  applicantId: uuid("applicant_id").notNull(),
  items: integer("items").notNull(),
  amountPaise: integer("amount_paise").notNull(),
  status: text("status", { enum: ["requested", "paid"] }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});

/**
 * One row per upheld objection (from objection.upheld): Rs 100 to return, exactly once. The reconciler sends it to
 * the gateway with an idempotency key per item and records one ledger line per item.
 */
export const objectionRefunds = pgTable("objection_refunds", {
  itemId: uuid("item_id").primaryKey(),
  batchId: uuid("batch_id").notNull(),
  applicantId: uuid("applicant_id").notNull(),
  amountPaise: integer("amount_paise").notNull(),
  status: text("status", { enum: ["pending", "done"] }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  doneAt: timestamp("done_at", { withTimezone: true }),
});

/** Site-wide settings, one row per key ("site"): edited by the admin, announced as site.settings_changed. */
export const siteSettings = pgTable("site_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

/** Notices the admin posts for an exam (Latest updates). Removing one keeps the row: it is history. */
export const announcements = pgTable("announcements", {
  id: uuid("id").primaryKey(),
  cycleId: text("cycle_id").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  linkLabel: text("link_label"),
  linkHref: text("link_href"),
  publishedAt: timestamp("published_at", { withTimezone: true }).notNull(),
  removedAt: timestamp("removed_at", { withTimezone: true }),
});
