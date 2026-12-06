import type { Pool, PoolClient } from "pg";
import type { Clock } from "@ph/clock";
import { cycleClock, inTransaction, log, newCause, publishEvent, withTrace } from "@ph/messaging";

/**
 * Normalisation (from the brief):
 *   normalised = (raw - shift mean) / shift SD * overall SD + overall mean, rounded to 2 decimal places.
 *
 * Computed in one SQL statement with Postgres numeric (high-precision decimal, not binary floating point), from raw
 * marks that are exact (integer quarters). Rounding happens once, at the end. Our decisions:
 *   - population SD (every candidate is counted, not a sample);
 *   - a shift whose SD is 0 gets the overall mean;
 *   - rounding half away from zero (Postgres round);
 *   - counted: sheets currently "read" with a score for this key version (absent, quarantined, conflicting and
 *     unreviewed sheets are not).
 * Each run is a new version recording its statistics and an input fingerprint; versions are never edited.
 */
export const METHOD = "z-score per shift onto overall distribution; population SD; SD 0 -> overall mean; round half away from zero to 2 dp";

export async function normalise(tx: PoolClient, cycleId: string, keyVersion: number, reason: string, clock: Clock) {
  const { rows: vrows } = await tx.query<{ v: number }>(
    `select coalesce(max(version), 0) + 1 as v from normalisation_versions where cycle_id = $1`,
    [cycleId],
  );
  const version = vrows[0]!.v;
  // Scorers have usually just written thousands of rows; without fresh statistics the planner can pick a nested
  // loop that takes minutes (seen: 50,000 sheets, 6 minutes) instead of a hash join (0.25 s).
  await tx.query(`analyze scores, sheets`);

  const base = `
    with base as (
      select x.candidate_id, x.sheet_id, x.shift, x.raw_quarters, x.wrong, x.raw_quarters::numeric / 4 as raw
        from scores x join sheets s on s.id = x.sheet_id and s.status = 'read'
       where x.cycle_id = $1 and x.key_version = $2
    ),
    by_shift as (select shift, count(*) as n, avg(raw) as mean, stddev_pop(raw) as sd from base group by shift),
    overall as (select count(*) as n, avg(raw) as mean, stddev_pop(raw) as sd from base)`;

  const stats = await tx.query<{ stats: string; input_hash: string; n: string }>(
    `${base}
     select json_build_object(
              'shifts', (select json_object_agg(shift, json_build_object('n', n, 'mean', mean::text, 'sd', sd::text)) from by_shift),
              'overall', (select json_build_object('n', n, 'mean', mean::text, 'sd', sd::text) from overall))::text as stats,
            (select md5(coalesce(string_agg(sheet_id::text || ':' || raw_quarters, ',' order by sheet_id), '')) from base) as input_hash,
            (select count(*) from base) as n`,
    [cycleId, keyVersion],
  );
  const s = stats.rows[0]!;
  if (Number(s.n) === 0) throw new Error("nothing to normalise: no scored sheets for this key version");

  await tx.query(
    `insert into normalisation_versions (cycle_id, version, key_version, method, reason, candidates, stats, input_hash, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [cycleId, version, keyVersion, METHOD, reason, Number(s.n), s.stats, s.input_hash, clock.now()],
  );
  await tx.query(
    `${base}
     insert into normalised_marks (cycle_id, norm_version, candidate_id, sheet_id, key_version, shift, raw_quarters, wrong, normalised_centi)
     select $1, $3, b.candidate_id, b.sheet_id, $2, b.shift, b.raw_quarters, b.wrong,
            (round(case when sh.sd = 0 then o.mean else (b.raw - sh.mean) / sh.sd * o.sd + o.mean end, 2) * 100)::int
       from base b join by_shift sh on sh.shift = b.shift cross join overall o`,
    [cycleId, keyVersion, version],
  );
  return { version, candidates: Number(s.n), inputHash: s.input_hash, stats: JSON.parse(s.stats) };
}

/** Something that changes who is counted (a sheet settled late, attendance changed) needs a fresh normalisation. */
export async function requireRenormalisation(tx: PoolClient, cycleId: string, clock: Clock) {
  await tx.query(
    `update revision_processes p set status = 'rescoring', blocked_reason = null, updated_at = $2
       from key_sets k
      where p.cycle_id = $1 and k.cycle_id = p.cycle_id and k.version = p.key_version and k.current
        and p.status = 'normalised'`,
    [cycleId, clock.now()],
  );
}

/**
 * One pass of the coordinator (a process manager): moves each key revision forward, or records why it waits.
 *   - a revision whose key is no longer current: superseded
 *   - sheets not yet read (uploaded but unread, or in human review): blocked; normalisation must wait, because one
 *     missing sheet changes its shift's mean for everyone
 *   - sheets still being (re)scored: rescoring
 *   - otherwise: normalise, then announce marks.normalised (results takes it from there)
 * A failure leaves the revision where it was; the next pass tries again. Safe with several coordinators: each
 * revision is handled under a per-cycle advisory lock.
 */
export async function coordinateOnce(pool: Pool, clock: Clock): Promise<number> {
  await pool.query(
    `update revision_processes p set status = 'superseded', updated_at = $1
       from key_sets k where k.cycle_id = p.cycle_id and k.version = p.key_version and not k.current
        and p.status <> 'superseded'`,
    [clock.now()],
  );
  const { rows } = await pool.query<{ cycle_id: string; key_version: number }>(
    `select cycle_id, key_version from revision_processes where status in ('rescoring', 'blocked') order by updated_at limit 20`,
  );
  let advanced = 0;
  for (const p of rows) {
    const cause = newCause();
    const cyc = await cycleClock(pool, p.cycle_id, clock); // the exam's own clock
    await withTrace({ traceId: cause.traceId }, () =>
      inTransaction(pool, async (tx) => {
        const locked = await tx.query<{ ok: boolean }>(`select pg_try_advisory_xact_lock(hashtext('coord:' || $1)) as ok`, [p.cycle_id]);
        if (!locked.rows[0]!.ok) return;
        const c = await tx.query<{ read: string; unread: string; in_review: string; unscored: string }>(
          `select count(*) filter (where s.status = 'read') as read,
                  count(*) filter (where s.status = 'received') as unread,
                  count(*) filter (where s.status = 'needs_review') as in_review,
                  count(*) filter (where s.status = 'read' and not exists
                     (select 1 from scores x where x.sheet_id = s.id and x.key_version = $2)) as unscored
             from sheets s where s.cycle_id = $1`,
          [p.cycle_id, p.key_version],
        );
        const unread = Number(c.rows[0]!.unread);
        const inReview = Number(c.rows[0]!.in_review);
        const unscored = Number(c.rows[0]!.unscored);
        if (unread + inReview > 0) {
          const reason = `waiting for ${inReview} sheet(s) in human review and ${unread} not yet read; normalisation needs every sheet`;
          await tx.query(
            `update revision_processes set status = 'blocked', blocked_reason = $3, updated_at = $4 where cycle_id = $1 and key_version = $2`,
            [p.cycle_id, p.key_version, reason, cyc.now()],
          );
          return;
        }
        if (Number(c.rows[0]!.read) === 0) {
          // A key published before any sheet arrived: nothing to normalise yet. Say so once, and wait.
          await tx.query(
            `update revision_processes set status = 'blocked', blocked_reason = $3, updated_at = $4
              where cycle_id = $1 and key_version = $2 and blocked_reason is distinct from $3`,
            [p.cycle_id, p.key_version, "no answer sheets read yet for this cycle", cyc.now()],
          );
          return;
        }
        if (unscored > 0) {
          await tx.query(
            `update revision_processes set status = 'rescoring', blocked_reason = $3, updated_at = $4 where cycle_id = $1 and key_version = $2`,
            [p.cycle_id, p.key_version, `${unscored} sheet(s) still to score`, cyc.now()],
          );
          return;
        }
        const result = await normalise(tx, p.cycle_id, p.key_version, `key version ${p.key_version} fully scored`, cyc);
        await tx.query(
          `update revision_processes set status = 'normalised', blocked_reason = null, norm_version = $3, updated_at = $4
            where cycle_id = $1 and key_version = $2`,
          [p.cycle_id, p.key_version, result.version, cyc.now()],
        );
        await publishEvent(
          tx,
          {
            type: "marks.normalised",
            cycleId: p.cycle_id,
            aggregateId: p.cycle_id,
            aggregateVersion: result.version,
            data: {
              cycleId: p.cycle_id,
              keyVersion: p.key_version,
              normVersion: result.version,
              candidates: result.candidates,
              inputHash: result.inputHash,
            },
          },
          cause,
          cyc,
        );
        log.info({ cycleId: p.cycle_id, keyVersion: p.key_version, normVersion: result.version, candidates: result.candidates }, "marks normalised");
        advanced++;
      }),
    ).catch((err) => log.warn({ err, cycleId: p.cycle_id }, "coordinator step failed; will retry on the next pass"));
  }
  return advanced;
}
