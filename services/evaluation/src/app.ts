import { randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { systemClock } from "@ph/clock";
import { cycleClock, inTransaction, log, newCause, withTrace, type Cause, requestError, withStatementTimeout } from "@ph/messaging";
import type { Storage } from "@ph/storage";
import { explainChange } from "./explain.js";
import { decideObjection, decisionSchema, fileObjections, objectionSchema } from "./objections.js";
import { checkInvariants } from "./invariants.js";
import {
  attendanceSchema,
  claimReview,
  closeCentreShift,
  generateReadSheets,
  keySetSchema,
  publishKeySet,
  recordAttendance,
  reviewSchema,
  submitReview,
} from "./operations.js";
import { decodeSheet } from "@ph/contracts";
import { config } from "./config.js";
import { queueScoreAll } from "./scoring.js";
import { announceBatch, completeBatch, HttpError, receiveSheet } from "./sheets.js";

type Traced = Request & { cause: Cause };
const causeOf = (req: Request<any>): Cause => (req as unknown as Traced).cause;
const clock = systemClock;

/** Request bodies (exported for the OpenAPI generator, scripts/openapi-schemas.mjs). */
export const manifestSchema = z.object({
  cycleId: z.string().min(1),
  sheets: z
    .array(z.object({ sheetRef: z.string().min(1).max(80), sha256: z.string().regex(/^[0-9a-fA-F]{64}$/), sizeBytes: z.int().positive() }))
    .min(1)
    .max(20_000),
});

export function createApp(pool: Pool, storage: Storage) {
  /** The clock of one exam cycle: every deadline and timestamp for that exam follows it (scenario tests move it). */
  const at = (cycleId: string) => cycleClock(pool, cycleId);
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use((req: Request, res: Response, next: NextFunction) => {
    const traceId = (req.header("x-trace-id") ?? randomUUID()).slice(0, 64);
    (req as Traced).cause = newCause(traceId);
    res.setHeader("x-trace-id", traceId);
    withTrace({ traceId }, () => next());
  });

  app.get("/health", async (_req, res) => {
    await pool.query("select 1");
    res.json({ ok: true, service: "evaluation" });
  });

  // ---- scanning hubs: resumable uploads ----

  /** Announce (or re-announce) a batch's manifest. Answers with the sheets still missing. */
  app.put("/hubs/:hubId/batches/:batchId", async (req, res) => {
    const body = manifestSchema.parse(req.body);
    res.json(await announceBatch(pool, req.params.hubId as string, req.params.batchId as string, body.cycleId, body.sheets, await at(body.cycleId)));
  });

  app.get("/hubs/:hubId/batches/:batchId", async (req, res) => {
    const { rows } = await pool.query(
      `select b.status, b.sheets_expected, count(i.received_at) as received,
              count(*) filter (where i.outcome = 'duplicate') as duplicates
         from upload_batches b join batch_items i on i.hub_id = b.hub_id and i.batch_id = b.batch_id
        where b.hub_id = $1 and b.batch_id = $2 group by b.hub_id, b.batch_id`,
      [req.params.hubId, req.params.batchId],
    );
    if (!rows[0]) throw new HttpError(404, "no such batch");
    res.json(rows[0]);
  });

  app.put(
    "/hubs/:hubId/batches/:batchId/sheets/:sheetRef",
    express.raw({ type: "application/octet-stream", limit: "2mb" }),
    async (req, res) => {
      const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const p = req.params as { hubId: string; batchId: string; sheetRef: string };
      res.json(await receiveSheet(pool, storage, p.hubId, p.batchId, p.sheetRef, bytes, causeOf(req), clock));
    },
  );

  app.post("/hubs/:hubId/batches/:batchId/complete", async (req, res) => {
    res.json(await completeBatch(pool, req.params.hubId as string, req.params.batchId as string, clock));
  });

  // ---- answer keys and scoring ----
  app.post("/cycles/:cycleId/key-sets", async (req, res) => {
    const input = keySetSchema.parse(req.body);
    res.status(201).json(await publishKeySet(pool, req.params.cycleId as string, input, causeOf(req), await at(req.params.cycleId as string)));
  });

  /** Queue any readable sheet not yet scored against a key version (safe to repeat). */
  app.post("/cycles/:cycleId/key-sets/:version/score", async (req, res) => {
    const clock = await at(req.params.cycleId as string);
    const result = await inTransaction(pool, (tx) =>
      queueScoreAll(tx, req.params.cycleId as string, Number(req.params.version), causeOf(req), clock),
    );
    res.status(202).json(result);
  });

  // ---- public: answer keys (published to candidates so they can check their answers and object) ----
  app.get("/public/answer-keys/:cycleId", async (req, res) => {
    const { rows } = await pool.query(
      `select version, kind, reason, created_at as "publishedAt", current, objections_close_at as "objectionsCloseAt"
         from key_sets where cycle_id = $1 order by version`,
      [req.params.cycleId],
    );
    res.json(rows);
  });

  /** One key version for one shift: the accepted option(s) per question; dropped questions marked. */
  app.get("/public/answer-keys/:cycleId/:version/:shift", async (req, res) => {
    const version = z.coerce.number().int().positive().parse(req.params.version);
    const shift = z.coerce.number().int().min(1).max(3).parse(req.params.shift);
    const { rows } = await pool.query(
      `select question_no as q, accepted, dropped from answer_keys
        where cycle_id = $1 and key_version = $2 and shift = $3 order by question_no`,
      [req.params.cycleId, version, shift],
    );
    if (rows.length === 0) throw new HttpError(404, "no such answer key");
    res.json(rows);
  });

  app.get("/cycles/:cycleId/progress", async (req, res) => {
    const cycleId = req.params.cycleId as string;
    const sheets = await pool.query(`select status, count(*)::int as n from sheets where cycle_id = $1 group by status`, [cycleId]);
    const keys = await pool.query(
      `select k.version, k.kind, k.current, (select count(*)::int from scores x where x.cycle_id = k.cycle_id and x.key_version = k.version) as scored
         from key_sets k where k.cycle_id = $1 order by k.version`,
      [cycleId],
    );
    const counters = await pool.query(`select sheets_received, duplicate_receipts from cycle_counters where cycle_id = $1`, [cycleId]);
    const review = await pool.query(`select count(*)::int as open from review_tasks where cycle_id = $1 and status = 'open'`, [cycleId]);
    res.json({
      sheets: Object.fromEntries(sheets.rows.map((r) => [r.status, r.n])),
      keySets: keys.rows,
      receipts: counters.rows[0] ?? { sheets_received: 0, duplicate_receipts: 0 },
      reviewOpen: review.rows[0].open,
    });
  });

  /** Why a candidate got their marks: per question, against a key version (the current one by default). */
  app.get("/candidates/:candidateId/marks", async (req, res) => {
    const { rows } = await pool.query(
      `select x.key_version, x.shift, x.raw_quarters / 4.0 as raw, x.correct, x.wrong, x.blank, x.dropped_awarded,
              x.outcome, x.sheet_sha256, k.kind, k.current
         from scores x join key_sets k on k.cycle_id = x.cycle_id and k.version = x.key_version
        where x.candidate_id = $1 order by x.key_version`,
      [req.params.candidateId],
    );
    if (!rows[0]) throw new HttpError(404, "no marks for this candidate yet");
    res.json(rows);
  });

  /** Why marks changed between two key versions (defaults: the latest two). */
  app.get("/candidates/:candidateId/marks/changes", async (req, res) => {
    const from = req.query.from ? Number(req.query.from) : undefined;
    const to = req.query.to ? Number(req.query.to) : undefined;
    res.json(await explainChange(pool, req.params.candidateId as string, from, to));
  });

  /** Each key revision's journey (rescoring, blocked with reason, normalised) and the normalisation versions. */
  app.get("/cycles/:cycleId/revisions", async (req, res) => {
    const processes = await pool.query(
      `select key_version, status, blocked_reason, norm_version, updated_at from revision_processes where cycle_id = $1 order by key_version`,
      [req.params.cycleId],
    );
    const versions = await pool.query(
      `select version, key_version, method, reason, candidates, stats, input_hash, created_at
         from normalisation_versions where cycle_id = $1 order by version`,
      [req.params.cycleId],
    );
    res.json({
      revisions: processes.rows,
      normalisations: versions.rows.map((v) => ({ ...v, stats: JSON.parse(v.stats) })),
    });
  });

  /** Quarantined sheets: the people who must act on them see this list (and the alert events). */
  app.get("/cycles/:cycleId/alerts", async (req, res) => {
    const { rows } = await pool.query(
      `select id as sheet_id, sha256, first_hub_id as hub_id, problem, read_at as quarantined_at
         from sheets where cycle_id = $1 and status in ('quarantined', 'conflict') order by read_at`,
      [req.params.cycleId],
    );
    res.json(rows);
  });

  // ---- objections to the provisional key ----
  app.post("/cycles/:cycleId/objections", async (req, res) => {
    const input = objectionSchema.parse(req.body);
    res.status(201).json(await fileObjections(pool, req.params.cycleId as string, input, causeOf(req), await at(req.params.cycleId as string)));
  });

  app.get("/objection-batches/:batchId", async (req, res) => {
    const batch = await pool.query(`select * from objection_batches where id = $1`, [req.params.batchId]);
    if (!batch.rows[0]) throw new HttpError(404, "no such objection batch");
    const items = await pool.query(
      `select id, shift, question_no, claimed_answer, status, decided_at from objection_items where batch_id = $1 order by shift, question_no`,
      [req.params.batchId],
    );
    res.json({ ...batch.rows[0], items: items.rows });
  });

  app.post("/objection-items/:itemId/decision", async (req, res) => {
    const input = decisionSchema.parse(req.body);
    res.json(await decideObjection(pool, req.params.itemId as string, input, causeOf(req), clock));
  });

  /** For subject experts: objections per question (to prepare the revised key). */
  app.get("/cycles/:cycleId/objections/summary", async (req, res) => {
    const { rows } = await pool.query(
      `select i.shift, i.question_no, count(*)::int as objections,
              count(*) filter (where i.status = 'upheld')::int as upheld,
              count(*) filter (where i.status = 'pending' and b.status = 'paid')::int as awaiting_decision
         from objection_items i join objection_batches b on b.id = i.batch_id
        where i.cycle_id = $1 group by i.shift, i.question_no order by objections desc limit 200`,
      [req.params.cycleId],
    );
    res.json(rows);
  });

  // ---- attendance ----
  app.post("/cycles/:cycleId/attendance", async (req, res) => {
    const input = attendanceSchema.parse(req.body);
    res.json(await recordAttendance(pool, req.params.cycleId as string, input, causeOf(req), await at(req.params.cycleId as string)));
  });

  app.post("/cycles/:cycleId/centres/:centreId/shifts/:shift/close", async (req, res) => {
    const { expectedRecords } = z.object({ expectedRecords: z.int().nonnegative() }).parse(req.body);
    await closeCentreShift(pool, req.params.cycleId as string, req.params.centreId as string, Number(req.params.shift), expectedRecords, await at(req.params.cycleId as string));
    res.json({ closed: true });
  });

  // ---- human review ----
  app.post("/cycles/:cycleId/review/claim", async (req, res) => {
    const { reviewer } = z.object({ reviewer: z.string().min(1) }).parse(req.body);
    const sheet = await claimReview(pool, req.params.cycleId as string, reviewer, await at(req.params.cycleId as string));
    if (!sheet) {
      res.status(204).end();
      return;
    }
    res.json(sheet);
  });

  /**
   * What the scanner captured on a sheet in review, for the expert reading it: the header and the 150 marks as they
   * appear on the scan (a smudge or a double mark is why the machine could not settle it). Only while it is in review.
   */
  app.get("/review/:sheetId/scan", async (req, res) => {
    const sheetId = z.uuid().parse(req.params.sheetId);
    const { rows } = await pool.query<{ object_key: string; status: string; claimed_by: string | null; claimed_until: Date | null; problem: string | null }>(
      `select s.object_key, t.status, t.claimed_by, t.claimed_until, s.problem
         from review_tasks t join sheets s on s.id = t.sheet_id where t.sheet_id = $1`,
      [sheetId],
    );
    const t = rows[0];
    if (!t || t.status !== "open") throw new HttpError(404, "this sheet is not waiting for review");
    const scan = decodeSheet(await storage.get(t.object_key));
    res.json({
      sheetId,
      claimedBy: t.claimed_by,
      claimedUntil: t.claimed_until,
      problem: t.problem,
      header: scan.ok ? scan.header : null,
      marks: scan.ok ? scan.responses : null,
      unreadable: scan.ok ? null : scan.problem,
    });
  });

  app.post("/review/:sheetId", async (req, res) => {
    const input = reviewSchema.parse(req.body);
    res.json(await submitReview(pool, z.uuid().parse(req.params.sheetId), input, causeOf(req), clock));
  });

  // ---- scale data (operator only) ----
  app.post("/cycles/:cycleId/synthetic-sheets", async (req, res) => {
    const { count, seed } = z.object({ count: z.int().min(1).max(1_000_000), seed: z.int().default(1) }).parse(req.body);
    res.status(201).json(await generateReadSheets(pool, req.params.cycleId as string, count, seed, await at(req.params.cycleId as string)));
  });

  /**
   * The publication gate's questions to evaluation (invariant 6): is every sheet scored against the current key,
   * normalised, with nothing unread, in review, quarantined or in conflict, and attendance closed where it was sent?
   */
  app.get("/internal/cycles/:cycleId/publication-readiness", async (req, res) => {
    const cycleId = req.params.cycleId as string;
    const blockers: string[] = [];
    const key = await pool.query<{ version: number; kind: string }>(`select version, kind from key_sets where cycle_id = $1 and current`, [cycleId]);
    const rev = key.rows[0]
      ? await pool.query<{ status: string; blocked_reason: string | null; norm_version: number | null }>(
          `select status, blocked_reason, norm_version from revision_processes where cycle_id = $1 and key_version = $2`,
          [cycleId, key.rows[0].version],
        )
      : null;
    if (!key.rows[0]) blockers.push("no answer key has been published");
    else if (key.rows[0].kind === "provisional")
      // Invariant 6 says the FINAL key. A provisional key is open to objections, so nothing may be published on it:
      // after objections the experts publish the revised key (even if no answer changed), and that one can be.
      blockers.push("only the provisional answer key has been published; results need the final (revised) key");
    else if (rev?.rows[0]?.status !== "normalised") blockers.push(`marks for key version ${key.rows[0].version} are not normalised yet (${rev?.rows[0]?.status}: ${rev?.rows[0]?.blocked_reason ?? ""})`);
    const sheets = await pool.query<{ status: string; n: number }>(
      `select status, count(*)::int as n from sheets where cycle_id = $1 and status in ('received', 'needs_review', 'quarantined', 'conflict') group by status`,
      [cycleId],
    );
    for (const s of sheets.rows) blockers.push(`${s.n} sheet(s) ${s.status.replace("_", " ")}: every sheet must be resolved first`);
    // Sheets a hub announced in a manifest that have not arrived (a broken upload). The same bytes arriving through
    // another hub count as arrived.
    const missing = await pool.query<{ hub_id: string; batch_id: string; n: number }>(
      `select i.hub_id, i.batch_id, count(*)::int as n
         from batch_items i join upload_batches b on b.hub_id = i.hub_id and b.batch_id = i.batch_id
        where b.cycle_id = $1 and i.received_at is null
          and not exists (select 1 from sheets s where s.sha256 = i.sha256)
        group by i.hub_id, i.batch_id`,
      [cycleId],
    );
    for (const m of missing.rows) blockers.push(`${m.n} sheet(s) announced by ${m.hub_id} batch ${m.batch_id} have not arrived`);
    // Full join: a centre that closed saying "10 records" and has sent none has no attendance row to join from.
    const att = await pool.query<{ centre_id: string; shift: number; received: number; expected: number | null }>(
      `with a as (select centre_id, shift, count(*)::int as received from attendance where cycle_id = $1 group by centre_id, shift),
            r as (select centre_id, shift, expected_records from centre_reports where cycle_id = $1)
       select centre_id, shift, coalesce(a.received, 0) as received, r.expected_records as expected
         from a full join r using (centre_id, shift)
        where r.expected_records is null or coalesce(a.received, 0) < r.expected_records`,
      [cycleId],
    );
    for (const a of att.rows) {
      blockers.push(a.expected === null
        ? `centre ${a.centre_id} shift ${a.shift} has not closed its attendance`
        : `centre ${a.centre_id} shift ${a.shift} sent ${a.received} of ${a.expected} attendance records`);
    }
    // Every centre and shift where candidates were seated must close its attendance, even one that sent nothing.
    const expected = await fetch(`${config.allocationUrl}/internal/cycles/${encodeURIComponent(cycleId)}/expected-attendance`, { signal: AbortSignal.timeout(15_000) })
      .then((r) => (r.ok ? (r.json() as Promise<Array<{ centreId: string; shift: number }>>) : null))
      .catch(() => null);
    if (!expected) blockers.push("allocation did not answer: cannot confirm that every centre has reported attendance");
    else if (expected.length) {
      const closed = await pool.query<{ centre_id: string; shift: number }>(`select centre_id, shift from centre_reports where cycle_id = $1`, [cycleId]);
      const done = new Set(closed.rows.map((r) => `${r.centre_id}|${r.shift}`));
      const silent = expected.filter((e) => !done.has(`${e.centreId}|${e.shift}`));
      if (silent.length) {
        blockers.push(`${silent.length} centre-shift(s) with seated candidates have not reported attendance (${silent.slice(0, 5).map((e) => `${e.centreId} shift ${e.shift}`).join(", ")}${silent.length > 5 ? ", ..." : ""})`);
      }
    }
    const normVersion = rev?.rows[0]?.norm_version ?? null;
    res.json({ cycleId, ready: blockers.length === 0, keyVersion: key.rows[0]?.version ?? null, keyKind: key.rows[0]?.kind ?? null, normVersion, blockers });
  });

  /** Normalised marks of one normalisation version, in candidate-id order, a page at a time (for results). */
  app.get("/internal/cycles/:cycleId/normalised/:version", async (req, res) => {
    const after = (req.query.after as string | undefined) ?? "00000000-0000-0000-0000-000000000000";
    const limit = Math.min(Number(req.query.limit ?? 5000), 10_000);
    const version = await pool.query(`select key_version, input_hash, candidates from normalisation_versions where cycle_id = $1 and version = $2`, [req.params.cycleId, req.params.version]);
    if (!version.rows[0]) throw new HttpError(404, "no such normalisation version");
    const { rows } = await pool.query(
      `select candidate_id, sheet_id, shift, raw_quarters, wrong, normalised_centi
         from normalised_marks where cycle_id = $1 and norm_version = $2 and candidate_id > $3
        order by candidate_id limit $4`,
      [req.params.cycleId, req.params.version, after, limit],
    );
    res.json({ ...version.rows[0], rows });
  });

  /** Synthetic sheets for given candidates (scale tests that also need real, registered candidates). */
  app.post("/cycles/:cycleId/synthetic-sheets/for", async (req, res) => {
    const { candidates, seed } = z
      .object({ candidates: z.array(z.object({ candidateId: z.uuid(), shift: z.int().min(1).max(3) })).min(1).max(100_000), seed: z.int().default(1) })
      .parse(req.body);
    res.status(201).json(await generateReadSheets(pool, req.params.cycleId as string, candidates.length, seed, await at(req.params.cycleId as string), candidates));
  });

  app.get("/internal/invariants", async (req, res) => {
    res.json(await withStatementTimeout(pool, 25_000, (db) => checkInvariants(db, req.query.cycle as string | undefined)));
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
