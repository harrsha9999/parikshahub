import type { Pool } from "pg";

export interface InvariantResult {
  invariant: number;
  name: string;
  ok: boolean;
  detail: string;
  violations: unknown[];
}

/**
 * Invariants 2 and 3 plus accessibility, checked on the live data rather than trusted from the algorithm.
 */
export async function checkInvariants(pool: Pool, cycleId?: string): Promise<InvariantResult[]> {
  const params = cycleId ? [cycleId] : [];
  const runFilter = cycleId ? `and r.cycle_id = $1` : "";

  const overfilled = await pool.query(
    `select r.cycle_id, a.centre_id, a.shift, count(*) as allocated, max(c.capacity) as capacity
       from seat_assignments a
       join allocation_runs r on r.id = a.run_id and r.active
       join centres c on c.id = a.centre_id
      where true ${runFilter}
      group by r.cycle_id, a.centre_id, a.shift
     having count(*) > max(c.capacity)
      limit 50`,
    params,
  );

  const seatProblems = await pool.query(
    `select r.cycle_id, a.candidate_id, a.centre_id, a.shift, a.seat_no,
            (a.needs_ground_floor and not a.ground_floor) as ground_floor_unmet,
            (a.needs_scribe and not a.scribe_room) as scribe_unmet
       from seat_assignments a
       join allocation_runs r on r.id = a.run_id and r.active
      where ((a.needs_ground_floor and not a.ground_floor) or (a.needs_scribe and not a.scribe_room)) ${runFilter}
      limit 50`,
    params,
  );

  // Every candidate a completed run read got exactly one seat: seats written = candidates read.
  // (One seat per candidate and one candidate per seat are also unique indexes.)
  const unseated = await pool.query(
    `select r.id as run_id, r.cycle_id, (r.stats->>'candidates')::int as candidates_read, count(a.candidate_id) as seats
       from allocation_runs r
       left join seat_assignments a on a.run_id = r.id
      where r.status = 'completed' ${runFilter}
      group by r.id
     having count(a.candidate_id) <> (r.stats->>'candidates')::int`,
    params,
  );

  // Not a violation: candidates who became eligible after the active run (they need the next run or an amendment).
  const latecomers = await pool.query<{ n: string }>(
    `select count(*) as n
       from allocation_runs r
       join candidates p on p.cycle_id = r.cycle_id and p.eligible and p.district_prefs is not null
       left join seat_assignments a on a.run_id = r.id and a.candidate_id = p.id
      where r.active and a.candidate_id is null ${runFilter}`,
    params,
  );

  const notRepeatable = await pool.query(
    `select r.cycle_id, r.input_hash, array_agg(distinct r.output_hash) as output_hashes
       from allocation_runs r
      where r.status = 'completed' ${runFilter}
      group by r.cycle_id, r.input_hash
     having count(distinct r.output_hash) > 1`,
    params,
  );

  const cycleFilter = cycleId ? `and k.cycle_id = $1` : "";
  const duplicateCards = await pool.query(
    `select k.candidate_id, count(*) as current_cards from admit_cards k
      where k.status in ('queued', 'generated') ${cycleFilter}
      group by k.candidate_id having count(*) > 1 limit 50`,
    params,
  );
  // Gaps: in a cycle whose cards were released, every seated candidate of the active run has a current card.
  const missingCards = await pool.query(
    `select r.cycle_id, count(*) as seated_without_card
       from allocation_runs r
       join seat_assignments a on a.run_id = r.id
      where r.active ${runFilter}
        and exists (select 1 from admit_cards x where x.cycle_id = r.cycle_id)
        and not exists (select 1 from admit_cards k where k.candidate_id = a.candidate_id and k.status in ('queued', 'generated'))
      group by r.cycle_id`,
    params,
  );
  const stalePhoto = await pool.query(
    `select k.candidate_id, k.version, k.photo_version as card_photo, p.photo_version as latest_photo
       from admit_cards k join candidates p on p.id = k.candidate_id
      where k.status = 'generated' and k.photo_version < p.photo_version ${cycleFilter}
      limit 50`,
    params,
  );
  const cardViolations = [...duplicateCards.rows, ...missingCards.rows, ...stalePhoto.rows];

  return [
    {
      invariant: 8,
      name: "One valid admit card per seated candidate, built from the latest photo; replaced cards are invalid",
      ok: cardViolations.length === 0,
      detail:
        cardViolations.length === 0
          ? "ok"
          : `${duplicateCards.rowCount} with two current cards; ${missingCards.rowCount} cycle(s) with seated candidates lacking a card; ${stalePhoto.rowCount} card(s) with an old photo`,
      violations: cardViolations,
    },
    {
      invariant: 2,
      name: "No centre and shift is allocated more candidates than it has seats",
      ok: overfilled.rowCount === 0,
      detail: overfilled.rowCount === 0 ? "ok" : `${overfilled.rowCount} centre-shift(s) over capacity`,
      violations: overfilled.rows,
    },
    {
      invariant: 3,
      name: "Each candidate holds exactly one seat; the same data always gives the same allocation",
      ok: unseated.rowCount === 0 && notRepeatable.rowCount === 0,
      detail:
        unseated.rowCount === 0 && notRepeatable.rowCount === 0
          ? `ok; ${latecomers.rows[0]?.n ?? 0} candidate(s) became eligible after the active run and await the next one`
          : `${unseated.rowCount} run(s) where seats written differ from candidates read; ${notRepeatable.rowCount} input(s) with differing results`,
      violations: [...unseated.rows, ...notRepeatable.rows],
    },
    {
      invariant: 2,
      name: "Every accessibility need is met (ground floor, scribe room)",
      ok: seatProblems.rowCount === 0,
      detail: seatProblems.rowCount === 0 ? "ok" : `${seatProblems.rowCount} need(s) unmet`,
      violations: seatProblems.rows,
    },
  ];
}
