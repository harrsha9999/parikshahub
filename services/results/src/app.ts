import { randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { inTransaction, log, newCause, withTrace, type Cause, requestError } from "@ph/messaging";
import { revisionHash } from "./merit.js";
import { HttpError, rebuildRevision, schedulePublication } from "./publish.js";

type Traced = Request & { cause: Cause };
const causeOf = (req: Request<any>): Cause => (req as unknown as Traced).cause;

/** Request bodies (exported for the OpenAPI generator, scripts/openapi-schemas.mjs). */
export const departmentsSchema = z.object({
  departments: z
    .array(z.object({ code: z.string().regex(/^[A-Z0-9-]{2,20}$/), name: z.string().min(2), posts: z.int().min(0), webhookUrl: z.url().optional() }))
    .min(1)
    .max(100),
});

export const publicationSchema = z.object({ publishAt: z.iso.datetime(), reason: z.string().min(3).max(1000) });

export function createApp(pool: Pool) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, res: Response, next: NextFunction) => {
    const traceId = (req.header("x-trace-id") ?? randomUUID()).slice(0, 64);
    (req as Traced).cause = newCause(traceId);
    res.setHeader("x-trace-id", traceId);
    withTrace({ traceId }, () => next());
  });

  app.get("/health", async (_req, res) => {
    await pool.query("select 1");
    res.json({ ok: true, service: "results" });
  });

  // ---- departments ----
  /** Public: department names and posts, so a candidate's "selected for RDPR" can say what RDPR is. */
  app.get("/public/departments/:cycleId", async (req, res) => {
    const { rows } = await pool.query(
      `select code, name, posts from departments where cycle_id = $1 order by display_order`,
      [req.params.cycleId],
    );
    res.setHeader("cache-control", "public, max-age=60");
    res.json(rows);
  });


  /** Set a cycle's departments and posts. Each revision snapshots them, so later changes never alter history. */
  app.put("/cycles/:cycleId/departments", async (req, res) => {
    const { departments } = departmentsSchema.parse(req.body);
    await inTransaction(pool, async (tx) => {
      await tx.query(`delete from departments where cycle_id = $1`, [req.params.cycleId]);
      for (const [i, d] of departments.entries()) {
        await tx.query(
          `insert into departments (cycle_id, code, name, posts, display_order, webhook_url) values ($1, $2, $3, $4, $5, $6)`,
          [req.params.cycleId, d.code, d.name, d.posts, i + 1, d.webhookUrl ?? null],
        );
      }
    });
    res.json({ departments: departments.length });
  });

  app.get("/cycles/:cycleId/departments", async (req, res) => {
    const { rows } = await pool.query(`select code, name, posts, display_order, webhook_url from departments where cycle_id = $1 order by display_order`, [req.params.cycleId]);
    res.json(rows);
  });

  // ---- publication ----

  app.post("/cycles/:cycleId/publications", async (req, res) => {
    const input = publicationSchema.parse(req.body);
    res.status(201).json(await schedulePublication(pool, req.params.cycleId as string, input, causeOf(req)));
  });

  app.get("/cycles/:cycleId/revisions", async (req, res) => {
    const { rows } = await pool.query(
      `select revision, norm_version, key_version, reason, publish_at, status, hash, rows, changed, created_at, published_at
         from revisions where cycle_id = $1 order by revision`,
      [req.params.cycleId],
    );
    res.json(rows);
  });

  app.get("/cycles/:cycleId/revisions/:revision/changes", async (req, res) => {
    const { rows } = await pool.query(
      `select candidate_id, before, after from revision_changes where cycle_id = $1 and revision = $2 order by candidate_id limit 5000`,
      [req.params.cycleId, req.params.revision],
    );
    res.json(rows);
  });

  /**
   * A department's selections: in the live revision, or in ?revision=N. Notifications ask by number, so a message
   * about revision 1 that is processed late still carries revision 1's list, not whatever is live by then.
   */
  app.get("/cycles/:cycleId/departments/:code/selections", async (req, res) => {
    const { rows } = await pool.query(
      `select r.revision, x.rank, x.candidate_id, x.application_no, x.normalised_centi / 100.0 as normalised
         from revisions r join revision_rows x on x.cycle_id = r.cycle_id and x.revision = r.revision
        where r.cycle_id = $1 and x.department_code = $2
          and case when $3::int is null then r.status = 'published' else r.revision = $3 and r.status <> 'scheduled' end
        order by x.rank`,
      [req.params.cycleId, req.params.code, req.query.revision === undefined ? null : Number(req.query.revision)],
    );
    res.json(rows);
  });

  // ---- for the read model (public-read), page by page ----
  app.get("/internal/cycles/:cycleId/revisions/:revision/rows", async (req, res) => {
    const afterRank = Number(req.query.afterRank ?? 0);
    const limit = Math.min(Number(req.query.limit ?? 5000), 10_000);
    const { rows } = await pool.query(
      `select rank, candidate_id, application_no, date_of_birth::text as date_of_birth, normalised_centi, wrong, raw_quarters, shift, department_code
         from revision_rows where cycle_id = $1 and revision = $2 and rank > $3 order by rank limit $4`,
      [req.params.cycleId, req.params.revision, afterRank, limit],
    );
    res.json(rows);
  });

  /** Every revision that has been published, and how many candidates it owes news to (invariant 9 counts them). */
  app.get("/internal/published-revisions", async (_req, res) => {
    const { rows } = await pool.query(
      `select cycle_id as "cycleId", revision, published_at as "publishedAt",
              case when revision = 1 then rows else changed end as "owedNews"
         from revisions where published_at is not null order by cycle_id, revision`,
    );
    res.json(rows);
  });

  app.get("/internal/cycles/:cycleId/revisions/:revision/changes", async (req, res) => {
    const after = (req.query.after as string | undefined) ?? "00000000-0000-0000-0000-000000000000";
    const { rows } = await pool.query(
      `select candidate_id, before, after from revision_changes where cycle_id = $1 and revision = $2 and candidate_id > $3
        order by candidate_id limit 5000`,
      [req.params.cycleId, req.params.revision, after],
    );
    res.json(rows);
  });

  // ---- scenario 18: the merit list is deleted, then rebuilt from history ----
  app.delete("/cycles/:cycleId/revisions/:revision/rows", async (req, res) => {
    const r = await pool.query(`select norm_version from revisions where cycle_id = $1 and revision = $2`, [req.params.cycleId, req.params.revision]);
    if (!r.rows[0]) throw new HttpError(404, "no such revision");
    await inTransaction(pool, async (tx) => {
      await tx.query(`delete from revision_rows where cycle_id = $1 and revision = $2`, [req.params.cycleId, req.params.revision]);
      await tx.query(`delete from merit_rows where cycle_id = $1 and norm_version = $2`, [req.params.cycleId, r.rows[0].norm_version]);
      await tx.query(`delete from merit_lists where cycle_id = $1 and norm_version = $2`, [req.params.cycleId, r.rows[0].norm_version]);
    });
    res.json({ deleted: true });
  });

  app.post("/cycles/:cycleId/revisions/:revision/rebuild", async (req, res) => {
    res.json(await rebuildRevision(pool, req.params.cycleId as string, Number(req.params.revision)));
  });

  // ---- invariants 6 and 7 on live data ----
  app.get("/internal/invariants", async (req, res) => {
    const cycle = req.query.cycle as string | undefined;
    const params = cycle ? [cycle] : [];
    const f = cycle ? `and cycle_id = $1` : "";
    const early = await pool.query(`select cycle_id, revision from revisions where published_at < publish_at ${f}`, params);
    const revs = await pool.query<{ cycle_id: string; revision: number; hash: string; changed: number; reason: string }>(
      `select cycle_id, revision, hash, changed, reason from revisions where true ${f} order by cycle_id, revision`,
      params,
    );
    const silent: unknown[] = [];
    for (const r of revs.rows) {
      const client = await pool.connect();
      try {
        const now = await revisionHash(client, r.cycle_id, r.revision);
        const ch = await client.query<{ n: number }>(`select count(*)::int as n from revision_changes where cycle_id = $1 and revision = $2`, [r.cycle_id, r.revision]);
        if (now.rows > 0 && now.hash !== r.hash) silent.push({ ...r, problem: "rows differ from what was published" });
        if (ch.rows[0]!.n !== r.changed) silent.push({ ...r, problem: "recorded changes do not match" });
        if (r.revision > 1 && r.reason.trim().length < 10) silent.push({ ...r, problem: "correction without a reason" });
      } finally {
        client.release();
      }
    }
    res.json([
      {
        invariant: 6,
        name: "Nothing is published before its announced minute",
        ok: early.rowCount === 0,
        detail: early.rowCount === 0 ? "ok" : `${early.rowCount} revision(s) went live early`,
        violations: early.rows,
      },
      {
        invariant: 7,
        name: "A published result never changes silently: numbered revisions, with reasons and recorded changes",
        ok: silent.length === 0,
        detail: silent.length === 0 ? `ok; ${revs.rowCount} revision(s) checked against their fingerprints` : `${silent.length} problem(s)`,
        violations: silent,
      },
    ]);
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const bad = requestError(err);
    if (bad) {
      res.status(bad.status).json(bad.body);
      return;
    }
    if (err instanceof z.ZodError) res.status(400).json({ error: "invalid request", issues: err.issues });
    else if (err instanceof HttpError) res.status(err.status).json({ error: err.message, ...err.extra });
    else {
      log.error({ err }, "request failed");
      res.status(500).json({ error: "internal error" });
    }
  });
  return app;
}
