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

/** Admit cards as allocation last announced them (admit_card.changed): status, seat, QR link, minimal candidate details. */
export const cards = pgTable(
  "cards",
  {
    cardId: uuid("card_id").primaryKey(),
    cycleId: text("cycle_id").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    version: integer("version").notNull(),
    status: text("status").notNull(),
    /** queued 1, generated 2, superseded 3: a card only moves forward, so late messages are ignored. */
    rank: smallint("rank").notNull(),
    priority: text("priority").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
    centreId: text("centre_id").notNull(),
    centreName: text("centre_name").notNull(),
    centreAddress: text("centre_address"),
    districtCode: text("district_code").notNull(),
    shift: smallint("shift").notNull(),
    seatNo: integer("seat_no").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    supersededReason: text("superseded_reason"),
    objectKey: text("object_key").notNull(),
    verifyUrl: text("verify_url").notNull(),
    initials: text("initials").notNull(),
    applicationNoEnding: text("application_no_ending").notNull(),
    dateOfBirth: text("date_of_birth"),
    examName: text("exam_name"),
    examDate: text("exam_date"),
    examStarts: text("exam_starts"),
    examEnds: text("exam_ends"),
    reportBy: text("report_by"),
    gateCloses: text("gate_closes"),
  },
  (t) => [index("cards_candidate_idx").on(t.candidateId), index("cards_queue_idx").on(t.cycleId, t.priority, t.status, t.seq)],
);

/** Public keys this service verifies with (the board's admit card signing key). */
export const signingKeys = pgTable("signing_keys", {
  name: text("name").primaryKey(),
  pem: text("pem").notNull(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
});
