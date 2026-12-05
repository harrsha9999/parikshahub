import type { PoolClient } from "pg";
import type { Clock } from "@ph/clock";
import { log } from "@ph/messaging";
import { config } from "./config.js";

/**
 * Merit and selection.
 *   Ranking (brief): normalised marks, high first; ties by fewer wrong answers, then earlier date of birth.
 *   Our additions: an unknown date of birth sorts after known ones; the last tie-break is the candidate id, so the
 *   order is always the same.
 *   Selection (our assumption until the board says otherwise): posts are filled in merit order, departments in
 *   their published order: with D1 = 100 posts and D2 = 50, ranks 1-100 go to D1 and 101-150 to D2.
 */
export interface DepartmentSnapshot {
  code: string;
  posts: number;
  ord: number;
}

/** Pull one normalisation version's marks from evaluation (its API, never its database) and rank them. */
export async function buildMerit(tx: PoolClient, cycleId: string, normVersion: number, clock: Clock) {
  // Two builders can start at once (the event worker, and a publication that needs the list). Lock first, then check:
  // the second waits for the first to commit, then sees the list exists and skips.
  await tx.query(`select pg_advisory_xact_lock(hashtext('merit:' || $1 || ':' || $2))`, [cycleId, normVersion]);
  const exists = await tx.query(`select 1 from merit_lists where cycle_id = $1 and norm_version = $2`, [cycleId, normVersion]);
  if (exists.rowCount) {
    await repairLateFacts(tx, cycleId, normVersion);
    return { built: false };
  }

  let after = "00000000-0000-0000-0000-000000000000";
  let keyVersion = 0;
  let inputHash = "";
  let total = 0;
  for (;;) {
    const res = await fetch(
      `${config.evaluationUrl}/internal/cycles/${encodeURIComponent(cycleId)}/normalised/${normVersion}?after=${after}&limit=5000`,
      { signal: AbortSignal.timeout(30_000) },
    );
    if (!res.ok) throw new Error(`evaluation answered ${res.status} for normalisation ${normVersion}`);
    const page = (await res.json()) as {
      key_version: number;
      input_hash: string;
      rows: Array<{ candidate_id: string; shift: number; raw_quarters: number; wrong: number; normalised_centi: number }>;
    };
    keyVersion = page.key_version;
    inputHash = page.input_hash;
    if (page.rows.length === 0) break;
    await tx.query(
      `insert into merit_rows (cycle_id, norm_version, candidate_id, normalised_centi, wrong, raw_quarters, shift, date_of_birth)
       select $1, $2, c, n, w, r, s, f.date_of_birth
         from unnest($3::uuid[], $4::int[], $5::smallint[], $6::int[], $7::smallint[]) as t(c, n, w, r, s)
         left join candidate_facts f on f.candidate_id = t.c`,
      [
        cycleId,
        normVersion,
        page.rows.map((r) => r.candidate_id),
        page.rows.map((r) => r.normalised_centi),
        page.rows.map((r) => r.wrong),
        page.rows.map((r) => r.raw_quarters),
        page.rows.map((r) => r.shift),
      ],
    );
    total += page.rows.length;
    after = page.rows[page.rows.length - 1]!.candidate_id;
  }
  // Fresh rows have no planner statistics: without this the ranking self-join below is a nested loop (n x n).
  await tx.query(`analyze merit_rows`);
  await rankMerit(tx, cycleId, normVersion);
  await tx.query(
    `insert into merit_lists (cycle_id, norm_version, key_version, input_hash, candidates, built_at) values ($1, $2, $3, $4, $5, $6)`,
    [cycleId, normVersion, keyVersion, inputHash, total, clock.now()],
  );
  log.info({ cycleId, normVersion, candidates: total }, "merit list built");
  return { built: true, candidates: total, keyVersion };
}

async function rankMerit(tx: PoolClient, cycleId: string, normVersion: number) {
  await tx.query(
    `update merit_rows m set rank = r.rank
       from (select candidate_id,
                    row_number() over (order by normalised_centi desc, wrong asc, date_of_birth asc nulls last, candidate_id asc) as rank
               from merit_rows where cycle_id = $1 and norm_version = $2) r
      where m.cycle_id = $1 and m.norm_version = $2 and m.candidate_id = r.candidate_id`,
    [cycleId, normVersion],
  );
}

/**
 * A registration event can be slower than the marks. Dates of birth that arrived after the list was built are
 * filled in and the list re-ranked (date of birth breaks ties). Once a revision has been written from this list it is
 * left alone: published revisions must rebuild identically (scenario 18).
 */
async function repairLateFacts(tx: PoolClient, cycleId: string, normVersion: number) {
  const used = await tx.query(`select 1 from revisions where cycle_id = $1 and norm_version = $2`, [cycleId, normVersion]);
  if (used.rowCount) return;
  const repaired = await tx.query(
    `update merit_rows m set date_of_birth = f.date_of_birth from candidate_facts f
      where m.cycle_id = $1 and m.norm_version = $2 and f.candidate_id = m.candidate_id and m.date_of_birth is null`,
    [cycleId, normVersion],
  );
  if (repaired.rowCount) await rankMerit(tx, cycleId, normVersion);
}

/** Write a revision's rows (rank, marks, selected department) from a merit list and a departments snapshot. */
export async function writeRevisionRows(tx: PoolClient, cycleId: string, revision: number, normVersion: number, depts: DepartmentSnapshot[]) {
  await tx.query(
    `with d as (
       select code, posts, sum(posts) over (order by ord, code) as upto
         from jsonb_to_recordset($4::jsonb) as x(code text, posts int, ord int))
     insert into revision_rows (cycle_id, revision, rank, candidate_id, application_no, date_of_birth, normalised_centi,
                                wrong, raw_quarters, shift, department_code)
     select $1, $2, m.rank, m.candidate_id, f.application_no, m.date_of_birth, m.normalised_centi, m.wrong, m.raw_quarters,
            m.shift, (select d.code from d where m.rank > d.upto - d.posts and m.rank <= d.upto)
       from merit_rows m left join candidate_facts f on f.candidate_id = m.candidate_id
      where m.cycle_id = $1 and m.norm_version = $3`,
    [cycleId, revision, normVersion, JSON.stringify(depts)],
  );
  // The revision diff joins these fresh rows against the previous revision: give the planner real row counts.
  await tx.query(`analyze revision_rows`);
}

/** SHA-256 over every row, in rank order: the fingerprint of exactly what a revision publishes. */
export async function revisionHash(tx: PoolClient, cycleId: string, revision: number): Promise<{ hash: string; rows: number }> {
  const { rows } = await tx.query<{ hash: string; n: number }>(
    `select encode(sha256(convert_to(coalesce(string_agg(
              rank || '|' || candidate_id || '|' || normalised_centi || '|' || wrong || '|' || coalesce(department_code, ''),
              E'\\n' order by rank), ''), 'UTF8')), 'hex') as hash,
            count(*)::int as n
       from revision_rows where cycle_id = $1 and revision = $2`,
    [cycleId, revision],
  );
  return { hash: rows[0]!.hash, rows: rows[0]!.n };
}
