import { randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { systemClock } from "@ph/clock";
import { inTransaction, log, newCause, publishEvent, withTrace, type Cause, requestError } from "@ph/messaging";
import { examScheduleSchema } from "@ph/contracts";
import { applicationSchema, registerApplicant } from "./applicants.js";
import { config } from "./config.js";
import { Conflict, NotFound } from "./cycles.js";
import { isValidGatewaySignature } from "./gateway-client.js";
import { checkInvariants } from "./invariants.js";
import { applyGatewayVerdict, startPayment } from "./payments.js";
import { updatePhoto } from "./photos.js";
import type { Storage } from "@ph/storage";

type Traced = Request & { cause: Cause; rawBody?: Buffer };

/** The trace this request runs under (set by the middleware below), for any route's request type. */
const causeOf = (req: Request<any>): Cause => (req as unknown as Traced).cause;

export function createApp(pool: Pool, photos: Storage) {
  const app = express();

  // Keep the exact request bytes: the gateway's signature is computed over them, not over re-serialised JSON.
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as Traced).rawBody = buf;
      },
    }),
  );

  // Every request runs under a trace id: the caller's (x-trace-id) or a new one. Logs and events inherit it.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const traceId = (req.header("x-trace-id") ?? randomUUID()).slice(0, 64);
    (req as Traced).cause = newCause(traceId);
    res.setHeader("x-trace-id", traceId);
    withTrace({ traceId }, () => next());
  });

  app.get("/health", async (_req, res) => {
    await pool.query("select 1");
    res.json({ ok: true, service: "registration" });
  });

  // ---- exam cycles ----
  const cycleSchema = z.object({
    id: z.string().regex(/^[a-z0-9-]{3,40}$/).optional(),
    name: z.string().min(1).max(120),
    feePaise: z.int().positive().default(50_000),
  });

  app.post("/cycles", async (req, res) => {
    const body = cycleSchema.parse(req.body);
    const id = body.id ?? `cycle-${randomUUID().slice(0, 8)}`;
    const { rowCount } = await pool.query(
      `insert into cycles (id, name, fee_paise) values ($1, $2, $3) on conflict (id) do nothing`,
      [id, body.name, body.feePaise],
    );
    res.status(rowCount ? 201 : 200).json({ id, name: body.name, feePaise: body.feePaise, created: Boolean(rowCount) });
  });

  /**
   * Publish (or change) an exam's schedule: staff enter it, it is never hard-coded. Announced as cycle.scheduled so
   * allocation prints it on admit cards. The exam appears on the public site from then on.
   */
  app.put("/cycles/:cycleId/schedule", async (req, res) => {
    const schedule = examScheduleSchema.parse(req.body);
    const cycleId = req.params.cycleId as string;
    const result = await inTransaction(pool, async (tx) => {
      const now = systemClock.now();
      const { rowCount } = await tx.query(`update cycles set schedule = $2, scheduled_at = $3 where id = $1`, [cycleId, JSON.stringify(schedule), now]);
      if (!rowCount) throw new NotFound("no such cycle");
      await publishEvent(
        tx,
        { type: "cycle.scheduled", cycleId, aggregateId: cycleId, data: { cycleId, scheduledAt: now.getTime(), ...schedule } },
        causeOf(req),
        systemClock,
      );
      return { cycleId, scheduledAt: now };
    });
    res.json(result);
  });

  /** Public: the board and its exams that have a published schedule (no personal data). */
  app.get("/public/exams", async (_req, res) => {
    const { rows } = await pool.query(
      `select id, name, fee_paise as "feePaise", created_at as "openedAt", schedule
         from cycles where schedule is not null order by created_at desc`,
    );
    res.json({ platform: config.platformName, board: config.boardName, exams: rows });
  });

  app.get("/cycles/:cycleId", async (req, res) => {
    const { rows } = await pool.query(`select * from cycles where id = $1`, [req.params.cycleId]);
    if (!rows[0]) throw new NotFound("no such cycle");
    res.json(rows[0]);
  });

  /** Move a cycle's clock. Test and operator use only (protected by the operator token once auth lands). */
  app.post("/cycles/:cycleId/clock", async (req, res) => {
    const body = z.object({ offsetMs: z.int().optional(), advanceMs: z.int().optional() }).parse(req.body);
    const cycleId = req.params.cycleId as string;
    const offset = await inTransaction(pool, async (tx) => {
      const { rows } = await tx.query<{ clock_offset_ms: string }>(
        `update cycles set clock_offset_ms = coalesce($2, clock_offset_ms + coalesce($3, 0))
          where id = $1 returning clock_offset_ms`,
        [cycleId, body.offsetMs ?? null, body.advanceMs ?? null],
      );
      if (!rows[0]) throw new NotFound("no such cycle");
      const offsetMs = Number(rows[0].clock_offset_ms);
      // Every service that keeps time for this cycle (results, public-read) follows the newest setting.
      await publishEvent(
        tx,
        { type: "cycle.clock_set", cycleId, aggregateId: cycleId, data: { cycleId, offsetMs, setAt: Date.now() } },
        causeOf(req),
        systemClock,
      );
      return offsetMs;
    });
    res.json({ cycleId, clockOffsetMs: offset });
  });

  // ---- applicants ----
  app.post("/cycles/:cycleId/applicants", async (req, res) => {
    const input = applicationSchema.parse(req.body);
    const result = await registerApplicant(pool, req.params.cycleId as string, input, causeOf(req));
    res.status(201).json(result);
  });

  app.get("/applicants/:id", async (req, res) => {
    const { rows } = await pool.query(
      `select id, cycle_id, application_no, full_name, fee_status, applied_at from applicants where id = $1`,
      [req.params.id],
    );
    if (!rows[0]) throw new NotFound("no such applicant");
    const orders = await pool.query(
      `select id, status, amount_paise, gateway_order_id, created_at from payment_orders
        where applicant_id = $1 order by created_at`,
      [req.params.id],
    );
    res.json({ ...rows[0], orders: orders.rows });
  });

  /** Upload or replace the photo (raw JPEG or PNG bytes in the body). Owner-only once auth lands. */
  app.post("/applicants/:id/photo", express.raw({ type: ["image/jpeg", "image/png"], limit: "400kb" }), async (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = await updatePhoto(pool, photos, req.params.id as string, body, causeOf(req));
    res.status(201).json(result);
  });

  // ---- payments ----
  app.post("/applicants/:id/payments", async (req, res) => {
    const body = z
      .object({ purpose: z.enum(["exam_fee", "objection"]).default("exam_fee"), referenceId: z.string().default("") })
      .parse(req.body ?? {});
    const result = await startPayment(pool, req.params.id as string, body.purpose, body.referenceId);
    res.status(result.result === "order" ? 200 : 409).json(result);
  });

  const callbackSchema = z.object({
    event: z.string(),
    orderId: z.string(),
    paymentId: z.string().nullable(),
    status: z.enum(["captured", "failed"]),
  });

  app.post("/payments/gateway-callback", async (req, res) => {
    const traced = req as Traced;
    if (!traced.rawBody || !isValidGatewaySignature(traced.rawBody, req.header("x-gateway-signature"))) {
      log.warn("gateway callback with a missing or wrong signature rejected");
      res.status(401).json({ error: "invalid signature" });
      return;
    }
    const body = callbackSchema.parse(req.body);
    const verdict = await applyGatewayVerdict(
      pool,
      { gatewayOrderId: body.orderId, status: body.status, paymentId: body.paymentId, source: "callback" },
      traced.cause,
    );
    log.info({ gatewayOrderId: body.orderId, verdict }, "gateway callback applied");
    // Always 200 for a valid callback, even a duplicate: the gateway must stop retrying it.
    res.json({ verdict });
  });

  // ---- operations ----
  app.get("/internal/invariants", async (req, res) => {
    res.json(await checkInvariants(pool, req.query.cycle as string | undefined));
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const bad = requestError(err);
    if (bad) {
      res.status(bad.status).json(bad.body);
      return;
    }
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: "invalid request", issues: err.issues });
    } else if (err instanceof NotFound) {
      res.status(404).json({ error: err.message });
    } else if (err instanceof Conflict) {
      res.status(409).json({ error: err.message });
    } else {
      log.error({ err }, "request failed");
      res.status(500).json({ error: "internal error" });
    }
  });

  return app;
}
