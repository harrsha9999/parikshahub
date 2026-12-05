import type { Pool, PoolClient } from "pg";
import { offsetClock, systemClock, type Clock } from "@ph/clock";
import { inTransaction, log, newCause, publishEvent, withTrace, type Cause } from "@ph/messaging";
import { config } from "./config.js";
import { buildMerit, revisionHash, writeRevisionRows, type DepartmentSnapshot } from "./merit.js";

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

/** This cycle's clock (real time plus the offset registration announced). */
export async function clockFor(db: Pool | PoolClient, cycleId: string): Promise<Clock> {
  const { rows } = await db.query<{ offset_ms: string }>(`select offset_ms from cycle_clocks where cycle_id = $1`, [cycleId]);
  const offset = Number(rows[0]?.offset_ms ?? 0);
  return offsetClock(() => offset);
}

interface Readiness {
  ready: boolean;
  keyVersion: number | null;
  normVersion: number | null;
  blockers: string[];
}

async function readiness(cycleId: string): Promise<Readiness> {
  const res = await fetch(`${config.evaluationUrl}/internal/cycles/${encodeURIComponent(cycleId)}/publication-readiness`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new HttpError(503, `cannot reach evaluation to check the publication gate (${res.status})`);
  return (await res.json()) as Readiness;
}

/**
 * Schedule revision N for the announced minute. Refused unless evaluation's gate is clear (invariant 6): every sheet
 * scored against the current key and normalised, nothing unread, in review, quarantined or in conflict, attendance
 * closed. The rows, their hash, the departments as they are now, and who changed since revision N-1 are all
 * recorded at once. Announced as results.revision_scheduled, so the read model can load the rows before the minute.
 */
export async function schedulePublication(
  pool: Pool,
  cycleId: string,
  input: { publishAt: string; reason: string },
  cause: Cause,
) {
  const gate = await readiness(cycleId);
  if (!gate.ready || gate.normVersion === null) {
    throw new HttpError(409, "the publication gate is not clear", { blockers: gate.blockers });
  }
  const normVersion = gate.normVersion;

  return inTransaction(pool, async (tx) => {
    await tx.query(`select pg_advisory_xact_lock(hashtext('publish:' || $1))`, [cycleId]);
    const clock = await clockFor(tx, cycleId);
    const publishAt = new Date(input.publishAt);
    if (!(publishAt.getTime() > clock.now().getTime())) {
      throw new HttpError(409, "the publication minute must be in the future (by this cycle's clock)", { now: clock.now() });
    }
    const pending = await tx.query(`select revision from revisions where cycle_id = $1 and status = 'scheduled'`, [cycleId]);
    if (pending.rowCount) throw new HttpError(409, `revision ${pending.rows[0].revision} is already scheduled and not yet live`);

    await buildMerit(tx, cycleId, normVersion, clock);
    const depts = await tx.query<DepartmentSnapshot>(
      `select code, posts, display_order as ord from departments where cycle_id = $1 order by display_order, code`,
      [cycleId],
    );
    const { rows: rv } = await tx.query<{ r: number }>(`select coalesce(max(revision), 0) + 1 as r from revisions where cycle_id = $1`, [cycleId]);
    const revision = rv[0]!.r;
    if (revision > 1 && input.reason.trim().length < 10) throw new HttpError(400, "a correction needs a reason that explains it");

    await writeRevisionRows(tx, cycleId, revision, normVersion, depts.rows);
    const { hash, rows } = await revisionHash(tx, cycleId, revision);

    // Who changed compared with the previous revision (rank, marks or department).
    let changed = 0;
    if (revision > 1) {
      const diff = await tx.query(
        `insert into revision_changes (cycle_id, revision, candidate_id, before, after)
         select $1, $2, coalesce(n.candidate_id, o.candidate_id),
                case when o.candidate_id is null then null else jsonb_build_object('rank', o.rank, 'normalised', o.normalised_centi / 100.0, 'department', o.department_code) end,
                case when n.candidate_id is null then null else jsonb_build_object('rank', n.rank, 'normalised', n.normalised_centi / 100.0, 'department', n.department_code) end
           from (select * from revision_rows where cycle_id = $1 and revision = $2) n
           full join (select * from revision_rows where cycle_id = $1 and revision = $2 - 1) o on o.candidate_id = n.candidate_id
          where o.candidate_id is null or n.candidate_id is null
             or o.rank <> n.rank or o.normalised_centi <> n.normalised_centi
             or coalesce(o.department_code, '') <> coalesce(n.department_code, '')`,
        [cycleId, revision],
      );
      changed = diff.rowCount ?? 0;
    }

    await tx.query(
      `insert into revisions (cycle_id, revision, norm_version, key_version, reason, publish_at, status, hash, rows,
                              departments_snapshot, changed, created_at)
       values ($1, $2, $3, $4, $5, $6, 'scheduled', $7, $8, $9, $10, $11)`,
      [cycleId, revision, normVersion, gate.keyVersion, input.reason, publishAt, hash, rows, JSON.stringify(depts.rows), changed, clock.now()],
    );
    await publishEvent(
      tx,
      {
        type: "results.revision_scheduled",
        cycleId,
        aggregateId: cycleId,
        aggregateVersion: revision,
        data: { cycleId, revision, normVersion, keyVersion: gate.keyVersion, publishAt: publishAt.toISOString(), reason: input.reason, hash, rows, changed },
      },
      cause,
      clock,
    );
    log.info({ cycleId, revision, publishAt, rows, changed, hash }, "results revision scheduled");
    return { revision, normVersion, publishAt: publishAt.toISOString(), rows, changed, hash };
  });
}

/**
 * At each revision's minute (by its cycle's clock): mark it published, supersede the previous one, and announce
 * results.revision_published with the departments affected (notifications and department webhooks follow).
 * Candidates' visibility does not depend on this loop: the read model compares the clock with the minute itself.
 */
export async function publishDueOnce(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ cycle_id: string; revision: number }>(
    `select r.cycle_id, r.revision from revisions r left join cycle_clocks c on c.cycle_id = r.cycle_id
      where r.status = 'scheduled'
        and r.publish_at <= now() + make_interval(secs => coalesce(c.offset_ms, 0)::double precision / 1000)`,
  );
  for (const due of rows) {
    const cause = newCause();
    await withTrace({ traceId: cause.traceId }, () =>
      inTransaction(pool, async (tx) => {
        const clock = await clockFor(tx, due.cycle_id);
        const r = await tx.query<{ status: string; reason: string; hash: string; changed: number; publish_at: Date; departments_snapshot: DepartmentSnapshot[] }>(
          `select status, reason, hash, changed, publish_at, departments_snapshot from revisions where cycle_id = $1 and revision = $2 for update`,
          [due.cycle_id, due.revision],
        );
        const rev = r.rows[0];
        if (!rev || rev.status !== "scheduled") return;
        await tx.query(`update revisions set status = 'superseded' where cycle_id = $1 and status = 'published'`, [due.cycle_id]);
        await tx.query(`update revisions set status = 'published', published_at = $3 where cycle_id = $1 and revision = $2`, [due.cycle_id, due.revision, clock.now()]);
        const affected =
          due.revision === 1
            ? rev.departments_snapshot.map((d) => d.code)
            : (
                await tx.query<{ code: string }>(
                  `select distinct code from (
                     select before->>'department' as code from revision_changes where cycle_id = $1 and revision = $2
                     union select after->>'department' from revision_changes where cycle_id = $1 and revision = $2) x
                    where code is not null`,
                  [due.cycle_id, due.revision],
                )
              ).rows.map((x) => x.code);
        await publishEvent(
          tx,
          {
            type: "results.revision_published",
            cycleId: due.cycle_id,
            aggregateId: due.cycle_id,
            aggregateVersion: due.revision,
            data: {
              cycleId: due.cycle_id,
              revision: due.revision,
              publishAt: rev.publish_at.toISOString(),
              reason: rev.reason,
              hash: rev.hash,
              changed: rev.changed,
              affectedDepartments: affected,
            },
          },
          cause,
          clock,
        );
        log.info({ cycleId: due.cycle_id, revision: due.revision, affectedDepartments: affected }, "results revision published");
      }),
    ).catch((err) => log.warn({ err, ...due }, "publishing a due revision failed; will retry"));
  }
  return rows.length;
}

