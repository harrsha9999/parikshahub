import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { cycleClock, log, publishEvent, type Cause } from "@ph/messaging";
import type { Clock } from "@ph/clock";
import { allocate, hashAssignments, moveDisplaced, type Assignment, type CandidateInput, type CentreInput } from "./algorithm.js";
import { reissueCard } from "./cards.js";

/**
 * Executes one allocation run inside the caller's transaction (the consumer's transaction, so the inbox record,
 * every seat, the run's result and the outgoing event commit together or not at all). A worker killed halfway
 * leaves nothing behind; the job is redelivered and the run is done again from the start.
 */
export async function executeRun(tx: PoolClient, runId: string, cause: Cause, clock: Clock): Promise<void> {
  const run = await tx.query<{ cycle_id: string; status: string; activate: boolean }>(
    `select cycle_id, status, activate from allocation_runs where id = $1 for update`,
    [runId],
  );
  const row = run.rows[0];
  if (!row) throw new Error(`no allocation run ${runId}`);
  if (row.status === "completed" || row.status === "failed") return;
  const cycleId = row.cycle_id;
  clock = await cycleClock(tx, cycleId, clock);
  const started = Date.now();

  const { centres, candidates, inputHash, amendments } = await loadSnapshot(tx, cycleId);
  const loadedMs = Date.now() - started;
  let result = allocate(centres, candidates);
  // Replay amendments in order: only displaced candidates move; everyone else keeps their exact seat.
  if (result.ok && amendments.length > 0) {
    try {
      const byCandidate = new Map(candidates.map((c) => [c.id, c]));
      let assignments = result.assignments;
      const cancelled = new Set<string>();
      for (const a of amendments) {
        assignments = moveDisplaced(centres, assignments, a.centre_id, byCandidate, cancelled);
        cancelled.add(a.centre_id);
      }
      const stats = { ...result.stats, byPrefRank: { "0": 0, "1": 0, "2": 0, "3": 0 } as typeof result.stats.byPrefRank };
      for (const a of assignments) stats.byPrefRank[String(a.prefRank) as "0"]++;
      result = { ok: true, assignments, outputHash: hashAssignments(assignments), stats };
    } catch (err) {
      result = { ok: false, reason: (err as Error).message, unplaced: [] };
    }
  }
  const allocatedMs = Date.now() - started - loadedMs;

  if (!result.ok) {
    await tx.query(
      `update allocation_runs set status = 'failed', completed_at = $2, input_hash = $3, failure_reason = $4,
              stats = $5 where id = $1`,
      [runId, clock.now(), inputHash, result.reason, JSON.stringify({ unplacedSample: result.unplaced })],
    );
    log.warn({ runId, reason: result.reason }, "allocation run refused: not everyone could be seated");
    return;
  }

  await writeAssignments(tx, runId, result.assignments);
  // Refresh planner statistics: without them Postgres assumes this brand-new run has ~1 row and joins two runs
  // (amendments below, comparisons, card release) by nested loop: 50,000 x 50,000 comparisons instead of a hash join.
  // ANALYZE samples a fixed ~30,000 rows and counts this transaction's own rows, so it costs well under a second.
  await tx.query(`analyze seat_assignments`);
  const writtenMs = Date.now() - started - loadedMs - allocatedMs;

  // The first successful run of a cycle becomes the official allocation; a run started by an amendment replaces
  // it; any other run is kept for comparison (it must produce the same hash for the same input).
  const active = await tx.query<{ id: string }>(`select id from allocation_runs where cycle_id = $1 and active`, [cycleId]);
  const previousActive = active.rows[0]?.id ?? null;
  const makeActive = previousActive === null || row.activate;
  const stats = { ...result.stats, timingsMs: { load: loadedMs, allocate: allocatedMs, write: writtenMs } };
  if (makeActive && previousActive) await tx.query(`update allocation_runs set active = false where id = $1`, [previousActive]);
  await tx.query(
    `update allocation_runs set status = 'completed', completed_at = $2, input_hash = $3, output_hash = $4,
            stats = $5, active = $6, amendments = $7 where id = $1`,
    [runId, clock.now(), inputHash, result.outputHash, JSON.stringify(stats), makeActive, amendments.length],
  );

  // An amendment changed seats: reissue those candidates' admit cards (urgent; the old ones become invalid) and
  // announce who moved, so each is told once.
  if (makeActive && previousActive && row.activate) {
    const moved = await tx.query<{ candidate_id: string; centre_id: string; shift: number; seat_no: number }>(
      `select n.candidate_id, n.centre_id, n.shift, n.seat_no
         from seat_assignments n join seat_assignments o on o.run_id = $2 and o.candidate_id = n.candidate_id
        where n.run_id = $1 and (n.centre_id <> o.centre_id or n.shift <> o.shift or n.seat_no <> o.seat_no)`,
      [runId, previousActive],
    );
    const last = amendments[amendments.length - 1]!;
    for (const m of moved.rows) {
      await reissueCard(tx, m.candidate_id, `centre ${last.centre_id} cancelled (amendment ${last.number})`,
        { runId, centreId: m.centre_id, shift: m.shift, seatNo: m.seat_no }, cause, clock);
    }
    const centre = await tx.query<{ name: string }>(`select name from centres where id = $1`, [last.centre_id]);
    await publishEvent(
      tx,
      {
        type: "allocation.candidates_moved",
        cycleId,
        aggregateId: `${cycleId}:a${last.number}`,
        data: { cycleId, amendment: last.number, centreId: last.centre_id, centreName: centre.rows[0]?.name ?? last.centre_id, candidateIds: moved.rows.map((m) => m.candidate_id) },
      },
      cause,
      clock,
    );
    log.info({ cycleId, amendment: last.number, moved: moved.rowCount }, "amendment applied: displaced candidates moved and their cards reissued");
  }

  await publishEvent(
    tx,
    {
      type: "allocation.completed",
      cycleId,
      aggregateId: runId,
      data: { runId, active: makeActive, inputHash, outputHash: result.outputHash, stats },
    },
    cause,
    clock,
  );
  log.info({ runId, cycleId, active: makeActive, outputHash: result.outputHash, ...stats }, "allocation run completed");
}

