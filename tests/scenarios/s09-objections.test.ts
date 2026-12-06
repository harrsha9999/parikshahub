import { random, randomUUID } from "../support/seed.js";
import amqp from "amqplib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, serviceDbUrl, URLS, waitFor, approveWaivers } from "../support/http.js";

/**
 * Scenario 9: "12,000 objections are filed and paid for. Upheld ones are refunded exactly once."
 * 3,000 candidates x 4 objections. Faults: every payment callback is sent twice; refund calls time out after the
 * money has gone back; decisions are submitted twice; a duplicate "upheld" event with a new message id is injected.
 */
const R = URLS.registration;
const E = process.env.EVALUATION_URL ?? "http://127.0.0.1:3003";
const SIM = URLS.simulators;
const AMQP_URL = process.env.AMQP_URL ?? "amqp://parikshahub:local-rabbit-pw@127.0.0.1:5672";
const CANDIDATES = Number(process.env.S9_CANDIDATES ?? 3000);
const PER_CANDIDATE = 4;
const UPHELD_PER_CANDIDATE = 2;
const cycleId = `s09-${randomUUID().slice(0, 8)}`;
let reg: pg.Pool;
let evalDb: pg.Pool;

/** Run fn over items, `width` at a time. */
async function inParallel<T, R>(items: T[], width: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += width) out.push(...(await Promise.all(items.slice(i, i + width).map(fn))));
  return out;
}

beforeAll(() => {
  reg = new pg.Pool({ connectionString: serviceDbUrl("registration"), max: 5 });
  evalDb = new pg.Pool({ connectionString: serviceDbUrl("evaluation"), max: 5 });
});
afterAll(async () => {
  await api("PUT", `${SIM}/gateway/_faults`, {});
  await reg?.end();
  await evalDb?.end();
});