/**
 * Scenario 18: rebuild a revision's rows from history (the immutable normalisation version it was built from, the
 * departments snapshot it recorded, and the ranking rules), and prove the result matches the published fingerprint.
 * If it does not match, nothing is written.
 */
export async function rebuildRevision(pool: Pool, cycleId: string, revision: number) {
  return inTransaction(pool, async (tx) => {
    const r = await tx.query<{ norm_version: number; hash: string; departments_snapshot: DepartmentSnapshot[] }>(
      `select norm_version, hash, departments_snapshot from revisions where cycle_id = $1 and revision = $2`,
      [cycleId, revision],
    );
    const rev = r.rows[0];
    if (!rev) throw new HttpError(404, "no such revision");
    await tx.query(`delete from revision_rows where cycle_id = $1 and revision = $2`, [cycleId, revision]);
    await buildMerit(tx, cycleId, rev.norm_version, systemClock);
    await writeRevisionRows(tx, cycleId, revision, rev.norm_version, rev.departments_snapshot);
    const rebuilt = await revisionHash(tx, cycleId, revision);
    if (rebuilt.hash !== rev.hash) {
      throw new HttpError(409, "the rebuilt list does not match the published fingerprint; nothing was changed", {
        published: rev.hash,
        rebuilt: rebuilt.hash,
      });
    }
    return { revision, matches: true, hash: rebuilt.hash, rows: rebuilt.rows };
  });
}
