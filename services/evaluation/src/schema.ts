import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Evaluation owns answer sheets (from the scanning hubs), attendance, answer keys and scores.
 *
 * Invariant 4 (no sheet lost or scored twice):
 *  - a sheet is identified by the SHA-256 of its bytes; the same bytes uploaded again (by any hub, any number of
 *    times) are recorded as another receipt of the same sheet, never as a second sheet;
 *  - every sheet a hub announces in a manifest is tracked until it arrives, so a broken upload shows what is missing;
 *  - one score per (sheet, answer key version), as a primary key.
 * Invariant 5: every score row names its sheet, the sheet's SHA-256 and the key version that produced it.
 */

export const uploadBatches = pgTable(
  "upload_batches",
  {
    hubId: text("hub_id").notNull(),
    batchId: text("batch_id").notNull(),
    cycleId: text("cycle_id").notNull(),
    sheetsExpected: integer("sheets_expected").notNull(),
    status: text("status", { enum: ["open", "complete"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.hubId, t.batchId] })],
);

/** One line per sheet in a hub's manifest. receivedAt stays empty until the bytes arrive and match the hash. */
export const batchItems = pgTable(
  "batch_items",
  {
    hubId: text("hub_id").notNull(),
    batchId: text("batch_id").notNull(),
    sheetRef: text("sheet_ref").notNull(),
    sha256: text("sha256").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    /** new: this upload created the sheet; duplicate: the same bytes had already arrived. */
    outcome: text("outcome", { enum: ["new", "duplicate"] }),
  },
  (t) => [
    primaryKey({ columns: [t.hubId, t.batchId, t.sheetRef] }),
    index("batch_items_sha_idx").on(t.sha256),
  ],
);

export const SHEET_STATUSES = [
  "received", // stored, waiting for the ingest worker
  "read", // answers known (machine or human); scored against the current key
  "needs_review", // the machine could not read it; waiting for a person
  "quarantined", // the file is corrupt; never scored; someone was told
  "flagged_absent", // the candidate is marked absent: flagged, not scored
  "conflict", // a different sheet already exists for this candidate and shift
] as const;

export const sheets = pgTable(
  "sheets",
  {
    id: uuid("id").primaryKey(),
    cycleId: text("cycle_id").notNull(),
    sha256: text("sha256").notNull().unique(),
    objectKey: text("object_key").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    firstHubId: text("first_hub_id").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    status: text("status", { enum: SHEET_STATUSES }).notNull(),
    candidateId: uuid("candidate_id"),
    shift: smallint("shift"),
    /** 150 characters, one per question: A-D, "-" blank, "*" more than one bubble marked. */
    responses: text("responses"),
    readBy: text("read_by", { enum: ["machine", "human"] }),
    problem: text("problem"),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [
    // One counted sheet per candidate and shift; a second, different sheet becomes a conflict instead.
    uniqueIndex("sheets_one_per_candidate_shift")
      .on(t.cycleId, t.candidateId, t.shift)
      .where(sql`${t.status} in ('read', 'needs_review', 'flagged_absent')`),
    // (cycle, status, id): paging a cycle's read sheets in id order (queueing scoring jobs) is a range read, not a
    // walk of every cycle's sheets (measured 0.8 s per page of 500 at 50,000 sheets).
    index("sheets_cycle_status_idx").on(t.cycleId, t.status, t.id),
    check("sheets_responses_length", sql`${t.responses} is null or length(${t.responses}) = 150`),
  ],
);

/**
 * Attendance, one row per candidate and shift. Centres can be offline for hours and send records late and out of
 * order, so the row keeps the record with the latest time recorded AT THE CENTRE, not the latest to arrive here.
 */
export const attendance = pgTable(
  "attendance",
  {
    cycleId: text("cycle_id").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    shift: smallint("shift").notNull(),
    centreId: text("centre_id").notNull(),
    status: text("status", { enum: ["present", "absent"] }).notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.cycleId, t.candidateId, t.shift] })],
);

