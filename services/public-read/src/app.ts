import { randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { log, withTrace, requestError } from "@ph/messaging";
import type { Storage } from "@ph/storage";
import { cardKey, checkToken, rebuildCards } from "./cards.js";
import { rebuildCycle } from "./projection.js";

/** The small part of a Redis client this service uses; null when Redis is unavailable (lookups still work). */
export interface Cache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

interface Visible {
  revision: number | null;
  /** The next minute at which a different revision becomes visible: cached knowledge must not outlive it. */
  nextChangeAt: number | null;
  offsetMs: number;
  expiresAt: number;
}

export function createApp(pool: Pool, cache: Cache | null, cardFiles: Storage | null = null) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, res: Response, next: NextFunction) => {
    const traceId = (req.header("x-trace-id") ?? randomUUID()).slice(0, 64);
    res.setHeader("x-trace-id", traceId);
    withTrace({ traceId }, () => next());
  });

  app.get("/health", async (_req, res) => {
    await pool.query("select 1");
    res.json({ ok: true, service: "public-read", cache: cache ? "redis" : "none" });
  });

  // Per cycle: which revision is visible now. Kept in memory for at most a second, and never past the next
  // publication minute, so at 10:00:00 nobody is served a "not published yet" remembered from 09:59:59.
  const visibleCache = new Map<string, Visible>();
  async function visibleRevision(cycleId: string): Promise<Visible & { now: number }> {
    // The clock offset is cached with the answer (for at most a second), so a lookup costs no database query here.
    const hit = visibleCache.get(cycleId);
    if (hit) {
      const now = Date.now() + hit.offsetMs;
      if (now < hit.expiresAt && (hit.nextChangeAt === null || now < hit.nextChangeAt)) return { ...hit, now };
    }
    const clock = await pool.query<{ offset_ms: string }>(`select offset_ms from cycle_clocks where cycle_id = $1`, [cycleId]);
    const offsetMs = Number(clock.rows[0]?.offset_ms ?? 0);
    const now = Date.now() + offsetMs;
    const { rows } = await pool.query<{ visible: number | null; next_at: Date | null }>(
      `select (select max(revision) from result_revisions where cycle_id = $1 and status = 'ready' and publish_at <= to_timestamp($2 / 1000.0)) as visible,
              (select min(publish_at) from result_revisions where cycle_id = $1 and publish_at > to_timestamp($2 / 1000.0)) as next_at`,
      [cycleId, now],
    );
    const v: Visible = {
      revision: rows[0]?.visible ?? null,
      nextChangeAt: rows[0]?.next_at ? new Date(rows[0].next_at).getTime() : null,
      expiresAt: now + 1000,
      offsetMs,
    };
    visibleCache.set(cycleId, v);
    return { ...v, now };
  }

  /** Public notices: every revision already visible (by this cycle's clock), with its reason. */
  app.get("/results/:cycleId/revisions", async (req, res) => {
    const v = await visibleRevision(req.params.cycleId as string);
    const { rows } = await pool.query(
      `select revision, publish_at as "publishAt", reason, rows, changed from result_revisions
        where cycle_id = $1 and status = 'ready' and revision <= $2 order by revision`,
      [req.params.cycleId, v.revision ?? 0],
    );
    res.json({ revisions: rows, nextPublicationAt: v.nextChangeAt ? new Date(v.nextChangeAt).toISOString() : null });
  });

  /**
   * Result lookup: application id plus date of birth (the date proves it is you). A wrong date of birth gets the
   * same answer as an unknown candidate, so nobody can find out who sat the exam (invariant 10).
   */
  app.get("/results/:cycleId/:candidateId", async (req, res) => {
    const cycleId = req.params.cycleId as string;
    const candidateId = req.params.candidateId as string;
    const dob = typeof req.query.dob === "string" ? req.query.dob : "";
    if (!/^[0-9a-f-]{36}$/i.test(candidateId)) {
      res.status(400).json({ error: "invalid candidate id" });
      return;
    }
    const v = await visibleRevision(cycleId);
    if (v.revision === null) {
      const secondsLeft = v.nextChangeAt ? Math.max(0, Math.floor((v.nextChangeAt - v.now) / 1000)) : 30;
      // Browsers and proxies may keep this answer only until the minute, never past it.
      res.setHeader("cache-control", `public, max-age=${Math.min(secondsLeft, 30)}`);
      res.status(404).json({ status: "not_published", publishAt: v.nextChangeAt ? new Date(v.nextChangeAt).toISOString() : null });
      return;
    }

    const key = `result2:${cycleId}:${v.revision}:${candidateId}`;
    let body = cache ? await cache.get(key).catch(() => null) : null;
    if (!body) {
      const row = await pool.query(
        `select rank, application_no, date_of_birth::text as dob, normalised_centi, raw_quarters, wrong, shift, department_code
           from result_rows where cycle_id = $1 and revision = $2 and candidate_id = $3`,
        [cycleId, v.revision, candidateId],
      );
      const r = row.rows[0];
      const history = await pool.query(
        `select c.revision, v.reason, v.publish_at, c.before, c.after
           from result_changes c join result_revisions v on v.cycle_id = c.cycle_id and v.revision = c.revision
          where c.cycle_id = $1 and c.candidate_id = $2 and c.revision <= $3 order by c.revision`,
        [cycleId, candidateId, v.revision],
      );
      // Removed by a correction: no row in the visible revision, but an earlier one had it. The candidate is still
      // told, with the revision and reason (invariant 7), after proving who they are against that earlier row.
      const earlier = r
        ? null
        : await pool.query<{ dob: string | null }>(
            `select date_of_birth::text as dob from result_rows
              where cycle_id = $1 and candidate_id = $2 and revision < $3 order by revision desc limit 1`,
            [cycleId, candidateId, v.revision],
          );
      const changes = history.rows.map((h) => ({ revision: h.revision, reason: h.reason, publishedAt: h.publish_at, before: h.before, after: h.after }));
      body = JSON.stringify({
        found: Boolean(r ?? earlier?.rows[0]),
        dob: r?.dob ?? earlier?.rows[0]?.dob ?? null,
        result: r
          ? {
              cycleId,
              revision: v.revision,
              applicationNo: r.application_no,
              rank: r.rank,
              normalisedMarks: r.normalised_centi / 100,
              rawMarks: r.raw_quarters / 4,
              wrongAnswers: r.wrong,
              shift: r.shift,
              selectedFor: r.department_code,
              changes,
            }
          : { cycleId, revision: v.revision, withdrawn: true, changes },
      });
      if (cache) await cache.set(key, body, 3600).catch(() => undefined);
    }
    const parsed = JSON.parse(body) as { found: boolean; dob: string | null; result: unknown };
    // The date of birth is the proof of identity: no match, no result. A row that has none (bulk scale-test data)
    // cannot be looked up by anybody.
    if (!parsed.found || parsed.dob === null || parsed.dob !== dob) {
      res.status(404).json({ status: "no_result", message: "no result for these details" });
      return;
    }
    // Never let a browser keep this past the minute a newer revision goes live.
    const untilNext = v.nextChangeAt === null ? 60 : Math.max(0, Math.floor((v.nextChangeAt - v.now) / 1000));
    res.setHeader("cache-control", `private, max-age=${Math.min(untilNext, 60)}`);
    res.json(parsed.result);
  });

  app.get("/results/:cycleId", async (req, res) => {
    const v = await visibleRevision(req.params.cycleId as string);
    const info = v.revision === null ? null : await pool.query(`select revision, publish_at, reason, rows from result_revisions where cycle_id = $1 and revision = $2`, [req.params.cycleId, v.revision]);
    res.json({ visibleRevision: v.revision, revision: info?.rows[0] ?? null, nextPublicationAt: v.nextChangeAt ? new Date(v.nextChangeAt).toISOString() : null });
  });

  // ---- admit cards, from this service's own copy (they keep working when allocation is down) ----
  const notFound = (res: Response) => res.status(404).json({ error: "no admit card for these details" });
  async function cardsOf(candidateId: string, dob: unknown) {
    if (!/^[0-9a-f-]{36}$/i.test(candidateId) || typeof dob !== "string") return null;
    const { rows } = await pool.query(
      `select * from cards where candidate_id = $1 order by version`,
      [candidateId],
    );
    // The date of birth proves who is asking; a wrong one gets the same answer as an unknown id (invariant 10).
    if (rows.length === 0 || rows.some((r) => !r.date_of_birth || r.date_of_birth !== dob)) return null;
    return rows;
  }

  /** "Where is my admit card?": status, queue position while it waits, centre, and earlier versions. */
  app.get("/admit-card/:candidateId", async (req, res) => {
    const rows = await cardsOf(req.params.candidateId as string, req.query.dob);
    const current = rows?.find((r) => r.status !== "superseded");
    if (!rows || !current) return notFound(res);
    let queue: { position: number; waiting: number } | null = null;
    if (current.status === "queued") {
      const q = await pool.query<{ ahead: number; waiting: number }>(
        `select count(*) filter (where seq < $3)::int as ahead, count(*)::int as waiting
           from cards where cycle_id = $1 and priority = $2 and status = 'queued'`,
        [current.cycle_id, current.priority, current.seq],
      );
      queue = { position: q.rows[0]!.ahead + 1, waiting: q.rows[0]!.waiting };
    }
    res.setHeader("cache-control", "private, no-cache");
    res.json({
      cardId: current.card_id,
      version: current.version,
      status: current.status,
      queue,
      seat: { centreId: current.centre_id, shift: current.shift, seatNo: current.seat_no },
      centre: { name: current.centre_name, address: current.centre_address, districtCode: current.district_code },
      generatedAt: current.generated_at,
      verifyUrl: current.verify_url,
      history: rows
        .filter((r) => r.status === "superseded")
        .map((r) => ({ version: r.version, supersededAt: r.superseded_at, reason: r.superseded_reason, verifyUrl: r.verify_url })),
    });
  });

  /** The PDF itself, straight from object storage. */
  app.get("/admit-card/:candidateId/pdf", async (req, res) => {
    const rows = await cardsOf(req.params.candidateId as string, req.query.dob);
    const current = rows?.find((r) => r.status !== "superseded");
    if (!rows || !current) return notFound(res);
    if (current.status !== "generated") {
      res.status(409).json({ error: "the admit card is still being prepared", status: current.status });
      return;
    }
    if (!cardFiles) {
      res.status(503).json({ error: "card files are not available right now" });
      return;
    }
    const pdf = await cardFiles.get(current.object_key);
    res.setHeader("content-type", "application/pdf");
    res.setHeader("content-disposition", `inline; filename="admit-card-v${current.version}.pdf"`);
    res.send(pdf);
  });

  /**
   * Public QR check (invariants 8 and 10): the signature proves the board issued it (checked with the public key);
   * this copy says whether that version is still the valid one. Only masked details are shown.
   */
  app.get("/verify/:token", async (req, res) => {
    const publicKey = await cardKey(pool);
    if (!publicKey) {
      res.status(503).json({ valid: false, reason: "the verification key is not available yet; try again shortly" });
      return;
    }
    const claim = checkToken(req.params.token as string, publicKey);
    if (!claim) {
      res.status(400).json({ valid: false, reason: "this QR code was not issued by the board (signature check failed)" });
      return;
    }
    const { rows } = await pool.query(`select * from cards where card_id = $1 and version = $2`, [claim.cardId, claim.version]);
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
      candidate: { initials: card.initials, applicationNoEnding: card.application_no_ending },
      centre: `${card.centre_name} (${card.district_code})`,
      shift: card.shift,
    });
  });

  /** Wipe and rebuild the admit card read model from allocation's history (operator). */
  app.post("/internal/rebuild-cards", async (_req, res) => {
    res.json(await rebuildCards(pool));
  });

  /** Wipe and rebuild a cycle's results from results' history (operator). */
  app.post("/internal/rebuild/:cycleId", async (req, res) => {
    visibleCache.delete(req.params.cycleId as string);
    res.json(await rebuildCycle(pool, req.params.cycleId as string));
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const bad = requestError(err);
    if (bad) {
      res.status(bad.status).json(bad.body);
      return;
    }
    if (err instanceof z.ZodError) res.status(400).json({ error: "invalid request", issues: err.issues });
    else {
      log.error({ err }, "request failed");
      res.status(500).json({ error: "internal error" });
    }
  });
  return app;
}
