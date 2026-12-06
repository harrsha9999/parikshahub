import { randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { systemClock } from "@ph/clock";
import { inTransaction, log, newCause, publishEvent, withTrace, type Cause, requestError, withStatementTimeout } from "@ph/messaging";
import { announcementSchema, examScheduleSchema, siteSettingsSchema, type SiteSettings } from "@ph/contracts";
import { applicationSchema, decideWaivers, registerApplicant, waiverDecisionSchema } from "./applicants.js";
import { config } from "./config.js";
import { clockFor, Conflict, NotFound } from "./cycles.js";
import { isValidGatewaySignature } from "./gateway-client.js";
import { checkInvariants } from "./invariants.js";
import { applyGatewayVerdict, startPayment } from "./payments.js";
import { updatePhoto } from "./photos.js";
import { applicationPdf, receiptPdf } from "./receipts.js";
import type { Storage } from "@ph/storage";

type Traced = Request & { cause: Cause; rawBody?: Buffer };

/** The trace this request runs under (set by the middleware below), for any route's request type. */
const causeOf = (req: Request<any>): Cause => (req as unknown as Traced).cause;

/** Request bodies (exported for the OpenAPI generator, scripts/openapi-schemas.mjs). */
export const cycleSchema = z.object({
  // Used in web addresses: lowercase letters, digits and hyphens. "My Exam 2027" becomes "my-exam-2027".
  id: z.string().trim().toLowerCase().transform((s) => s.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, ""))
    .pipe(z.string().regex(/^[a-z0-9-]{3,40}$/, "3 to 40 lowercase letters, digits or hyphens")).optional(),
  name: z.string().min(1).max(120),
  feePaise: z.int().positive().default(50_000),
});

