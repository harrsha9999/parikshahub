import { randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { systemClock } from "@ph/clock";
import { inTransaction, log, newCause, sendJob, withTrace, type Cause } from "@ph/messaging";
import { QUEUES } from "./config.js";
import { generateCandidates, generateCentres } from "./generate.js";
import { checkInvariants } from "./invariants.js";

type Traced = Request & { cause: Cause };
const causeOf = (req: Request<any>): Cause => (req as unknown as Traced).cause;

class NotFound extends Error {}

/**
 * Allocation API. Runs are not computed in the request: the API records a run and sends a job; the allocator worker
 * does the work. The caller polls the run's status.
 */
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
    res.json({ ok: true, service: "allocation" });
  });

  // ---- demo and scenario data (operator only once auth lands) ----
  const centresSpec = z.object({
    seed: z.int().default(42),
    centres: z.int().min(1).max(2000).default(450),
    districts: z.int().min(1).max(100).default(30),
    minSeats: z.int().min(1).default(200),
    maxSeats: z.int().max(5000).default(1200),
  });

  app.post("/cycles/:cycleId/centres/generate", async (req, res) => {
    const spec = centresSpec.parse(req.body ?? {});
    const cycleId = req.params.cycleId as string;
    const existing = await pool.query(`select count(*)::int as n from centres where cycle_id = $1`, [cycleId]);
    if (existing.rows[0].n > 0) {
      res.status(409).json({ error: "this cycle already has centres" });
      return;
    }
    const result = await inTransaction(pool, (tx) => generateCentres(tx, cycleId, spec.seed, spec));
    res.status(201).json(result);
  });

  app.post("/cycles/:cycleId/candidates/generate", async (req, res) => {
    const body = z
      .object({ seed: z.int().default(42), count: z.int().min(1).max(2_000_000), districts: z.int().default(30) })
      .parse(req.body ?? {});
    const cycleId = req.params.cycleId as string;
    const started = Date.now();
    const result = await inTransaction(pool, (tx) => generateCandidates(tx, cycleId, body.seed, body.count, body.districts));
    res.status(201).json({ ...result, ms: Date.now() - started });
  });

  // ---- allocation runs ----
  app.post("/cycles/:cycleId/allocation-runs", async (req, res) => {
    const cycleId = req.params.cycleId as string;
    const runId = randomUUID();
    await inTransaction(pool, async (tx) => {
      await tx.query(
        `insert into allocation_runs (id, cycle_id, status, requested_at) values ($1, $2, 'queued', $3)`,
        [runId, cycleId, systemClock.now()],
      );
      // The job and the run row are written together: a run is never queued without a job, or the reverse.
      await sendJob(tx, QUEUES.runs, { type: "allocation.run_requested", cycleId, aggregateId: runId, data: { runId } }, causeOf(req), systemClock);
    });
    res.status(202).json({ runId, status: "queued" });
  });

  app.get("/allocation-runs/:runId", async (req, res) => {
    const { rows } = await pool.query(
      `select id, cycle_id, status, active, requested_at, completed_at, input_hash, output_hash, stats, failure_reason
         from allocation_runs where id = $1`,
      [req.params.runId],
    );
    if (!rows[0]) throw new NotFound("no such run");
    res.json(rows[0]);
  });

  app.get("/cycles/:cycleId/allocation-runs", async (req, res) => {
    const { rows } = await pool.query(
      `select id, status, active, requested_at, completed_at, input_hash, output_hash, stats->'candidates' as candidates
         from allocation_runs where cycle_id = $1 order by requested_at`,
      [req.params.cycleId],
    );
    res.json(rows);
  });

  /** A candidate's seat in the active allocation (the admit card step builds on this). */
  app.get("/candidates/:candidateId/seat", async (req, res) => {
    const { rows } = await pool.query(
      `select a.centre_id, c.name as centre_name, c.district_code, a.shift, a.seat_no, a.ground_floor, a.scribe_room,
              a.pref_rank, r.id as run_id
         from seat_assignments a
         join allocation_runs r on r.id = a.run_id and r.active
         join centres c on c.id = a.centre_id
        where a.candidate_id = $1`,
      [req.params.candidateId],
    );
    if (!rows[0]) throw new NotFound("no seat for this candidate in the active allocation");
    res.json(rows[0]);
  });

  app.get("/internal/invariants", async (req, res) => {
    res.json(await checkInvariants(pool, req.query.cycle as string | undefined));
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) res.status(400).json({ error: "invalid request", issues: err.issues });
    else if (err instanceof NotFound) res.status(404).json({ error: err.message });
    else {
      log.error({ err }, "request failed");
      res.status(500).json({ error: "internal error" });
    }
  });

  return app;
}