/** A centre declares it has sent every attendance record for a shift. Publication waits for all of these. */
export const centreReports = pgTable(
  "centre_reports",
  {
    cycleId: text("cycle_id").notNull(),
    centreId: text("centre_id").notNull(),
    shift: smallint("shift").notNull(),
    expectedRecords: integer("expected_records").notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.cycleId, t.centreId, t.shift] })],
);

/** Answer key versions: data, not code. One version covers all three shift papers together. */
export const keySets = pgTable(
  "key_sets",
  {
    cycleId: text("cycle_id").notNull(),
    version: integer("version").notNull(),
    kind: text("kind", { enum: ["provisional", "revised"] }).notNull(),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** The key version sheets are scored against now. Exactly one per cycle once any key exists. */
    current: boolean("current").notNull().default(false),
    /** Provisional key: objections are refused from this moment (exam clock). */
    objectionsCloseAt: timestamp("objections_close_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.cycleId, t.version] }),
    uniqueIndex("key_sets_one_current").on(t.cycleId).where(sql`${t.current}`),
  ],
);

export const answerKeys = pgTable(
  "answer_keys",
  {
    cycleId: text("cycle_id").notNull(),
    keyVersion: integer("key_version").notNull(),
    shift: smallint("shift").notNull(),
    questionNo: smallint("question_no").notNull(),
    /** Accepted options, e.g. "B", or "AC" when two answers are correct. Empty when the question is dropped. */
    accepted: text("accepted").notNull(),
    dropped: boolean("dropped").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.cycleId, t.keyVersion, t.shift, t.questionNo] }),
    check("answer_keys_question_range", sql`${t.questionNo} between 1 and 150`),
    check("answer_keys_accepted", sql`${t.dropped} or ${t.accepted} ~ '^[ABCD]{1,4}$'`),
  ],
);

/**
 * One score per sheet per key version (primary key): re-scoring after a crash, or scoring the same sheet twice,
 * can only ever produce the same single row. Marks are integer quarters: +4 correct, -1 wrong, 0 blank,
 * +4 for a dropped question.
 */
export const scores = pgTable(
  "scores",
  {
    sheetId: uuid("sheet_id").notNull(),
    keyVersion: integer("key_version").notNull(),
    cycleId: text("cycle_id").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    shift: smallint("shift").notNull(),
    sheetSha256: text("sheet_sha256").notNull(),
    rawQuarters: integer("raw_quarters").notNull(),
    correct: smallint("correct").notNull(),
    wrong: smallint("wrong").notNull(),
    blank: smallint("blank").notNull(),
    droppedAwarded: smallint("dropped_awarded").notNull(),
    /** Per question: C correct, W wrong, B blank, D dropped (awarded). Explains every mark to the candidate. */
    outcome: text("outcome").notNull(),
    scoredAt: timestamp("scored_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sheetId, t.keyVersion] }),
    index("scores_cycle_key_idx").on(t.cycleId, t.keyVersion, t.shift),
    check("scores_raw_range", sql`${t.rawQuarters} between -150 and 600`),
  ],
);

/** Sheets a person must read. A reviewer claims one at a time; a claim expires if they walk away. */
export const reviewTasks = pgTable(
  "review_tasks",
  {
    sheetId: uuid("sheet_id").primaryKey(),
    cycleId: text("cycle_id").notNull(),
    status: text("status", { enum: ["open", "done"] }).notNull(),
    claimedBy: text("claimed_by"),
    claimedUntil: timestamp("claimed_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [index("review_tasks_open_idx").on(t.cycleId, t.status, t.createdAt)],
);

/**
 * A key revision's journey: re-scoring, then normalisation. The coordinator worker moves it forward and records why
 * it is waiting (e.g. sheets still in human review). A sheet settling after normalisation sends it back to
 * rescoring, which produces a new normalisation version; versions are never edited.
 */
export const revisionProcesses = pgTable(
  "revision_processes",
  {
    cycleId: text("cycle_id").notNull(),
    keyVersion: integer("key_version").notNull(),
    status: text("status", { enum: ["rescoring", "blocked", "normalised", "superseded"] }).notNull(),
    blockedReason: text("blocked_reason"),
    normVersion: integer("norm_version"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.cycleId, t.keyVersion] })],
);

/**
 * One normalisation: which key version's scores it used, every shift's mean and population SD, the overall mean and
 * SD (all exact decimals, as text), and a fingerprint of its input. Normalisation is data, not code.
 */
export const normalisationVersions = pgTable(
  "normalisation_versions",
  {
    cycleId: text("cycle_id").notNull(),
    version: integer("version").notNull(),
    keyVersion: integer("key_version").notNull(),
    method: text("method").notNull(),
    reason: text("reason").notNull(),
    candidates: integer("candidates").notNull(),
    /** { "1": { n, mean, sd }, "2": ..., "3": ..., overall: { n, mean, sd } } as exact decimal strings. */
    stats: text("stats").notNull(),
    inputHash: text("input_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.cycleId, t.version] })],
);

/** Normalised marks in hundredths (8712 = 87.12), each tracing to its score (sheet + key version) and version. */
export const normalisedMarks = pgTable(
  "normalised_marks",
  {
    cycleId: text("cycle_id").notNull(),
    normVersion: integer("norm_version").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    sheetId: uuid("sheet_id").notNull(),
    keyVersion: integer("key_version").notNull(),
    shift: smallint("shift").notNull(),
    rawQuarters: integer("raw_quarters").notNull(),
    wrong: smallint("wrong").notNull(),
    normalisedCenti: integer("normalised_centi").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.cycleId, t.normVersion, t.candidateId] }),
    index("normalised_marks_candidate_idx").on(t.candidateId),
  ],
);

