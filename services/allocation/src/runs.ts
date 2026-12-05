import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { log, publishEvent, type Cause } from "@ph/messaging";
import type { Clock } from "@ph/clock";
import { allocate, type Assignment, type CandidateInput, type CentreInput } from "./algorithm.js";

/**
 * Executes one allocation run inside the caller's transaction (the consumer's transaction, so the inbox record,
 * every seat, the run's result and the outgoing event commit together or not at all). A worker killed halfway
 * leaves nothing behind; the job is redelivered and the run is done again from the start.
 */
export async function executeRun(tx: PoolClient, runId: string, cause: Cause, clock: Clock): Promise<void> {
  const run = await tx.query<{ cycle_id: string; status: string }>(
    `select cycle_id, status from allocation_runs where id = $1 for update`,
    [runId],
  );
  const row = run.rows[0];
  if (!row) throw new Error(`no allocation run ${runId}`);
  if (row.status === "completed" || row.status === "failed") return;
  const cycleId = row.cycle_id;
  const started = Date.now();

  const { centres, candidates, inputHash } = await loadSnapshot(tx, cycleId);
  const loadedMs = Date.now() - started;
  const result = allocate(centres, candidates);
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
  const writtenMs = Date.now() - started - loadedMs - allocatedMs;

  // The first successful run of a cycle becomes the official allocation; later runs are kept for comparison.
  const active = await tx.query(`select 1 from allocation_runs where cycle_id = $1 and active`, [cycleId]);
  const makeActive = active.rowCount === 0;
  const stats = { ...result.stats, timingsMs: { load: loadedMs, allocate: allocatedMs, write: writtenMs } };
  await tx.query(
    `update allocation_runs set status = 'completed', completed_at = $2, input_hash = $3, output_hash = $4,
            stats = $5, active = $6 where id = $1`,
    [runId, clock.now(), inputHash, result.outputHash, JSON.stringify(stats), makeActive],
  );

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
    `select id, district_code, capacity, ground_floor_seats, scribe_seats
       from centres where cycle_id = $1 and cancelled_at is null order by id`,
    [cycleId],
  );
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
  return { centres, candidates, inputHash: hash.digest("hex") };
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