describe(`scenario 9: ${(CANDIDATES * PER_CANDIDATE).toLocaleString("en-IN")} objections, paid for, upheld ones refunded exactly once`, () => {
  it("collects every payment once and refunds every upheld objection exactly once", async () => {
    // The cycle, its provisional key, and the candidates (fee waived so the exam fee is not part of this test).
    await api("POST", `${R}/cycles`, { id: cycleId, name: "Scenario 9" });
    const shifts: Record<string, { key: string }> = {};
    for (const s of [1, 2, 3]) shifts[String(s)] = { key: (await api("GET", `${SIM}/hub/answer-key?cycleId=${cycleId}&shift=${s}`)).body.key };
    await api("POST", `${E}/cycles/${cycleId}/key-sets`, { kind: "provisional", reason: "provisional key", shifts });

    const candidates = await inParallel(Array.from({ length: CANDIDATES }, (_, i) => i), 50, async (i) => {
      const r = await api("POST", `${R}/cycles/${cycleId}/applicants`, {
        fullName: `Objector ${i}`,
        dateOfBirth: "2000-01-01",
        phone: `9${String(100000000 + i).slice(-9)}`,
        districtPrefs: ["D01", "D02", "D03"],
        feeWaiver: true,
      });
      return r.body.applicantId as string;
    });
    await approveWaivers(cycleId);

    // 1. Each files 4 objections (shift 1, questions 1-4).
    const batches = await inParallel(candidates, 50, async (candidateId) => {
      const r = await api("POST", `${E}/cycles/${cycleId}/objections`, {
        candidateId,
        items: [1, 2, 3, 4].map((q) => ({ shift: 1, questionNo: q, claimedAnswer: "A" })),
      });
      expect(r.status).toBe(201);
      expect(r.body.amountPaise).toBe(40_000);
      return { candidateId, batchId: r.body.batchId as string };
    });
    await waitFor(
      () => reg.query(`select count(*)::int as n from objection_requests where cycle_id = $1`, [cycleId]).then((r) => r.rows[0].n),
      (n) => n === CANDIDATES,
      "registration knows every objection batch",
      120_000,
    );

    // 2. Each pays; the gateway sends every success callback twice.
    await api("PUT", `${SIM}/gateway/_faults`, { callbackPlan: ["now", "now"] });
    const orders = await inParallel(batches, 40, async (b) => {
      // Like a real candidate: if the gateway was slow and no gateway order came back yet, press Pay again.
      // (Registration returns the same order each time; the reconciler also attaches it in the background.)
      const o = await waitFor(
        () => api("POST", `${R}/applicants/${b.candidateId}/payments`, { purpose: "objection", referenceId: b.batchId }),
        (r) => r.body.result === "order" && Boolean(r.body.order.gatewayOrderId),
        "a gateway order to pay",
        60_000,
      );
      const paid = await api("POST", `${SIM}/gateway/orders/${o.body.order.gatewayOrderId}/pay`);
      expect(paid.status).toBe(200);
      return o.body.order.orderId as string;
    });
    await waitFor(
      () => evalDb.query(`select count(*)::int as n from objection_batches where cycle_id = $1 and status = 'paid'`, [cycleId]).then((r) => r.rows[0].n),
      (n) => n === CANDIDATES,
      "evaluation sees every batch paid",
      300_000,
    );
    await api("PUT", `${SIM}/gateway/_faults`, {});

    // 3. Experts decide: questions 1-2 upheld, 3-4 rejected. Refund calls time out for the first few seconds.
    await api("PUT", `${SIM}/gateway/_faults`, { refundResponseDelayMs: 4000 });
    setTimeout(() => void api("PUT", `${SIM}/gateway/_faults`, {}), 8000);
    const items = await evalDb.query<{ id: string; question_no: number }>(
      `select id, question_no from objection_items where cycle_id = $1`,
      [cycleId],
    );
    expect(items.rowCount).toBe(CANDIDATES * PER_CANDIDATE);
    const decide = (item: { id: string; question_no: number }) =>
      api("POST", `${E}/objection-items/${item.id}/decision`, {
        decision: item.question_no <= UPHELD_PER_CANDIDATE ? "upheld" : "rejected",
        decidedBy: "expert-1",
      });
    await inParallel(items.rows, 50, decide);
    // An expert's screen double-submits some decisions.
    const again = await inParallel(items.rows.slice(0, 200), 50, decide);
    expect(again.every((r) => r.body.changed === false)).toBe(true);

    // A duplicate "upheld" event with a NEW message id (the inbox alone would not catch this one).
    const sample = await evalDb.query<{ envelope: any }>(
      `select envelope from outbox where routing_key = 'objection.upheld' and envelope->>'cycleId' = $1 limit 1`,
      [cycleId],
    );
    const conn = await amqp.connect(AMQP_URL);
    const ch = await conn.createConfirmChannel();
    const dup = { ...sample.rows[0]!.envelope, id: randomUUID() };
    ch.publish("ph.events", "objection.upheld", Buffer.from(JSON.stringify(dup)), { persistent: true });
    await ch.waitForConfirms();
    await conn.close();

    // 4. Every upheld objection refunded, exactly once.
    const expectedRefunds = CANDIDATES * UPHELD_PER_CANDIDATE;
    await waitFor(
      () =>
        reg
          .query(
            `select count(*) filter (where r.status = 'done')::int as done, count(*)::int as total
               from objection_refunds r join objection_requests q on q.batch_id = r.batch_id where q.cycle_id = $1`,
            [cycleId],
          )
          .then((r) => r.rows[0]),
      (r) => r.done === expectedRefunds,
      "all refunds done",
      600_000,
    );
    const refundRows = await reg.query(
      `select count(*)::int as total from objection_refunds r join objection_requests q on q.batch_id = r.batch_id where q.cycle_id = $1`,
      [cycleId],
    );
    expect(refundRows.rows[0].total).toBe(expectedRefunds);

    const ledger = await reg.query(
      `select count(*) filter (where l.kind = 'objection_charge')::int as charges,
              count(*) filter (where l.kind = 'objection_refund')::int as refunds,
              count(distinct l.ref_item) filter (where l.kind = 'objection_refund')::int as refunded_items,
              coalesce(sum(l.amount_paise) filter (where l.kind = 'objection_refund'), 0)::bigint as refunded_paise
         from ledger_entries l join payment_orders o on o.id = l.order_id
         join objection_requests q on o.reference_id = q.batch_id::text
        where q.cycle_id = $1`,
      [cycleId],
    );
    expect(ledger.rows[0]).toEqual({
      charges: CANDIDATES,
      refunds: expectedRefunds,
      refunded_items: expectedRefunds,
      refunded_paise: String(expectedRefunds * 10_000),
    });

    // The gateway's own books agree: one capture and two refunds per batch, never more.
    const gw = (await api<Array<{ kind: string; receipt: string }>>("GET", `${SIM}/gateway/_ledger`)).body;
    const ours = new Set(orders);
    const mine = gw.filter((l) => ours.has(l.receipt));
    expect(mine.filter((l) => l.kind === "capture")).toHaveLength(CANDIDATES);
    expect(mine.filter((l) => l.kind === "refund")).toHaveLength(expectedRefunds);

    const { body: inv } = await api<any[]>("GET", `${R}/internal/invariants?cycle=${cycleId}`);
    for (const r of inv) expect(r.ok, `${r.name}: ${r.detail}`).toBe(true);
  }, 1_200_000);
});
