import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import type { Clock } from "@ph/clock";
import { cycleClock, inTransaction, log, type Cause } from "@ph/messaging";
import { config } from "./config.js";
import { requireRenormalisation } from "./normalisation.js";
import { queueScoreAll, queueScoring } from "./scoring.js";
import { HttpError, settleSheet } from "./sheets.js";

// ---- answer keys -----------------------------------------------------------------------------------------------

const shiftKeySchema = z.object({
  key: z.string().regex(/^[ABCD]{150}$/, "150 letters A-D"),
  /** Questions with more than one correct answer: { "17": "AC" } */
  alsoCorrect: z.record(z.string(), z.string().regex(/^[ABCD]{2,4}$/)).default({}),
  dropped: z.array(z.int().min(1).max(150)).default([]),
});
export const keySetSchema = z.object({
  kind: z.enum(["provisional", "revised"]),
  reason: z.string().min(3),
  shifts: z.object({ "1": shiftKeySchema, "2": shiftKeySchema, "3": shiftKeySchema }),
  /** Provisional key only: when objections close (on the exam's clock). Default: 7 days after publication. */
  objectionsCloseAt: z.iso.datetime().optional(),
});
export const OBJECTION_WINDOW_MS = 7 * 24 * 3600_000;

/**
 * Publish a new answer key version covering all three shift papers at once (last year a revision reached two shifts
 * and not the third). It becomes current, and every readable sheet is queued for scoring against it.
 */
export async function publishKeySet(pool: Pool, cycleId: string, input: z.infer<typeof keySetSchema>, cause: Cause, clock: Clock) {
  return inTransaction(pool, async (tx) => {
    await tx.query(`select pg_advisory_xact_lock(hashtext('keyset:' || $1))`, [cycleId]);
    const { rows } = await tx.query<{ v: number }>(`select coalesce(max(version), 0) + 1 as v from key_sets where cycle_id = $1`, [cycleId]);
    const version = rows[0]!.v;
    if (input.kind === "provisional" && version > 1) throw new HttpError(409, "a provisional key already exists; publish a revised one");
    await tx.query(`update key_sets set current = false where cycle_id = $1 and current`, [cycleId]);
    await tx.query(
      `insert into key_sets (cycle_id, version, kind, reason, created_at, current, objections_close_at) values ($1, $2, $3, $4, $5, true, $6)`,
      [cycleId, version, input.kind, input.reason, clock.now(),
        input.kind === "provisional" ? new Date(input.objectionsCloseAt ?? clock.now().getTime() + OBJECTION_WINDOW_MS) : null],
    );
    for (const shift of [1, 2, 3] as const) {
      const k = input.shifts[String(shift) as "1"];
      const dropped = new Set(k.dropped);
      const accepted = Array.from({ length: 150 }, (_, i) =>
        dropped.has(i + 1) ? "" : [...new Set(k.key[i]! + (k.alsoCorrect[String(i + 1)] ?? ""))].sort().join(""),
      );
      await tx.query(
        `insert into answer_keys (cycle_id, key_version, shift, question_no, accepted, dropped)
         select $1, $2, $3, q, a, d from unnest($4::smallint[], $5::text[], $6::bool[]) as t(q, a, d)`,
        [cycleId, version, shift, accepted.map((_, i) => i + 1), accepted, accepted.map((_, i) => dropped.has(i + 1))],
      );
    }
    // Start this revision's journey (re-scoring, then normalisation), followed by the coordinator.
    await tx.query(
      `insert into revision_processes (cycle_id, key_version, status, updated_at) values ($1, $2, 'rescoring', $3)`,
      [cycleId, version, clock.now()],
    );
    const queued = await queueScoreAll(tx, cycleId, version, cause, clock);
    log.info({ cycleId, version, kind: input.kind, ...queued }, "answer key published; scoring queued");
    return { version, ...queued };
  });
}

// ---- attendance ------------------------------------------------------------------------------------------------

