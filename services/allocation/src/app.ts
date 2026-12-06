import { randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { systemClock } from "@ph/clock";
import { cycleClock, inTransaction, log, newCause, sendJob, withTrace, type Cause, requestError, withStatementTimeout } from "@ph/messaging";
import { QUEUES } from "./config.js";
import { generateCandidates, generateCentres } from "./generate.js";
import { checkInvariants } from "./invariants.js";
import { cardPublicKeyPem, cardSnapshots, cardVerifyUrl, releaseCards, verifyCardToken, reissueAllCards } from "./cards.js";
import type { Storage } from "@ph/storage";

type Traced = Request & { cause: Cause };
const causeOf = (req: Request<any>): Cause => (req as unknown as Traced).cause;

class NotFound extends Error {}

/**
 * Allocation API. Runs are not computed in the request: the API records a run and sends a job; the allocator worker
 * does the work. The caller polls the run's status.
 */
const initials = (name: string | null) =>
  (name ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => `${w[0]!.toUpperCase()}.`)
    .join(" ");

/** Request bodies (exported for the OpenAPI generator, scripts/openapi-schemas.mjs). */
export const centresSpec = z.object({
  seed: z.int().default(42),
  centres: z.int().min(1).max(2000).default(450),
  districts: z.int().min(1).max(100).default(30),
  minSeats: z.int().min(1).default(200),
  maxSeats: z.int().max(5000).default(1200),
});

export function createApp(pool: Pool, cardsStorage: Storage) {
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
    const clock = await cycleClock(pool, cycleId);
    const runId = randomUUID();
    await inTransaction(pool, async (tx) => {
      await tx.query(
        `insert into allocation_runs (id, cycle_id, status, requested_at) values ($1, $2, 'queued', $3)`,
        [runId, cycleId, clock.now()],
      );
      // The job and the run row are written together: a run is never queued without a job, or the reverse.
      await sendJob(tx, QUEUES.runs, { type: "allocation.run_requested", cycleId, aggregateId: runId, data: { runId } }, causeOf(req), clock);
    });
    res.status(202).json({ runId, status: "queued" });
  });

  /**
   * A centre cancels (e.g. three days before the exam). Recorded as a numbered amendment; a run replaying the base
   * allocation plus every amendment moves only its candidates, then replaces the active allocation, reissues their
   * admit cards (the old ones become invalid) and announces who moved, so each is notified once.
   */
  app.post("/cycles/:cycleId/centres/:centreId/cancel", async (req, res) => {
    const { reason } = z.object({ reason: z.string().min(5).max(500) }).parse(req.body);
    const cycleId = req.params.cycleId as string;
    const clock = await cycleClock(pool, cycleId);
    const centreId = req.params.centreId as string;
    const result = await inTransaction(pool, async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtext('amend:' || $1))`, [cycleId]);
      const c = await tx.query<{ cancelled_at: Date | null }>(`select cancelled_at from centres where id = $1 and cycle_id = $2 for update`, [centreId, cycleId]);
      if (!c.rows[0]) throw new NotFound("no such centre in this cycle");
      if (c.rows[0].cancelled_at) return { already: true };
      const active = await tx.query(`select 1 from allocation_runs where cycle_id = $1 and active`, [cycleId]);
      if (!active.rowCount) throw new NotFound("this cycle has no allocation yet; just leave the centre out");
      await tx.query(`update centres set cancelled_at = $2 where id = $1`, [centreId, clock.now()]);
      const n = await tx.query<{ n: number }>(`select coalesce(max(number), 0) + 1 as n from amendments where cycle_id = $1`, [cycleId]);
      const number = n.rows[0]!.n;
      await tx.query(
        `insert into amendments (cycle_id, number, kind, centre_id, reason, created_at) values ($1, $2, 'centre_cancelled', $3, $4, $5)`,
        [cycleId, number, centreId, reason, clock.now()],
      );
      const runId = randomUUID();
      await tx.query(
        `insert into allocation_runs (id, cycle_id, status, requested_at, activate) values ($1, $2, 'queued', $3, true)`,
        [runId, cycleId, clock.now()],
      );
      await sendJob(tx, QUEUES.runs, { type: "allocation.run_requested", cycleId, aggregateId: runId, data: { runId } }, causeOf(req), clock);
      return { amendment: number, runId };
    });
    res.status(202).json(result);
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

  /** Every centre and shift with seated candidates in the active allocation: each must report attendance. */
  app.get("/internal/cycles/:cycleId/expected-attendance", async (req, res) => {
    const { rows } = await pool.query(
      `select a.centre_id as "centreId", a.shift, count(*)::int as seated
         from allocation_runs r join seat_assignments a on a.run_id = r.id
         join centres c on c.id = a.centre_id and c.cancelled_at is null
        where r.cycle_id = $1 and r.active
        group by a.centre_id, a.shift order by a.centre_id, a.shift`,
      [req.params.cycleId],
    );
    res.json(rows);
  });

  // ---- admit cards ----
  app.post("/cycles/:cycleId/admit-cards/release", async (req, res) => {
    const result = await inTransaction(pool, (tx) => releaseCards(tx, req.params.cycleId as string, causeOf(req), systemClock));
    res.status(202).json(result);
  });

  /** Re-issue every current card in the bulk queue (schedule or layout changed). Old versions show INVALID. */
  app.post("/cycles/:cycleId/admit-cards/reissue", async (req, res) => {
    const { reason } = z.object({ reason: z.string().min(5).max(200) }).parse(req.body);
    const result = await inTransaction(pool, (tx) => reissueAllCards(tx, req.params.cycleId as string, reason, causeOf(req), systemClock));
    res.status(202).json(result);
  });

  /** Public notice data: whether admit cards are out for an exam, since when, and how many are ready. */
  app.get("/public/admit-card-status/:cycleId", async (req, res) => {
    const { rows } = await pool.query(
      `select min(issued_at) filter (where version = 1) as "releasedAt",
              count(*) filter (where status = 'generated')::int as ready,
              count(*) filter (where status in ('queued', 'generated'))::int as current
         from admit_cards where cycle_id = $1`,
      [req.params.cycleId],
    );
    res.json({ cycleId: req.params.cycleId, released: rows[0].releasedAt !== null, ...rows[0] });
  });

  app.get("/cycles/:cycleId/admit-cards/progress", async (req, res) => {
    const { rows } = await pool.query(
      `select priority, status, count(*)::int as cards, max(generated_at) as last_generated_at
         from admit_cards where cycle_id = $1 group by priority, status order by priority, status`,
      [req.params.cycleId],
    );
    res.json(rows);
  });

  /**
   * The candidate's own view (public, behind Caddy at /admit-card/*): proves who they are with the date of birth,
   * like results; a wrong date gets the same answer as an unknown id (invariant 10). Then the same status and PDF.
   */
  async function candidateWithDob(candidateId: string, dob: unknown) {
    if (!/^[0-9a-f-]{36}$/i.test(candidateId) || typeof dob !== "string") throw new NotFound("no admit card for these details");
    const c = await pool.query(`select 1 from candidates where id = $1 and date_of_birth is not null and date_of_birth = $2`, [candidateId, dob]);
    if (!c.rowCount) throw new NotFound("no admit card for these details");
  }
  app.get("/public/admit-card/:candidateId", async (req, res, next) => {
    await candidateWithDob(req.params.candidateId, req.query.dob);
    req.url = `/candidates/${req.params.candidateId}/admit-card`;
    next("route");
  });
  app.get("/public/admit-card/:candidateId/pdf", async (req, res, next) => {
    await candidateWithDob(req.params.candidateId, req.query.dob);
    req.url = `/candidates/${req.params.candidateId}/admit-card.pdf`;
    next("route");
  });

  /** "Where is my admit card?" Status, queue position while it waits, and the version history. */
  app.get("/candidates/:candidateId/admit-card", async (req, res) => {
    const { rows } = await pool.query(
      `select id, version, status, priority, centre_id, shift, seat_no, photo_version, issued_at, generated_at,
              superseded_at, superseded_reason, seq, cycle_id
         from admit_cards where candidate_id = $1 order by version`,
      [req.params.candidateId],
    );
    const current = rows.find((r) => r.status !== "superseded");
    if (!current) throw new NotFound("no admit card has been issued for this candidate yet");
    let queue: { position: number; waiting: number } | null = null;
    if (current.status === "queued") {
      const q = await pool.query<{ ahead: number; waiting: number }>(
        `select count(*) filter (where seq < $3)::int as ahead, count(*)::int as waiting
           from admit_cards where cycle_id = $1 and priority = $2 and status = 'queued'`,
        [current.cycle_id, current.priority, current.seq],
      );
      queue = { position: q.rows[0]!.ahead + 1, waiting: q.rows[0]!.waiting };
    }
    res.json({
      cardId: current.id,
      version: current.version,
      status: current.status,
      queue,
      seat: { centreId: current.centre_id, shift: current.shift, seatNo: current.seat_no },
      centre: (
        await pool.query(`select name, address, district_code as "districtCode" from centres where id = $1`, [current.centre_id])
      ).rows[0] ?? null,
      generatedAt: current.generated_at,
      download: current.status === "generated" ? `/candidates/${req.params.candidateId}/admit-card.pdf` : null,
      // The link printed in the card's QR code (not secret: it is on the paper card).
      verifyUrl: cardVerifyUrl(current.id, current.version),
      history: rows
        .filter((r) => r.status === "superseded")
        .map((r) => ({
          version: r.version,
          supersededAt: r.superseded_at,
          reason: r.superseded_reason,
          verifyUrl: cardVerifyUrl(r.id, r.version),
        })),
    });
  });

  app.get("/candidates/:candidateId/admit-card.pdf", async (req, res) => {
    const { rows } = await pool.query(
      `select object_key, version, status from admit_cards where candidate_id = $1 and status in ('queued', 'generated')`,
      [req.params.candidateId],
    );
    const card = rows[0];
    if (!card) throw new NotFound("no current admit card");
    if (card.status !== "generated") {
      res.status(409).json({ error: "the admit card is still being generated", status: card.status });
      return;
    }
    const pdf = await cardsStorage.get(card.object_key);
    res.setHeader("content-type", "application/pdf");
    res.setHeader("content-disposition", `inline; filename="admit-card-v${card.version}.pdf"`);
    res.send(pdf);
  });

  /**
   * Public QR check (invariant 8 and 10): the signature proves we issued it; the live status says whether this
   * version is still the valid one. Only masked details are shown, because anyone can scan a card.
   */
  app.get("/verify/:token", async (req, res) => {
    const claim = verifyCardToken(req.params.token);
    if (!claim) {
      res.status(400).json({ valid: false, reason: "this QR code was not issued by the board (signature check failed)" });
      return;
    }
    const { rows } = await pool.query(
      `select k.version, k.status, k.superseded_at, k.superseded_reason, k.shift, c.name as centre_name,
              c.district_code, p.full_name, p.application_no
         from admit_cards k
         join centres c on c.id = k.centre_id
         left join candidates p on p.id = k.candidate_id
        where k.id = $1 and k.version = $2`,
      [claim.cardId, claim.version],
    );
    const card = rows[0];
    if (!card) {
      res.status(404).json({ valid: false, reason: "no such card" });
      return;
    }
    const valid = card.status === "generated";
    res.json({
      valid,
      status: card.status,
      reason: valid
        ? "this is the current admit card"
        : card.status === "superseded"
          ? `replaced on ${new Date(card.superseded_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })} IST: ${card.superseded_reason}`
          : "not yet issued",
      version: card.version,
      candidate: { initials: initials(card.full_name), applicationNoEnding: String(card.application_no ?? "").slice(-4) },
      centre: `${card.centre_name} (${card.district_code})`,
      shift: card.shift,
    });
  });

  /** Every card, in issue order, a page at a time: what the public read model rebuilds itself from. */
  app.get("/internal/cards", async (req, res) => {
    const after = z.coerce.number().int().min(0).default(0).parse(req.query.afterSeq ?? 0);
    const limit = Math.min(z.coerce.number().int().min(1).default(5000).parse(req.query.limit ?? 5000), 10_000);
    res.json(await cardSnapshots(pool, `k.seq > $1 order by k.seq limit $2`, [after, limit]));
  });

  app.get("/admit-cards/public-key", (_req, res) => {
    res.type("text/plain").send(cardPublicKeyPem);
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
    else if (err instanceof NotFound) res.status(404).json({ error: err.message });
    else {
      log.error({ err }, "request failed");
      res.status(500).json({ error: "internal error" });
    }
  });

  return app;
}