/**
 * Everything the run reads, in a fixed order, and a fingerprint of it. Two runs that read the same data have the
 * same input hash, and must then produce the same output hash.
 */
async function loadSnapshot(tx: PoolClient, cycleId: string) {
  const centreRows = await tx.query<{
    id: string;
    district_code: string;
    capacity: number;
    ground_floor_seats: number;
    scribe_seats: number;
  }>(
    // ALL centres, cancelled ones included: the base allocation never changes; cancellations are amendments.
    `select id, district_code, capacity, ground_floor_seats, scribe_seats
       from centres where cycle_id = $1 order by id`,
    [cycleId],
  );
  const amendments = (
    await tx.query<{ number: number; centre_id: string }>(
      `select number, centre_id from amendments where cycle_id = $1 order by number`,
      [cycleId],
    )
  ).rows;
  const centres: CentreInput[] = centreRows.rows.map((c) => ({
    id: c.id,
    districtCode: c.district_code,
    capacity: c.capacity,
    groundFloorSeats: c.ground_floor_seats,
    scribeSeats: c.scribe_seats,
  }));

  const candidates: CandidateInput[] = [];
  const hash = createHash("sha256");
  for (const c of centres) hash.update(`C|${c.id}|${c.districtCode}|${c.capacity}|${c.groundFloorSeats}|${c.scribeSeats}\n`);

  // Read in pages of 50,000 (keyset pagination on id) so 9 lakh rows never sit in one result set.
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const page = await tx.query<{
      id: string;
      district_prefs: string[];
      needs_ground_floor: boolean;
      needs_scribe: boolean;
      applied_at: string;
    }>(
      `select id, district_prefs, needs_ground_floor, needs_scribe,
              to_char(applied_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as applied_at
         from candidates
        where cycle_id = $1 and eligible and district_prefs is not null and applied_at is not null and id > $2
        order by id
        limit 50000`,
      [cycleId, after],
    );
    for (const r of page.rows) {
      candidates.push({
        id: r.id,
        districtPrefs: r.district_prefs,
        needsGroundFloor: r.needs_ground_floor ?? false,
        needsScribe: r.needs_scribe ?? false,
        appliedAt: r.applied_at,
      });
      hash.update(`P|${r.id}|${r.district_prefs.join(",")}|${r.needs_ground_floor}|${r.needs_scribe}|${r.applied_at}\n`);
    }
    if (page.rows.length < 50000) break;
    after = page.rows[page.rows.length - 1]!.id;
  }
  // The amendments are part of the input: same base data + same amendments = same result.
  for (const a of amendments) hash.update(`A|${a.number}|${a.centre_id}\n`);
  return { centres, candidates, amendments, inputHash: hash.digest("hex") };
}

/** Bulk insert: arrays turned into rows by Postgres' unnest, 20,000 seats per statement. */
async function writeAssignments(tx: PoolClient, runId: string, assignments: Assignment[]): Promise<void> {
  const BATCH = 20_000;
  for (let i = 0; i < assignments.length; i += BATCH) {
    const chunk = assignments.slice(i, i + BATCH);
    await tx.query(
      `insert into seat_assignments (run_id, candidate_id, centre_id, shift, seat_no, ground_floor, scribe_room,
                                     needs_ground_floor, needs_scribe, pref_rank)
       select $1, c, ce, sh, sn, gf, sr, ng, ns, pr
         from unnest($2::uuid[], $3::text[], $4::smallint[], $5::int[], $6::bool[], $7::bool[], $8::bool[],
                     $9::bool[], $10::smallint[]) as t(c, ce, sh, sn, gf, sr, ng, ns, pr)`,
      [
        runId,
        chunk.map((a) => a.candidateId),
        chunk.map((a) => a.centreId),
        chunk.map((a) => a.shift),
        chunk.map((a) => a.seatNo),
        chunk.map((a) => a.groundFloor),
        chunk.map((a) => a.scribeRoom),
        chunk.map((a) => a.needsGroundFloor),
        chunk.map((a) => a.needsScribe),
        chunk.map((a) => a.prefRank),
      ],
    );
  }
}