export const attendanceSchema = z.object({
  centreId: z.string().min(1),
  records: z
    .array(
      z.object({
        candidateId: z.uuid(),
        shift: z.int().min(1).max(3),
        status: z.enum(["present", "absent"]),
        /** When the invigilator recorded it at the centre (device time). Decides which record wins. */
        recordedAt: z.iso.datetime(),
      }),
    )
    .min(1)
    .max(5000),
});

/**
 * Accept attendance records, late and in any order. For each candidate and shift the record with the latest
 * recordedAt wins; an older record arriving later changes nothing. If the effective status changes, any sheet for
 * that candidate follows: absent -> flagged (its scores stop counting); present again -> back to read and scored.
 */
export async function recordAttendance(pool: Pool, cycleId: string, input: z.infer<typeof attendanceSchema>, cause: Cause, clock: Clock) {
  return inTransaction(pool, async (tx) => {
    let applied = 0;
    let ignoredOlder = 0;
    let sheetsChanged = 0;
    for (const r of input.records) {
      const up = await tx.query<{ status: string }>(
        `insert into attendance (cycle_id, candidate_id, shift, centre_id, status, recorded_at, received_at)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (cycle_id, candidate_id, shift) do update set
           status = excluded.status, recorded_at = excluded.recorded_at, received_at = excluded.received_at,
           centre_id = excluded.centre_id
         where excluded.recorded_at > attendance.recorded_at
         returning status`,
        [cycleId, r.candidateId, r.shift, input.centreId, r.status, r.recordedAt, clock.now()],
      );
      if (up.rowCount === 0) {
        ignoredOlder++;
        continue;
      }
      applied++;
      const sheet = await tx.query<{ id: string; status: string }>(
        `select id, status from sheets where cycle_id = $1 and candidate_id = $2 and shift = $3
            and status in ('read', 'flagged_absent') for update`,
        [cycleId, r.candidateId, r.shift],
      );
      const s = sheet.rows[0];
      if (!s) continue;
      if (r.status === "absent" && s.status === "read") {
        await tx.query(`update sheets set status = 'flagged_absent', problem = 'candidate marked absent' where id = $1`, [s.id]);
        log.warn({ sheetId: s.id, candidateId: r.candidateId }, "attendance says absent but a sheet exists: flagged, not counted");
        sheetsChanged++;
      } else if (r.status === "present" && s.status === "flagged_absent") {
        await tx.query(`update sheets set status = 'read', problem = null where id = $1`, [s.id]);
        await queueScoring(tx, cycleId, s.id, cause, clock);
        sheetsChanged++;
      }
    }
    if (sheetsChanged > 0) await requireRenormalisation(tx, cycleId, clock);
    return { applied, ignoredOlder, sheetsChanged };
  });
}

export async function closeCentreShift(pool: Pool, cycleId: string, centreId: string, shift: number, expected: number, clock: Clock) {
  await pool.query(
    `insert into centre_reports (cycle_id, centre_id, shift, expected_records, closed_at) values ($1, $2, $3, $4, $5)
     on conflict (cycle_id, centre_id, shift) do update set expected_records = excluded.expected_records, closed_at = excluded.closed_at`,
    [cycleId, centreId, shift, expected, clock.now()],
  );
}

// ---- human review queue ----------------------------------------------------------------------------------------

/**
 * Give a reviewer the oldest open sheet nobody is holding. FOR UPDATE SKIP LOCKED lets many reviewers work at once
 * without ever being handed the same sheet; a claim expires, so a sheet a reviewer walked away from comes back.
 */
export async function claimReview(pool: Pool, cycleId: string, reviewer: string, clock: Clock) {
  const now = clock.now();
  const { rows } = await pool.query<{ sheet_id: string }>(
    `update review_tasks set claimed_by = $2, claimed_until = $3
      where sheet_id = (
        select sheet_id from review_tasks
         where cycle_id = $1 and status = 'open' and (claimed_until is null or claimed_until < $4)
         order by created_at for update skip locked limit 1)
      returning sheet_id`,
    [cycleId, reviewer, new Date(now.getTime() + config.reviewClaimMs), now],
  );
  if (!rows[0]) return null;
  const sheet = await pool.query(
    `select id, sha256, object_key, candidate_id, shift, first_hub_id from sheets where id = $1`,
    [rows[0].sheet_id],
  );
  return sheet.rows[0];
}

