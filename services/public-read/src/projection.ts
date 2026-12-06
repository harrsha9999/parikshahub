import { cardChanged, upsertCards } from "./cards.js";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { inTransaction, log, PermanentError, type Envelope } from "@ph/messaging";
import { config } from "./config.js";

/**
 * Building the read model from other services' events (and their APIs for bulk rows):
 *   cycle.clock_set             -> this cycle's clock
 *   results.revision_scheduled  -> load the revision's rows and changes now, before its minute
 */
export const PROJECTED_EVENTS = ["cycle.clock_set", "results.revision_scheduled", "admit_card.changed"] as const;

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${config.resultsUrl}${path}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`results answered ${res.status} for ${path}`);
  return (await res.json()) as T;
}

/** Copy one revision (rows and changes) from results into this read model. Safe to repeat. */
export async function loadRevision(
  tx: PoolClient,
  r: { cycleId: string; revision: number; publishAt: string; reason: string; hash: string; rows: number; changed: number },
) {
  await tx.query(`delete from result_rows where cycle_id = $1 and revision = $2`, [r.cycleId, r.revision]);
  await tx.query(`delete from result_changes where cycle_id = $1 and revision = $2`, [r.cycleId, r.revision]);
  await tx.query(
    `insert into result_revisions (cycle_id, revision, publish_at, reason, hash, rows, changed, status)
     values ($1, $2, $3, $4, $5, $6, $7, 'loading')
     on conflict (cycle_id, revision) do update set status = 'loading'`,
    [r.cycleId, r.revision, r.publishAt, r.reason, r.hash, r.rows, r.changed],
  );
  let afterRank = 0;
  let loaded = 0;
  for (;;) {
    const page = await getJson<any[]>(`/internal/cycles/${encodeURIComponent(r.cycleId)}/revisions/${r.revision}/rows?afterRank=${afterRank}&limit=5000`);
    if (page.length === 0) break;
    await tx.query(
      `insert into result_rows (cycle_id, revision, candidate_id, rank, application_no, date_of_birth, normalised_centi,
                                raw_quarters, wrong, shift, department_code)
       select $1, $2, c, rk, a, d::date, n, rq, w, s, dep
         from unnest($3::uuid[], $4::int[], $5::text[], $6::text[], $7::int[], $8::int[], $9::smallint[], $10::smallint[], $11::text[])
              as t(c, rk, a, d, n, rq, w, s, dep)`,
      [
        r.cycleId,
        r.revision,
        page.map((x) => x.candidate_id),
        page.map((x) => x.rank),
        page.map((x) => x.application_no),
        page.map((x) => x.date_of_birth),
        page.map((x) => x.normalised_centi),
        page.map((x) => x.raw_quarters),
        page.map((x) => x.wrong),
        page.map((x) => x.shift),
        page.map((x) => x.department_code),
      ],
    );
    loaded += page.length;
    afterRank = page[page.length - 1].rank;
  }
  if (loaded !== r.rows) throw new Error(`revision ${r.revision}: loaded ${loaded} rows, expected ${r.rows}; will retry`);
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const page = await getJson<any[]>(`/internal/cycles/${encodeURIComponent(r.cycleId)}/revisions/${r.revision}/changes?after=${after}`);
    if (page.length === 0) break;
    await tx.query(
      `insert into result_changes (cycle_id, revision, candidate_id, before, after)
       select $1, $2, c, b::jsonb, a::jsonb from unnest($3::uuid[], $4::text[], $5::text[]) as t(c, b, a)`,
      [r.cycleId, r.revision, page.map((x) => x.candidate_id), page.map((x) => JSON.stringify(x.before)), page.map((x) => JSON.stringify(x.after))],
    );
    after = page[page.length - 1].candidate_id;
  }
  await tx.query(`update result_revisions set status = 'ready', loaded_at = now() where cycle_id = $1 and revision = $2`, [r.cycleId, r.revision]);
  log.info({ cycleId: r.cycleId, revision: r.revision, rows: loaded, publishAt: r.publishAt }, "results revision loaded into the read model");
}

const scheduled = z.object({
  cycleId: z.string(),
  revision: z.int().positive(),
  publishAt: z.iso.datetime(),
  reason: z.string(),
  hash: z.string(),
  rows: z.int(),
  changed: z.int(),
});

export async function handleEvent(message: Envelope, tx: PoolClient) {
  if (message.type === "admit_card.changed") {
    await upsertCards(tx, [cardChanged.parse(message.data)]);
    return;
  }
  if (message.type === "cycle.clock_set") {
    const d = z.object({ cycleId: z.string(), offsetMs: z.int(), setAt: z.number() }).parse(message.data);
    await tx.query(
      `insert into cycle_clocks (cycle_id, offset_ms, set_at) values ($1, $2, $3)
       on conflict (cycle_id) do update set offset_ms = excluded.offset_ms, set_at = excluded.set_at
       where excluded.set_at > cycle_clocks.set_at`,
      [d.cycleId, d.offsetMs, d.setAt],
    );
    return;
  }
  if (message.type === "results.revision_scheduled") {
    await loadRevision(tx, scheduled.parse(message.data));
    return;
  }
  throw new PermanentError(`unexpected event ${message.type}`);
}

/**
 * Wipe a cycle's results from the read model and rebuild them from results' history (every revision it holds).
 * Proves the read model is derived data, not a second source of truth.
 */
export async function rebuildCycle(pool: Pool, cycleId: string) {
  const revisions = await getJson<any[]>(`/cycles/${encodeURIComponent(cycleId)}/revisions`);
  return inTransaction(pool, async (tx) => {
    await tx.query(`delete from result_rows where cycle_id = $1`, [cycleId]);
    await tx.query(`delete from result_changes where cycle_id = $1`, [cycleId]);
    await tx.query(`delete from result_revisions where cycle_id = $1`, [cycleId]);
    for (const r of revisions) {
      await loadRevision(tx, {
        cycleId,
        revision: r.revision,
        publishAt: new Date(r.publish_at).toISOString(),
        reason: r.reason,
        hash: r.hash,
        rows: r.rows,
        changed: r.changed,
      });
    }
    return { cycleId, revisions: revisions.length };
  });
}
