import { bigint, date, index, integer, jsonb, pgTable, primaryKey, smallint, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * public-read: the read model behind result lookups (and, later, admit card status and QR checks).
 * It has its own database and cache and is built only from other services' events and APIs, so it keeps answering
 * when they are down, and it can be wiped and rebuilt from their history at any time.
 */
export const cycleClocks = pgTable("cycle_clocks", {
  cycleId: text("cycle_id").primaryKey(),
  offsetMs: bigint("offset_ms", { mode: "number" }).notNull(),
  setAt: bigint("set_at", { mode: "number" }).notNull(),
});

/** A results revision, loaded BEFORE its minute and shown from that minute on. */
export const resultRevisions = pgTable(
  "result_revisions",
  {
    cycleId: text("cycle_id").notNull(),
    revision: integer("revision").notNull(),
    publishAt: timestamp("publish_at", { withTimezone: true }).notNull(),
    reason: text("reason").notNull(),
    hash: text("hash").notNull(),
    rows: integer("rows").notNull(),
    changed: integer("changed").notNull(),
    status: text("status", { enum: ["loading", "ready"] }).notNull(),
    loadedAt: timestamp("loaded_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.cycleId, t.revision] })],
);

export const resultRows = pgTable(
  "result_rows",
  {
    cycleId: text("cycle_id").notNull(),
    revision: integer("revision").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    rank: integer("rank").notNull(),
    applicationNo: text("application_no"),
    dateOfBirth: date("date_of_birth"),
    normalisedCenti: integer("normalised_centi").notNull(),
    rawQuarters: integer("raw_quarters").notNull(),
    wrong: smallint("wrong").notNull(),
    shift: smallint("shift").notNull(),
    departmentCode: text("department_code"),
  },
  (t) => [primaryKey({ columns: [t.cycleId, t.revision, t.candidateId] })],
);

export const resultChanges = pgTable(
  "result_changes",
  {
    cycleId: text("cycle_id").notNull(),
    revision: integer("revision").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
  },
  (t) => [primaryKey({ columns: [t.cycleId, t.revision, t.candidateId] }), index("result_changes_candidate_idx").on(t.candidateId)],
);