export const reviewSchema = z.object({
  reviewer: z.string().min(1),
  responses: z.string().regex(/^[ABCD*-]{150}$/),
});

export async function submitReview(pool: Pool, sheetId: string, input: z.infer<typeof reviewSchema>, cause: Cause, clock: Clock) {
  return inTransaction(pool, async (tx) => {
    const task = await tx.query<{ claimed_by: string | null; status: string; claimed_until: Date | null; cycle_id: string }>(
      `select claimed_by, status, claimed_until, cycle_id from review_tasks where sheet_id = $1 for update`,
      [sheetId],
    );
    const t = task.rows[0];
    if (!t) throw new HttpError(404, "this sheet is not in the review queue");
    clock = await cycleClock(tx, t.cycle_id, clock); // the claim expires on the exam's clock
    if (t.status === "done") return { result: "already reviewed" };
    const expired = !t.claimed_until || t.claimed_until.getTime() < clock.now().getTime();
    if (t.claimed_by !== input.reviewer || expired) throw new HttpError(409, "claim this sheet first (or your claim expired)");
    await tx.query(`update sheets set responses = $2 where id = $1`, [sheetId, input.responses]);
    await tx.query(`update review_tasks set status = 'done', resolved_at = $2 where sheet_id = $1`, [sheetId, clock.now()]);
    // Back from review: the same checks as a machine-read sheet (attendance may have changed meanwhile).
    await tx.query(`update sheets set status = 'received' where id = $1 and status = 'needs_review'`, [sheetId]);
    const result = await settleSheet(tx, sheetId, "human", cause, clock);
    return { result };
  });
}

// ---- scale data for scenario 11 --------------------------------------------------------------------------------

/**
 * Bulk "already read" sheets for scale tests (scenario 11 re-scores 3 lakh). They skip upload and storage on purpose:
 * that path is exercised by scenario 7. Their hash is of their synthetic content and their object key says so.
 */
export async function generateReadSheets(
  pool: Pool,
  cycleId: string,
  count: number,
  seed: number,
  clock: Clock,
  /** Optional: real candidates (and their shifts) to make the sheets for; otherwise new random ids. */
  forCandidates?: Array<{ candidateId: string; shift: number }>,
) {
  const OPTIONS = "ABCD-";
  let rng = seed >>> 0 || 1;
  const next = () => ((rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0) / 4294967296);
  const BATCH = 10_000;
  for (let from = 0; from < count; from += BATCH) {
    const ids: string[] = [];
    const cands: string[] = [];
    const shifts: number[] = [];
    const shas: string[] = [];
    const resp: string[] = [];
    for (let i = from; i < Math.min(count, from + BATCH); i++) {
      let r = "";
      for (let q = 0; q < 150; q++) r += OPTIONS[Math.floor(next() * 5)];
      ids.push(randomUUID());
      cands.push(forCandidates?.[i]?.candidateId ?? randomUUID());
      shifts.push(forCandidates?.[i]?.shift ?? (i % 3) + 1);
      resp.push(r);
      shas.push(createHash("sha256").update(`${cycleId}|${seed}|${i}|${r}`).digest("hex"));
    }
    await pool.query(
      `insert into sheets (id, cycle_id, sha256, object_key, size_bytes, first_hub_id, received_at, status,
                           candidate_id, shift, responses, read_by, read_at)
       select id, $1, sha, 'synthetic://' || sha, 0, 'synthetic', $2, 'read', c, sh, r, 'machine', $2
         from unnest($3::uuid[], $4::uuid[], $5::smallint[], $6::text[], $7::text[]) as t(id, c, sh, sha, r)`,
      [cycleId, clock.now(), ids, cands, shifts, shas, resp],
    );
  }
  return { sheets: count };
}
