import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Allocation owns exam centres, their physical seats, its own copy of candidates (built from registration's events),
 * allocation runs and seat assignments.
 *
 * Invariants 2 and 3 are enforced by the database, not only by the algorithm:
 *  - every seat is a row in `seats`; an assignment must point at one (foreign key), so a centre-shift cannot hold
 *    more candidates than it has seat rows: overfilling is impossible, not just unlikely;
 *  - one candidate per seat and one seat per candidate in a run (unique indexes);
 *  - a candidate who needs a ground-floor seat or a scribe room can only be given one (foreign key on the seat's
 *    flags plus a check).
 */

export const centres = pgTable(
  "centres",
  {
    id: text("id").primaryKey(),
    cycleId: text("cycle_id").notNull(),
    districtCode: text("district_code").notNull(),
    name: text("name").notNull(),
    /** Seats per shift. */
    capacity: integer("capacity").notNull(),
    groundFloorSeats: integer("ground_floor_seats").notNull(),
    scribeSeats: integer("scribe_seats").notNull(),
    /** Printed on the admit card. */
    address: text("address"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (t) => [
    index("centres_cycle_district_idx").on(t.cycleId, t.districtCode),
    check("centres_capacity_range", sql`${t.capacity} between 1 and 5000`),
    check("centres_special_seats_fit", sql`${t.groundFloorSeats} + ${t.scribeSeats} <= ${t.capacity}`),
  ],
);

/**
 * One row per physical seat in one shift. Seats 1..scribe are in the scribe room (ground floor), the next ones are
 * other ground-floor seats, the rest upstairs.
 */
export const seats = pgTable(
  "seats",
  {
    centreId: text("centre_id")
      .notNull()
      .references(() => centres.id),
    shift: smallint("shift").notNull(),
    seatNo: integer("seat_no").notNull(),
    groundFloor: boolean("ground_floor").notNull(),
    scribeRoom: boolean("scribe_room").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.centreId, t.shift, t.seatNo] }),
    // Target for the assignment foreign key that also carries the seat's flags. A table constraint (not a separate
    // index) so it exists as soon as the table does, before any foreign key refers to it.
    unique("seats_with_flags").on(t.centreId, t.shift, t.seatNo, t.groundFloor, t.scribeRoom),
    check("seats_shift_range", sql`${t.shift} between 1 and 3`),
    check("seats_scribe_on_ground_floor", sql`not ${t.scribeRoom} or ${t.groundFloor}`),
  ],
);

/**
 * Allocation's own copy of each applicant, built from registration's events (it never reads registration's data).
 * Events may arrive in any order, so every column but the id is optional until its event arrives.
 */
export const candidates = pgTable(
  "candidates",
  {
    id: uuid("id").primaryKey(),
    cycleId: text("cycle_id").notNull(),
    applicationNo: text("application_no"),
    districtPrefs: jsonb("district_prefs").$type<string[]>(),
    needsGroundFloor: boolean("needs_ground_floor"),
    needsScribe: boolean("needs_scribe"),
    appliedAt: timestamp("applied_at", { withTimezone: true, mode: "string" }),
    /** True once the fee is paid or waived. Only eligible candidates with full details are allocated. */
    eligible: boolean("eligible").notNull().default(false),
    /** Highest aggregate version seen from registration; older events are ignored. */
    sourceVersion: integer("source_version").notNull().default(0),
    fullName: text("full_name"),
    /** Lets a candidate open their own admit card (id + date of birth), as with results. */
    dateOfBirth: text("date_of_birth"),
    /** 0 = no photo yet. Every admit card records the photo version it was built from. */
    photoVersion: integer("photo_version").notNull().default(0),
    photoKey: text("photo_key"),
  },
  (t) => [index("candidates_cycle_idx").on(t.cycleId, t.eligible)],
);

/**
 * One row per allocation run. input_hash fingerprints exactly what the run read (candidates and seats);
 * output_hash fingerprints the result. Same input_hash must always give the same output_hash (invariant 3).
 */
export const allocationRuns = pgTable(
  "allocation_runs",
  {
    id: uuid("id").primaryKey(),
    cycleId: text("cycle_id").notNull(),
    status: text("status", { enum: ["queued", "running", "completed", "failed"] }).notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    inputHash: text("input_hash"),
    outputHash: text("output_hash"),
    /** counts: candidates, placed, outside preferences, per preference rank, durations. */
    stats: jsonb("stats"),
    failureReason: text("failure_reason"),
    /** The run whose seats are the official allocation for the cycle. At most one per cycle. */
    active: boolean("active").notNull().default(false),
    /** Set for runs started by an amendment: on success they replace the active allocation. */
    activate: boolean("activate").notNull().default(false),
    /** How many amendments this run replayed on top of the base allocation. */
    amendments: integer("amendments").notNull().default(0),
  },
  (t) => [uniqueIndex("allocation_runs_one_active").on(t.cycleId).where(sql`${t.active}`)],
);

