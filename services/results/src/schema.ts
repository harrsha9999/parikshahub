import { sql } from "drizzle-orm";
import { bigint, date, index, integer, jsonb, pgTable, primaryKey, smallint, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/**
 * Results owns merit lists, selections and published revisions.
 *
 * Invariant 7: a published result never changes silently. Each publication is revision N (numbered, with a reason),
 * its rows are a snapshot that is never edited, and the candidates whose result changed since revision N-1 are
 * recorded with before and after. Invariant 6: a revision is scheduled only when evaluation's gate is clear, and it
 * becomes visible only at its publication minute.
 */

/** Each cycle's clock offset, followed from registration's cycle.clock_set events. */
export const cycleClocks = pgTable("cycle_clocks", {
  cycleId: text("cycle_id").primaryKey(),
  offsetMs: bigint("offset_ms", { mode: "number" }).notNull(),
  setAt: bigint("set_at", { mode: "number" }).notNull(),
});

/** What merit needs from registration: date of birth (tie-break) and application number. */
export const candidateFacts = pgTable("candidate_facts", {
  candidateId: uuid("candidate_id").primaryKey(),
  cycleId: text("cycle_id").notNull(),
  applicationNo: text("application_no"),
  dateOfBirth: date("date_of_birth"),
});

export const departments = pgTable(
  "departments",
  {
    cycleId: text("cycle_id").notNull(),
    code: text("code").notNull(),
    name: text("name").notNull(),
    posts: integer("posts").notNull(),
    displayOrder: integer("display_order").notNull(),
    webhookUrl: text("webhook_url"),
  },
  (t) => [primaryKey({ columns: [t.cycleId, t.code] })],
);

/** The ranked list for one normalisation version. Derived from versioned inputs, so it can always be rebuilt. */
export const meritLists = pgTable(
  "merit_lists",
  {
    cycleId: text("cycle_id").notNull(),
    normVersion: integer("norm_version").notNull(),
    keyVersion: integer("key_version").notNull(),
    inputHash: text("input_hash").notNull(),
    candidates: integer("candidates").notNull(),
    builtAt: timestamp("built_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.cycleId, t.normVersion] })],
);

export const meritRows = pgTable(
  "merit_rows",
  {
    cycleId: text("cycle_id").notNull(),
    normVersion: integer("norm_version").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    rank: integer("rank"),
    normalisedCenti: integer("normalised_centi").notNull(),
    wrong: smallint("wrong").notNull(),
    rawQuarters: integer("raw_quarters").notNull(),
    shift: smallint("shift").notNull(),
    dateOfBirth: date("date_of_birth"),
  },
  (t) => [
    primaryKey({ columns: [t.cycleId, t.normVersion, t.candidateId] }),
    index("merit_rows_rank_idx").on(t.cycleId, t.normVersion, t.rank),
  ],
);

/** Revision N of a cycle's results. Never edited after it is scheduled, except its status. */
export const revisions = pgTable(
  "revisions",
  {
    cycleId: text("cycle_id").notNull(),
    revision: integer("revision").notNull(),
    normVersion: integer("norm_version").notNull(),
    keyVersion: integer("key_version").notNull(),
    reason: text("reason").notNull(),
    publishAt: timestamp("publish_at", { withTimezone: true }).notNull(),
    status: text("status", { enum: ["scheduled", "published", "superseded"] }).notNull(),
    /** SHA-256 over every row (rank, candidate, normalised, wrong, department): what was published, exactly. */
    hash: text("hash").notNull(),
    rows: integer("rows").notNull(),
    /** Departments and posts as they were when this revision was made, so it can be rebuilt exactly. */
    departmentsSnapshot: jsonb("departments_snapshot").notNull(),
    changed: integer("changed").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.cycleId, t.revision] }),
    uniqueIndex("revisions_one_live").on(t.cycleId).where(sql`${t.status} = 'published'`),
  ],
);

export const revisionRows = pgTable(
  "revision_rows",
  {
    cycleId: text("cycle_id").notNull(),
    revision: integer("revision").notNull(),
    rank: integer("rank").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    applicationNo: text("application_no"),
    dateOfBirth: date("date_of_birth"),
    normalisedCenti: integer("normalised_centi").notNull(),
    wrong: smallint("wrong").notNull(),
    rawQuarters: integer("raw_quarters").notNull(),
    shift: smallint("shift").notNull(),
    departmentCode: text("department_code"),
  },
  (t) => [
    primaryKey({ columns: [t.cycleId, t.revision, t.candidateId] }),
    uniqueIndex("revision_rows_rank").on(t.cycleId, t.revision, t.rank),
  ],
);

/** Who changed in revision N compared with N-1: shown to the candidate and to the departments affected. */
export const revisionChanges = pgTable(
  "revision_changes",
  {
    cycleId: text("cycle_id").notNull(),
    revision: integer("revision").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
  },
  (t) => [primaryKey({ columns: [t.cycleId, t.revision, t.candidateId] })],
);
