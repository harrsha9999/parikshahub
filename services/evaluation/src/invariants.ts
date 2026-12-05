import type { Pool } from "pg";

export interface InvariantResult {
  invariant: number;
  name: string;
  ok: boolean;
  detail: string;
  violations: unknown[];
}

/** Invariants 4 and 5 (and the absent-candidate rule), checked on the live data. */
export async function checkInvariants(pool: Pool, cycleId?: string): Promise<InvariantResult[]> {
  const params = cycleId ? [cycleId] : [];
  const bf = cycleId ? `and b.cycle_id = $1` : "";
  const sf = cycleId ? `and s.cycle_id = $1` : "";
  const xf = cycleId ? `and x.cycle_id = $1` : "";

  // Lost: a sheet the hub delivered (received) whose bytes never became a sheet record.
  const lost = await pool.query(
    `select i.hub_id, i.batch_id, i.sheet_ref, i.sha256 from batch_items i
       join upload_batches b on b.hub_id = i.hub_id and b.batch_id = i.batch_id
      where i.received_at is not null ${bf}
        and not exists (select 1 from sheets s where s.sha256 = i.sha256)
      limit 50`,
    params,
  );
  // Counted twice: more than one counted sheet for a candidate and shift (also a unique index).
  const twice = await pool.query(
    `select s.candidate_id, s.shift, count(*) as sheets from sheets s
      where s.status in ('read', 'needs_review', 'flagged_absent') ${sf}
      group by s.cycle_id, s.candidate_id, s.shift having count(*) > 1 limit 50`,
    params,
  );
  // Scored when it must not be: scores against the current key for a sheet that is not readable now.
  const wrongScored = await pool.query(
    `select x.sheet_id, s.status from scores x
       join sheets s on s.id = x.sheet_id
       join key_sets k on k.cycle_id = x.cycle_id and k.version = x.key_version and k.current
      where s.status <> 'read' and s.status <> 'flagged_absent' ${xf}
      limit 50`,
    params,
  );
  // Absent but counted: a readable sheet whose candidate is marked absent.
  const absentCounted = await pool.query(
    `select s.id, s.candidate_id from sheets s
       join attendance a on a.cycle_id = s.cycle_id and a.candidate_id = s.candidate_id and a.shift = s.shift
      where s.status = 'read' and a.status = 'absent' ${sf} limit 50`,
    params,
  );
  // Traceability: every score names a sheet with that hash, and an existing key version.
  const untraceable = await pool.query(
    `select x.sheet_id, x.key_version from scores x
      where (not exists (select 1 from sheets s where s.id = x.sheet_id and s.sha256 = x.sheet_sha256)
         or not exists (select 1 from key_sets k where k.cycle_id = x.cycle_id and k.version = x.key_version)) ${xf}
      limit 50`,
    params,
  );
  // Normalised marks trace to a score (sheet + key version) and to their normalisation version.
  const nf = cycleId ? `and m.cycle_id = $1` : "";
  const untraceableNorm = await pool.query(
    `select m.candidate_id, m.norm_version from normalised_marks m
      where (not exists (select 1 from scores x where x.sheet_id = m.sheet_id and x.key_version = m.key_version
                                                  and x.raw_quarters = m.raw_quarters)
         or not exists (select 1 from normalisation_versions v where v.cycle_id = m.cycle_id and v.version = m.norm_version
                                                                and v.key_version = m.key_version)) ${nf}
      limit 50`,
    params,
  );
  untraceable.rows.push(...untraceableNorm.rows);
  untraceable.rowCount = (untraceable.rowCount ?? 0) + (untraceableNorm.rowCount ?? 0);

  const backlog = await pool.query<{ received: string; review: string; quarantined: string }>(
    `select count(*) filter (where status = 'received') as received,
            count(*) filter (where status = 'needs_review') as review,
            count(*) filter (where status = 'quarantined') as quarantined
       from sheets s where true ${sf}`,
    params,
  );
  const b = backlog.rows[0]!;
  const v4 = [...lost.rows, ...twice.rows, ...wrongScored.rows];
  return [
    {
      invariant: 4,
      name: "No answer sheet is lost, or scored twice, however many times it is uploaded",
      ok: v4.length === 0,
      detail:
        v4.length === 0
          ? `ok; waiting to be read: ${b.received}, in human review: ${b.review}, quarantined (alerted): ${b.quarantined}`
          : `${lost.rowCount} lost, ${twice.rowCount} counted twice, ${wrongScored.rowCount} scored while not readable`,
      violations: v4,
    },
    {
      invariant: 4,
      name: "A sheet for a candidate marked absent is flagged, not counted",
      ok: absentCounted.rowCount === 0,
      detail: absentCounted.rowCount === 0 ? "ok" : `${absentCounted.rowCount} absent candidate(s) still counted`,
      violations: absentCounted.rows,
    },
    {
      invariant: 5,
      name: "Every mark traces to its sheet image, the answer key version and the normalisation version that produced it",
      ok: untraceable.rowCount === 0,
      detail: untraceable.rowCount === 0 ? "ok" : `${untraceable.rowCount} score(s) cannot be traced`,
      violations: untraceable.rows,
    },
  ];
}