/**
 * Objections to the provisional key, Rs 100 per question. A candidate files several at once (a batch) and pays once
 * for the batch; registration takes the payment and makes the refunds (one ledger for all money). Evaluation only
 * learns "paid" and announces "upheld", through events.
 */
export const objectionBatches = pgTable("objection_batches", {
  id: uuid("id").primaryKey(),
  cycleId: text("cycle_id").notNull(),
  candidateId: uuid("candidate_id").notNull(),
  keyVersion: integer("key_version").notNull(),
  amountPaise: integer("amount_paise").notNull(),
  status: text("status", { enum: ["awaiting_payment", "paid"] }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  paidAt: timestamp("paid_at", { withTimezone: true }),
});

export const objectionItems = pgTable(
  "objection_items",
  {
    id: uuid("id").primaryKey(),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => objectionBatches.id),
    cycleId: text("cycle_id").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    keyVersion: integer("key_version").notNull(),
    shift: smallint("shift").notNull(),
    questionNo: smallint("question_no").notNull(),
    claimedAnswer: text("claimed_answer").notNull(),
    status: text("status", { enum: ["pending", "upheld", "rejected"] }).notNull(),
    decidedBy: text("decided_by"),
    decisionNote: text("decision_note"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [
    // One objection per candidate per question of a key version.
    uniqueIndex("objection_items_once").on(t.candidateId, t.keyVersion, t.shift, t.questionNo),
    index("objection_items_question_idx").on(t.cycleId, t.keyVersion, t.shift, t.questionNo, t.status),
  ],
);

/** A running count kept per cycle so progress screens do not count 9 lakh rows. */
export const cycleCounters = pgTable("cycle_counters", {
  cycleId: text("cycle_id").primaryKey(),
  sheetsReceived: bigint("sheets_received", { mode: "number" }).notNull().default(0),
  duplicateReceipts: bigint("duplicate_receipts", { mode: "number" }).notNull().default(0),
});

/** Each exam cycle's clock offset, followed from registration's cycle.clock_set events (newest setting wins). */
export const cycleClocks = pgTable("cycle_clocks", {
  cycleId: text("cycle_id").primaryKey(),
  offsetMs: bigint("offset_ms", { mode: "number" }).notNull(),
  setAt: bigint("set_at", { mode: "number" }).notNull(),
});
