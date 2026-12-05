import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { inTransaction, log, publishEvent, type Cause } from "@ph/messaging";
import { clockFor, NotFound } from "./cycles.js";
import { config } from "./config.js";
import { gateway, GatewayTimeout } from "./gateway-client.js";

/**
 * The exam fee, collected exactly once however the gateway behaves.
 *
 * Invariant 1 is enforced twice: by the logic below, and by the database (unique indexes: one open order and one
 * paid order per applicant; one ledger line per order and kind). If the logic were ever wrong, the database would
 * refuse the second payment rather than record it.
 */

export interface OrderView {
  orderId: string;
  status: string;
  amountPaise: number;
  gatewayOrderId: string | null;
}

interface OrderRow {
  id: string;
  applicant_id: string;
  cycle_id: string;
  amount_paise: number;
  status: string;
  gateway_order_id: string | null;
  gateway_payment_id: string | null;
}

const view = (o: OrderRow): OrderView => ({
  orderId: o.id,
  status: o.status,
  amountPaise: o.amount_paise,
  gatewayOrderId: o.gateway_order_id,
});

/**
 * The applicant presses Pay. Returns the applicant's single open order, creating it if there is none.
 * Pressing Pay again (after a timeout, a refresh, a double click) returns the same order: no second charge is possible.
 */
export async function startPayment(
  pool: Pool,
  applicantId: string,
): Promise<{ result: "already_settled"; feeStatus: string } | { result: "order"; order: OrderView }> {
  const step = await inTransaction(pool, async (tx) => {
    const { rows: applicants } = await tx.query<{ fee_status: string; cycle_id: string; fee_paise: number }>(
      `select a.fee_status, a.cycle_id, c.fee_paise
         from applicants a join cycles c on c.id = a.cycle_id
        where a.id = $1
        for update of a`,
      [applicantId],
    );
    const applicant = applicants[0];
    if (!applicant) throw new NotFound(`no applicant ${applicantId}`);
    if (applicant.fee_status !== "pending") return { kind: "settled" as const, feeStatus: applicant.fee_status };

    const open = await tx.query<OrderRow>(
      `select o.*, a.cycle_id from payment_orders o join applicants a on a.id = o.applicant_id
        where o.applicant_id = $1 and o.purpose = 'exam_fee' and o.status in ('created', 'pending')`,
      [applicantId],
    );
    if (open.rows[0]) return { kind: "order" as const, order: open.rows[0] };

    const clock = await clockFor(tx, applicant.cycle_id);
    const now = clock.now();
    const { rows } = await tx.query<OrderRow>(
      `insert into payment_orders (id, applicant_id, purpose, amount_paise, status, created_at, updated_at)
       values ($1, $2, 'exam_fee', $3, 'created', $4, $4)
       returning *, $5::text as cycle_id`,
      [randomUUID(), applicantId, applicant.fee_paise, now, applicant.cycle_id],
    );
    return { kind: "order" as const, order: rows[0]! };
  });

  if (step.kind === "settled") return { result: "already_settled", feeStatus: step.feeStatus };
  let order = step.order;
  if (order.status === "created") order = await ensureGatewayOrder(pool, order);
  return { result: "order", order: view(order) };
}

/**
 * Make sure the gateway has an order for our order. Our order id is the receipt, so calling this again after a
 * timeout returns the same gateway order instead of creating another.
 */
async function ensureGatewayOrder(pool: Pool, order: OrderRow): Promise<OrderRow> {
  try {
    const g = await gateway.createOrder(order.id, order.amount_paise);
    const { rows } = await pool.query<OrderRow>(
      `update payment_orders set gateway_order_id = $2, status = 'pending', updated_at = now()
        where id = $1 and status = 'created'
        returning *`,
      [order.id, g.id],
    );
    return rows[0] ?? order;
  } catch (err) {
    if (err instanceof GatewayTimeout) {
      log.warn({ orderId: order.id }, "gateway did not answer create-order; order stays open and will be retried");
      return order;
    }
    throw err;
  }
}

export type Verdict = "paid" | "already" | "duplicate_capture" | "failed" | "no_change" | "unknown_order";

export interface GatewayVerdict {
  gatewayOrderId: string;
  status: "captured" | "failed" | "created";
  paymentId: string | null;
  source: "callback" | "status_query";
}

/**
 * Apply what the gateway says about an order. Used by both the callback and the status query, so the two can never
 * behave differently. The order row is locked first, so two copies of the same callback take turns.
 */
