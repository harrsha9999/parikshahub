import { randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { systemClock } from "@ph/clock";
import { cycleClock, cycleNowSql, inTransaction, log, newCause, withTrace, type Cause, requestError } from "@ph/messaging";
import { config } from "./config.js";
import { queueNews, recordReceipt } from "./candidates.js";
import { webhookPublicKeyPem } from "./departments.js";

type Traced = Request & { cause: Cause };
const causeOf = (req: Request<any>): Cause => (req as unknown as Traced).cause;

export function createApp(pool: Pool) {
  const app = express();
  app.use(express.json({ limit: "20mb" }));
  app.use((req: Request, res: Response, next: NextFunction) => {
    const traceId = (req.header("x-trace-id") ?? randomUUID()).slice(0, 64);
    (req as Traced).cause = newCause(traceId);
    res.setHeader("x-trace-id", traceId);
    withTrace({ traceId }, () => next());
  });

  app.get("/health", async (_req, res) => {
    await pool.query("select 1");
    res.json({ ok: true, service: "notification" });
  });

  // ---- vendor delivery receipts ----
  const receipt = z.object({ messageId: z.string(), ref: z.string(), status: z.string() });
  for (const channel of ["sms", "whatsapp"] as const) {
    app.post(`/receipts/${channel}`, async (req, res) => {
      const r = receipt.parse(req.body);
      if (r.status === "delivered") await recordReceipt(pool, channel, r.ref, r.messageId);
      res.json({ ok: true });
    });
  }

  /** Send news to candidates directly (operator; also used by scenario 13). */
  app.post("/cycles/:cycleId/campaigns", async (req, res) => {
    const body = z
      .object({ key: z.string().min(3), text: z.string().min(3).max(300), candidateIds: z.array(z.uuid()).optional(), windowSeconds: z.int().positive().optional() })
      .parse(req.body);
    const cycleId = req.params.cycleId as string;
    const result = await inTransaction(pool, async (tx) => {
      const ids = body.candidateIds ?? (await tx.query<{ candidate_id: string }>(`select candidate_id from contacts where cycle_id = $1`, [cycleId])).rows.map((r) => r.candidate_id);
      return queueNews(tx, cycleId, body.key, body.text, ids, causeOf(req), systemClock, body.windowSeconds);
    });
    res.status(202).json(result);
  });

  app.get("/cycles/:cycleId/notifications/summary", async (req, res) => {
    const key = req.query.key as string | undefined;
    const params: unknown[] = [req.params.cycleId];
    const keyFilter = key ? `and n.key = $2` : "";
    if (key) params.push(key);
    const { rows } = await pool.query(
      `select count(*)::int as notifications,
              count(*) filter (where n.status = 'delivered')::int as delivered,
              count(*) filter (where n.status = 'queued')::int as in_progress,
              count(*) filter (where n.status = 'unreached')::int as unreached,
              count(*) filter (where n.primary_channel = 'sms')::int as planned_sms,
              count(*) filter (where n.primary_channel = 'whatsapp')::int as planned_whatsapp,
              count(*) filter (where n.primary_channel = 'sms' and exists (select 1 from deliveries d where d.notification_id = n.id and d.channel = 'whatsapp'))::int as sms_fell_back_to_whatsapp,
              count(*) filter (where n.primary_channel = 'whatsapp' and exists (select 1 from deliveries d where d.notification_id = n.id and d.channel = 'sms'))::int as whatsapp_fell_back_to_sms
         from notifications n where n.cycle_id = $1 ${keyFilter}`,
      params,
    );
    res.json(rows[0]);
  });

  // ---- departments ----
  app.get("/departments/public-key", (_req, res) => {
    res.type("text/plain").send(webhookPublicKeyPem);
  });

  /** Catch-up feed: every message for a department after a sequence number, whatever happened to the webhook. */
  app.get("/departments/:code/feed", async (req, res) => {
    const q = z.object({ cycleId: z.string(), after: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    const { rows } = await pool.query(
      `select seq, revision, type, payload, status, created_at from department_messages
        where cycle_id = $1 and department_code = $2 and seq > $3 order by seq limit 100`,
      [q.cycleId, req.params.code, q.after],
    );
    res.json({ department: req.params.code, cycleId: q.cycleId, messages: rows });
  });

  app.get("/cycles/:cycleId/departments/deliveries", async (req, res) => {
    const { rows } = await pool.query(
      `select department_code, seq, revision, status, attempts, last_error, delivered_at from department_messages
        where cycle_id = $1 order by department_code, seq`,
      [req.params.cycleId],
    );
    res.json(rows);
  });

  /** Invariant 9 on live data. */
  app.get("/internal/invariants", async (req, res) => {
    const cycle = req.query.cycle as string | undefined;
    const params = cycle ? [cycle] : [];
    const f = cycle ? `and n.cycle_id = $1` : "";
    const unreached = await pool.query(`select n.id, n.candidate_id, n.key from notifications n where n.status = 'unreached' ${f} limit 50`, params);
    const twice = await pool.query(
      `select d.notification_id, d.channel, count(*) from deliveries d join notifications n on n.id = d.notification_id
        where true ${f} group by d.notification_id, d.channel having count(*) > 1 limit 50`,
      params,
    );
    const inProgress = await pool.query<{ n: number }>(`select count(*)::int as n from notifications n where n.status = 'queued' ${f}`, params);
    // Owed but not sent: waiting for a phone number is reported; a number that has been here for 5 minutes with the
    // news still unsent is a violation (the sweeper should have released it).
    const waiting = await pool.query<{ n: number }>(`select count(*)::int as n from pending_news n where true ${f}`, params);
    const stuck = await pool.query(
      `select n.candidate_id, n.key from pending_news n join contacts c on c.candidate_id = n.candidate_id
        where n.created_at < ${cycleNowSql("n.cycle_id")} - interval '5 minutes' ${f} limit 50`,
      params,
    );
    // A registered applicant who is owed news and still has no phone number after 10 minutes of exam time cannot
    // be told: a violation, not something to wait on. (Ids that never registered exist only in generated test data;
    // they are counted and labelled, never hidden.)
    const unreachable = await pool.query(
      `select n.candidate_id, n.key, 'registered applicant with no phone number' as problem
         from pending_news n join applicants a on a.candidate_id = n.candidate_id
         left join contacts c on c.candidate_id = n.candidate_id
        where c.candidate_id is null and n.created_at < ${cycleNowSql("n.cycle_id")} - interval '10 minutes' ${f} limit 50`,
      params,
    );
    const generated = await pool.query<{ n: number }>(
      `select count(*)::int as n from pending_news n where not exists (select 1 from applicants a where a.candidate_id = n.candidate_id) ${f}`,
      params,
    );
    // Nobody skipped: every published result revision owes news to its candidates (all of them for the first,
    // those whose result changed for a correction). Each must be notified, or waiting for a number, after 10 minutes.
    const published = await fetch(`${config.resultsUrl}/internal/published-revisions`, { signal: AbortSignal.timeout(20_000) })
      .then((r) => (r.ok ? (r.json() as Promise<Array<{ cycleId: string; revision: number; publishedAt: string; owedNews: number }>>) : null))
      .catch(() => null);
    const missing: Array<{ cycleId: string; revision: number; owed: number; queued: number; problem: string }> = [];
    let checkedRevisions = 0;
    if (published) {
      const due = [];
      for (const r of published.filter((x) => !cycle || x.cycleId === cycle)) {
        const now = (await cycleClock(pool, r.cycleId)).now().getTime();
        if (new Date(r.publishedAt).getTime() < now - 10 * 60_000) due.push(r);
      }
      const keys = due.map((r) => `result:${r.cycleId}:r${r.revision}`);
      const queued = new Map<string, number>();
      if (keys.length) {
        const counts = await pool.query<{ key: string; n: number }>(
          `select key, sum(n)::int as n from (
             select key, count(*) as n from notifications where key = any($1::text[]) group by key
             union all
             select key, count(*) as n from pending_news where key = any($1::text[]) group by key) t group by key`,
          [keys],
        );
        for (const c of counts.rows) queued.set(c.key, c.n);
      }
      for (const r of due) {
        checkedRevisions++;
        const q = queued.get(`result:${r.cycleId}:r${r.revision}`) ?? 0;
        if (q < r.owedNews) missing.push({ cycleId: r.cycleId, revision: r.revision, owed: r.owedNews, queued: q, problem: "candidates never queued for this revision's news" });
      }
    }
    const v = [...unreached.rows, ...twice.rows, ...stuck.rows, ...unreachable.rows, ...missing];
    const ok = v.length === 0 && published !== null;
    res.json([
      {
        invariant: 9,
        name: "Every candidate is notified through at least one channel, never twice on the same channel",
        ok,
        detail: !published
          ? "results did not answer: cannot check that every candidate in a published result was told"
          : ok
            ? `ok; ${checkedRevisions} published revision(s) fully queued; ${inProgress.rows[0]!.n} notification(s) still in progress; ${waiting.rows[0]!.n} waiting for a phone number (${generated.rows[0]!.n} of them generated test ids that never registered)`
            : `${unreached.rowCount} unreached, ${twice.rowCount} sent twice on one channel, ${stuck.rowCount} owed and not sent, ${unreachable.rowCount} registered applicant(s) with no phone, ${missing.length} revision(s) with candidates never queued`,
        violations: v,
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
    else {
      log.error({ err }, "request failed");
      res.status(500).json({ error: "internal error" });
    }
  });
  return app;
}