export const callbackSchema = z.object({
  event: z.string(),
  orderId: z.string(),
  paymentId: z.string().nullable(),
  status: z.enum(["captured", "failed"]),
});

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

  // ---- site settings and announcements (admin) ----
  async function currentSettings(): Promise<SiteSettings> {
    const { rows } = await pool.query<{ value: SiteSettings }>(`select value from site_settings where key = 'site'`);
    return rows[0]?.value ?? { platformName: config.platformName, boardName: config.boardName, tagline: "Recruitment examinations", helpdesk: "" };
  }
  app.get("/settings", async (_req, res) => {
    res.json(await currentSettings());
  });
  app.put("/settings", async (req, res) => {
    const settings = siteSettingsSchema.parse(req.body);
    await inTransaction(pool, async (tx) => {
      const now = systemClock.now();
      await tx.query(
        `insert into site_settings (key, value, updated_at) values ('site', $1, $2)
         on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
        [JSON.stringify(settings), now],
      );
      // Allocation prints the board name on admit cards.
      await publishEvent(tx, { type: "site.settings_changed", cycleId: "site", aggregateId: "site", data: { ...settings, changedAt: now.getTime() } }, causeOf(req), systemClock);
    });
    res.json(settings);
  });

  app.get("/cycles/:cycleId/announcements", async (req, res) => {
    const { rows } = await pool.query(
      `select id, title, body, link_label as "linkLabel", link_href as "linkHref", published_at as "publishedAt", removed_at as "removedAt"
         from announcements where cycle_id = $1 order by published_at desc`,
      [req.params.cycleId],
    );
    res.json(rows);
  });
  app.post("/cycles/:cycleId/announcements", async (req, res) => {
    const a = announcementSchema.parse(req.body);
    const exists = await pool.query(`select 1 from cycles where id = $1`, [req.params.cycleId]);
    if (!exists.rowCount) throw new NotFound("no such cycle");
    const id = randomUUID();
    await pool.query(
      `insert into announcements (id, cycle_id, title, body, link_label, link_href, published_at) values ($1, $2, $3, $4, $5, $6, $7)`,
      [id, req.params.cycleId, a.title, a.body, a.linkLabel ?? null, a.linkHref ?? null, systemClock.now()],
    );
    res.status(201).json({ id });
  });
  app.delete("/announcements/:id", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const { rowCount } = await pool.query(`update announcements set removed_at = $2 where id = $1 and removed_at is null`, [id, systemClock.now()]);
    if (!rowCount) throw new NotFound("no such announcement, or already removed");
    res.json({ removed: id });
  });

  /** Public: the site's settings, and every exam with a published schedule and its current announcements. */
  app.get("/public/exams", async (_req, res) => {
    const settings = await currentSettings();
    const { rows } = await pool.query(
      `select c.id, c.name, c.fee_paise as "feePaise", c.created_at as "openedAt", c.schedule,
              c.applications_closed_at as "applicationsClosedAt",
              coalesce((select json_agg(json_build_object('id', a.id, 'title', a.title, 'body', a.body, 'linkLabel', a.link_label,
                                                          'linkHref', a.link_href, 'publishedAt', a.published_at) order by a.published_at desc)
                          from announcements a where a.cycle_id = c.id and a.removed_at is null), '[]') as announcements
         from cycles c where c.schedule is not null order by c.created_at desc`,
    );
    res.json({ platform: settings.platformName, board: settings.boardName, tagline: settings.tagline, helpdesk: settings.helpdesk, exams: rows });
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

  // ---- the candidate's own pages: apply, photo, pay, objections (no login; id + date of birth prove who asks) ----

  /** Apply for an exam whose schedule is published. Anyone may apply; the answer is the applicant id to keep. */
  app.post("/public/exams/:cycleId/apply", async (req, res) => {
    const cycleId = req.params.cycleId as string;
    const open = await pool.query<{ applications_closed_at: Date | null }>(
      `select applications_closed_at from cycles where id = $1 and schedule is not null`,
      [cycleId],
    );
    if (!open.rows[0]) throw new NotFound("no open examination with that id");
    const closed = open.rows[0].applications_closed_at;
    if (closed) throw new Conflict(`applications for this exam closed on ${closed.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })} IST`);
    const input = applicationSchema.parse(req.body);
    res.status(201).json(await registerApplicant(pool, cycleId, input, causeOf(req)));
  });

  /** The applicant, only to someone who gives the matching date of birth (a wrong one looks like no applicant). */
  async function ownApplicant(id: string, dob: unknown) {
    if (!z.uuid().safeParse(id).success || typeof dob !== "string" || !z.iso.date().safeParse(dob).success) throw new NotFound("no applicant with these details");
    const { rows } = await pool.query<{ id: string; cycle_id: string }>(
      `select id, cycle_id from applicants where id = $1 and date_of_birth = $2`,
      [id, dob],
    );
    if (!rows[0]) throw new NotFound("no applicant with these details");
    return rows[0];
  }

  app.get("/public/applicants/:id", async (req, res) => {
    const a = await ownApplicant(req.params.id, req.query.dob);
    const { rows } = await pool.query(
      `select a.id as "applicantId", a.cycle_id as "cycleId", c.name as "examName", a.application_no as "applicationNo",
              a.full_name as "fullName", a.fee_status as "feeStatus", a.waiver_status as "waiverStatus", a.waiver_note as "waiverNote", c.fee_paise as "feePaise", a.photo_version as "photoVersion",
              a.applied_at as "appliedAt"
         from applicants a join cycles c on c.id = a.cycle_id where a.id = $1`,
      [a.id],
    );
    const orders = await pool.query(
      `select id as "orderId", purpose, reference_id as "referenceId", status, amount_paise as "amountPaise",
              gateway_order_id as "gatewayOrderId", created_at as "createdAt"
         from payment_orders where applicant_id = $1 order by created_at`,
      [a.id],
    );
    const objections = await pool.query(
      `select batch_id as "batchId", items, amount_paise as "amountPaise", status, created_at as "createdAt"
         from objection_requests where applicant_id = $1 order by created_at`,
      [a.id],
    );
    res.json({ ...rows[0], orders: orders.rows, objections: objections.rows });
  });

  /** The application as a PDF the candidate can keep. */
  app.get("/public/applicants/:id/application.pdf", async (req, res) => {
    const a = await ownApplicant(req.params.id, req.query.dob);
    const site = await currentSettings();
    const bytes = await applicationPdf(pool, a.id, site);
    res.type("application/pdf").setHeader("content-disposition", `attachment; filename="application-${a.id.slice(0, 8)}.pdf"`);
    res.setHeader("cache-control", "no-store");
    res.send(bytes);
  });

  /** The payment receipt (exam fee, any objection fees, or the waiver) as a PDF; 404 until something is paid or waived. */
  app.get("/public/applicants/:id/receipt.pdf", async (req, res) => {
    const a = await ownApplicant(req.params.id, req.query.dob);
    const site = await currentSettings();
    const bytes = await receiptPdf(pool, a.id, site);
    if (!bytes) throw new NotFound("nothing has been paid or waived yet");
    res.type("application/pdf").setHeader("content-disposition", `attachment; filename="receipt-${a.id.slice(0, 8)}.pdf"`);
    res.setHeader("cache-control", "no-store");
    res.send(bytes);
  });

  app.post("/public/applicants/:id/photo", express.raw({ type: ["image/jpeg", "image/png"], limit: "400kb" }), async (req, res) => {
    const a = await ownApplicant(req.params.id as string, req.query.dob);
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res.status(201).json(await updatePhoto(pool, photos, a.id, body, causeOf(req)));
  });

  /** Start (or resume) paying the exam fee or an objection batch. Pressing Pay twice returns the same order. */
  app.post("/public/applicants/:id/payments", async (req, res) => {
    const a = await ownApplicant(req.params.id as string, req.query.dob);
    const body = z
      .object({ purpose: z.enum(["exam_fee", "objection"]).default("exam_fee"), referenceId: z.string().max(64).default("") })
      .parse(req.body ?? {});
    const result = await startPayment(pool, a.id, body.purpose, body.referenceId);
    res.status(result.result === "order" ? 200 : 409).json(result);
  });

  /** File objections against the provisional key, as this candidate; evaluation keeps them, registration takes the fee. */
  app.post("/public/applicants/:id/objections", async (req, res) => {
    const a = await ownApplicant(req.params.id as string, req.query.dob);
    const items = z.object({ items: z.array(z.unknown()).min(1).max(150) }).parse(req.body).items;
    const answer = await fetch(`${config.evaluationUrl}/cycles/${encodeURIComponent(a.cycle_id)}/objections`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-trace-id": causeOf(req).traceId },
      body: JSON.stringify({ candidateId: a.id, items }),
      signal: AbortSignal.timeout(15_000),
    });
    res.status(answer.status).json(await answer.json().catch(() => ({ error: "evaluation gave no answer" })));
  });

  /** One of this candidate's objection batches, with each question's decision. */
  app.get("/public/applicants/:id/objections/:batchId", async (req, res) => {
    const a = await ownApplicant(req.params.id as string, req.query.dob);
    const own = await pool.query(`select 1 from objection_requests where batch_id::text = $1 and applicant_id = $2`, [req.params.batchId, a.id]);
    if (!own.rowCount) throw new NotFound("no such objection batch");
    const answer = await fetch(`${config.evaluationUrl}/objection-batches/${encodeURIComponent(req.params.batchId)}`, { signal: AbortSignal.timeout(15_000) });
    const b = (await answer.json()) as { status: string; amount_paise: number; items: Array<{ shift: number; question_no: number; claimed_answer: string; status: string }> };
    res.status(answer.status).json({
      batchId: req.params.batchId,
      status: b.status,
      amountPaise: b.amount_paise,
      items: (b.items ?? []).map((i) => ({ shift: i.shift, questionNo: i.question_no, claimedAnswer: i.claimed_answer, status: i.status })),
    });
  });

  /** Close applications (before seats are allocated). Safe to repeat: the first closing time stays. */
  app.post("/cycles/:cycleId/close-applications", async (req, res) => {
    const { rows } = await pool.query<{ applications_closed_at: Date }>(
      `update cycles set applications_closed_at = coalesce(applications_closed_at, $2) where id = $1 returning applications_closed_at`,
      [req.params.cycleId, (await clockFor(pool, req.params.cycleId as string)).now()],
    );
    if (!rows[0]) throw new NotFound("no such cycle");
    res.json({ cycleId: req.params.cycleId, applicationsClosedAt: rows[0].applications_closed_at });
  });

  /** Staff: everyone who applied for an exam, newest first, with fee and waiver state (and totals). */
  app.get("/cycles/:cycleId/applicants", async (req, res) => {
    const totals = await pool.query(
      `select count(*)::int as total,
              count(*) filter (where fee_status = 'paid')::int as paid,
              count(*) filter (where fee_status = 'waived')::int as waived,
              count(*) filter (where fee_status = 'pending')::int as pending,
              count(*) filter (where waiver_status = 'claimed' and fee_status = 'pending')::int as "waiverClaims"
         from applicants where cycle_id = $1`,
      [req.params.cycleId],
    );
    const { rows } = await pool.query(
      `select id as "applicantId", application_no as "applicationNo", full_name as "fullName", date_of_birth::text as "dateOfBirth",
              phone, district_prefs as "districtPrefs", fee_status as "feeStatus", waiver_status as "waiverStatus",
              photo_version as "photoVersion", applied_at as "appliedAt"
         from applicants where cycle_id = $1 order by applied_at desc limit 200`,
      [req.params.cycleId],
    );
    res.json({ ...totals.rows[0], applicants: rows });
  });

  // ---- fee waivers: claimed at application, verified by staff ----
  app.get("/cycles/:cycleId/waiver-claims", async (req, res) => {
    const { rows } = await pool.query(
      `select id as "applicantId", application_no as "applicationNo", full_name as "fullName", date_of_birth::text as "dateOfBirth",
              applied_at as "appliedAt"
         from applicants where cycle_id = $1 and waiver_status = 'claimed' and fee_status = 'pending'
        order by applied_at limit 500`,
      [req.params.cycleId],
    );
    const open = await pool.query<{ n: number }>(
      `select count(*)::int as n from applicants where cycle_id = $1 and waiver_status = 'claimed' and fee_status = 'pending'`,
      [req.params.cycleId],
    );
    res.json({ open: open.rows[0]!.n, claims: rows });
  });

  app.post("/cycles/:cycleId/waiver-claims/decide", async (req, res) => {
    const input = waiverDecisionSchema.parse(req.body);
    res.json(await decideWaivers(pool, req.params.cycleId as string, input, causeOf(req)));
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
    res.json(await withStatementTimeout(pool, 25_000, (db) => checkInvariants(db, req.query.cycle as string | undefined)));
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