/**
 * Admit cards: one row per card version. A new version (photo changed, centre cancelled) supersedes the old one,
 * which stays as history and shows as invalid wherever it is checked, including its QR code (invariant 8).
 * The database allows only one current (queued or generated) card per candidate.
 */
export const admitCards = pgTable(
  "admit_cards",
  {
    /** Issue order: bulk cards are generated, and queue positions counted, in this order. */
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    id: uuid("id").primaryKey(),
    cycleId: text("cycle_id").notNull(),
    candidateId: uuid("candidate_id").notNull(),
    version: integer("version").notNull(),
    runId: uuid("run_id").notNull(),
    centreId: text("centre_id").notNull(),
    shift: smallint("shift").notNull(),
    seatNo: integer("seat_no").notNull(),
    photoVersion: integer("photo_version").notNull(),
    status: text("status", { enum: ["queued", "generated", "superseded"] }).notNull(),
    priority: text("priority", { enum: ["bulk", "urgent"] }).notNull(),
    objectKey: text("object_key").notNull(),
    pdfSha256: text("pdf_sha256"),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    supersededReason: text("superseded_reason"),
  },
  (t) => [
    uniqueIndex("admit_cards_candidate_version").on(t.candidateId, t.version),
    uniqueIndex("admit_cards_one_current").on(t.candidateId).where(sql`${t.status} in ('queued', 'generated')`),
    index("admit_cards_queue_idx").on(t.cycleId, t.priority, t.status, t.seq),
    check("admit_cards_generated_has_pdf", sql`${t.status} <> 'generated' or ${t.pdfSha256} is not null`),
  ],
);

/**
 * Numbered changes after the base allocation (a centre cancelled). Every run = base allocation over ALL centres +
 * these amendments replayed in order, so re-running on the same data always gives the same result, while only the
 * displaced candidates ever move.
 */
export const amendments = pgTable(
  "amendments",
  {
    cycleId: text("cycle_id").notNull(),
    number: integer("number").notNull(),
    kind: text("kind", { enum: ["centre_cancelled"] }).notNull(),
    centreId: text("centre_id").notNull(),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.cycleId, t.number] }), uniqueIndex("amendments_centre_once").on(t.cycleId, t.centreId)],
);

export const seatAssignments = pgTable(
  "seat_assignments",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => allocationRuns.id),
    candidateId: uuid("candidate_id").notNull(),
    centreId: text("centre_id").notNull(),
    shift: smallint("shift").notNull(),
    seatNo: integer("seat_no").notNull(),
    groundFloor: boolean("ground_floor").notNull(),
    scribeRoom: boolean("scribe_room").notNull(),
    needsGroundFloor: boolean("needs_ground_floor").notNull(),
    needsScribe: boolean("needs_scribe").notNull(),
    /** 1, 2 or 3: which preference it satisfied; 0 means outside all three (flagged for the controller). */
    prefRank: smallint("pref_rank").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.candidateId] }),
    uniqueIndex("seat_assignments_one_per_seat").on(t.runId, t.centreId, t.shift, t.seatNo),
    foreignKey({
      name: "seat_assignments_real_seat",
      columns: [t.centreId, t.shift, t.seatNo, t.groundFloor, t.scribeRoom],
      foreignColumns: [seats.centreId, seats.shift, seats.seatNo, seats.groundFloor, seats.scribeRoom],
    }),
    check("seat_assignments_ground_floor_need", sql`not ${t.needsGroundFloor} or ${t.groundFloor}`),
    check("seat_assignments_scribe_need", sql`not ${t.needsScribe} or ${t.scribeRoom}`),
    index("seat_assignments_centre_idx").on(t.runId, t.centreId, t.shift),
  ],
);

/** The exam schedule as registration announced it (cycle.scheduled): printed on every admit card. Newest wins. */
export const examSchedules = pgTable("exam_schedules", {
  cycleId: text("cycle_id").primaryKey(),
  schedule: jsonb("schedule").notNull(),
  scheduledAt: bigint("scheduled_at", { mode: "number" }).notNull(),
});

/** The board's names as the admin last set them (site.settings_changed): printed on admit cards. Newest wins. */
export const siteSettings = pgTable("site_settings", {
  key: text("key").primaryKey(),
  boardName: text("board_name").notNull(),
  platformName: text("platform_name").notNull(),
  changedAt: bigint("changed_at", { mode: "number" }).notNull(),
});

/** Each exam cycle's clock offset, followed from registration's cycle.clock_set events (newest setting wins). */
export const cycleClocks = pgTable("cycle_clocks", {
  cycleId: text("cycle_id").primaryKey(),
  offsetMs: bigint("offset_ms", { mode: "number" }).notNull(),
  setAt: bigint("set_at", { mode: "number" }).notNull(),
});