export async function applyGatewayVerdict(pool: Pool, verdict: GatewayVerdict, cause: Cause): Promise<Verdict> {
  return inTransaction(pool, async (tx) => {
    const { rows } = await tx.query<OrderRow>(
      `select o.*, a.cycle_id from payment_orders o join applicants a on a.id = o.applicant_id
        where o.gateway_order_id = $1
        for update of o`,
      [verdict.gatewayOrderId],
    );
    const order = rows[0];
    if (!order) return "unknown_order";
    const clock = await clockFor(tx, order.cycle_id);
    const now = clock.now();

    if (verdict.status === "created") {
      await tx.query(`update payment_orders set last_checked_at = $2 where id = $1`, [order.id, now]);
      return "no_change";
    }

    if (verdict.status === "failed") {
      if (order.status !== "created" && order.status !== "pending") return "no_change";
      await tx.query(`update payment_orders set status = 'failed', updated_at = $2 where id = $1`, [order.id, now]);
      return "failed";
    }

    // Captured: money has been taken.
    if (order.status === "paid" || order.status === "duplicate_capture" || order.status === "refunded") {
      log.info({ orderId: order.id, source: verdict.source }, "repeat capture notice ignored");
      return "already";
    }

    const otherPaid = await tx.query(
      `select 1 from payment_orders where applicant_id = $1 and purpose = 'exam_fee' and status = 'paid' and id <> $2`,
      [order.applicant_id, order.id],
    );
    await recordCharge(tx, order, verdict.paymentId, now);

    if (otherPaid.rowCount) {
      // The applicant had already paid through another order: this money must go back.
      await tx.query(
        `update payment_orders set status = 'duplicate_capture', gateway_payment_id = $2, updated_at = $3 where id = $1`,
        [order.id, verdict.paymentId, now],
      );
      log.warn({ orderId: order.id }, "second capture for an applicant who already paid; refund scheduled");
      return "duplicate_capture";
    }

    await tx.query(
      `update payment_orders set status = 'paid', gateway_payment_id = $2, updated_at = $3 where id = $1`,
      [order.id, verdict.paymentId, now],
    );
    const { rows: updated } = await tx.query<{ version: number }>(
      `update applicants set fee_status = 'paid', version = version + 1 where id = $1 returning version`,
      [order.applicant_id],
    );
    await publishEvent(
      tx,
      {
        type: "applicant.fee_settled",
        cycleId: order.cycle_id,
        aggregateId: order.applicant_id,
        aggregateVersion: updated[0]!.version,
        data: { applicantId: order.applicant_id, how: "paid", orderId: order.id, amountPaise: order.amount_paise },
      },
      cause,
      clock,
    );
    return "paid";
  });
}

async function recordCharge(tx: PoolClient, order: OrderRow, paymentId: string | null, at: Date): Promise<void> {
  await tx.query(
    `insert into ledger_entries (applicant_id, order_id, kind, amount_paise, gateway_ref, created_at)
     values ($1, $2, 'fee_charge', $3, $4, $5)
     on conflict do nothing`,
    [order.applicant_id, order.id, order.amount_paise, paymentId, at],
  );
}

/**
 * One pass of the reconciler: the safety net for timeouts and lost callbacks.
 *  1. orders the gateway never acknowledged (create-order timed out) -> ask again with the same receipt
 *  2. orders waiting too long for a callback -> ask the gateway's status query
 *  3. duplicate captures -> refund, with an idempotency key so a retry can never refund twice
 */
export async function reconcileOnce(pool: Pool, cause: Cause): Promise<{ checked: number; refunded: number }> {
  let checked = 0;
  let refunded = 0;

  const unacknowledged = await pool.query<OrderRow>(
    `select o.*, a.cycle_id from payment_orders o join applicants a on a.id = o.applicant_id
      where o.status = 'created' and o.gateway_order_id is null
      limit 200`,
  );
  for (const order of unacknowledged.rows) {
    await ensureGatewayOrder(pool, order).catch((err) => log.warn({ err, orderId: order.id }, "retry create failed"));
    checked++;
  }

  const waiting = await pool.query<OrderRow>(
    `select o.*, a.cycle_id from payment_orders o join applicants a on a.id = o.applicant_id
      where o.status in ('pending', 'failed') and o.gateway_order_id is not null
        and coalesce(o.last_checked_at, o.updated_at) < now() - make_interval(secs => $1::double precision / 1000)
      order by o.updated_at
      limit 200`,
    [config.reconcileAfterMs],
  );
  for (const order of waiting.rows) {
    try {
      const g = await gateway.getOrder(order.gateway_order_id!);
      const result = await applyGatewayVerdict(
        pool,
        { gatewayOrderId: g.id, status: g.status, paymentId: g.paymentId, source: "status_query" },
        cause,
      );
      if (result === "no_change") {
        await pool.query(`update payment_orders set last_checked_at = now() where id = $1`, [order.id]);
      }
      log.info({ orderId: order.id, gatewayStatus: g.status, result }, "reconciled order with status query");
    } catch (err) {
      log.warn({ err, orderId: order.id }, "status query failed; will try again");
    }
    checked++;
  }

  const toRefund = await pool.query<OrderRow>(
    `select o.*, a.cycle_id from payment_orders o join applicants a on a.id = o.applicant_id
      where o.status = 'duplicate_capture' limit 200`,
  );
  for (const order of toRefund.rows) {
    try {
      await gateway.refund(order.gateway_payment_id!, order.amount_paise, `refund-${order.id}`);
      await inTransaction(pool, async (tx) => {
        await tx.query(
          `insert into ledger_entries (applicant_id, order_id, kind, amount_paise, gateway_ref, created_at)
           values ($1, $2, 'fee_refund', $3, $4, now())
           on conflict do nothing`,
          [order.applicant_id, order.id, order.amount_paise, `refund-${order.id}`],
        );
        await tx.query(`update payment_orders set status = 'refunded', updated_at = now() where id = $1`, [order.id]);
      });
      refunded++;
    } catch (err) {
      log.warn({ err, orderId: order.id }, "refund failed; will try again with the same key");
    }
  }

  return { checked, refunded };
}
