import type { PoolClient } from "pg";
import { z } from "zod";
import { PermanentError, type Envelope } from "@ph/messaging";

/**
 * Registration listens to evaluation's objection events (it holds all the money):
 *   objection.batch_created -> what the candidate owes for their objections (Rs 100 each)
 *   objection.upheld        -> Rs 100 to give back for that one objection, at most once
 */
export const OBJECTION_EVENTS = ["objection.batch_created", "objection.upheld"] as const;

const batchCreated = z.object({ batchId: z.uuid(), candidateId: z.uuid(), items: z.int().positive(), amountPaise: z.int().positive() });
const upheld = z.object({ itemId: z.uuid(), batchId: z.uuid(), candidateId: z.uuid(), refundPaise: z.int().positive() });

/** Thrown when an event arrives before the one it depends on: retried with back-off, not dead-lettered. */
class NotYet extends Error {}

export async function handleObjectionEvent(message: Envelope, tx: PoolClient): Promise<void> {
  if (message.type === "objection.batch_created") {
    const d = batchCreated.parse(message.data);
    if (d.amountPaise !== d.items * 10_000) throw new PermanentError(`batch ${d.batchId}: amount does not match Rs 100 per item`);
    await tx.query(
      `insert into objection_requests (batch_id, cycle_id, applicant_id, items, amount_paise, status, created_at)
       values ($1, $2, $3, $4, $5, 'requested', now()) on conflict do nothing`,
      [d.batchId, message.cycleId, d.candidateId, d.items, d.amountPaise],
    );
    return;
  }
  if (message.type === "objection.upheld") {
    const d = upheld.parse(message.data);
    const req = await tx.query<{ status: string; items: number; applicant_id: string }>(
      `select status, items, applicant_id from objection_requests where batch_id = $1 for update`,
      [d.batchId],
    );
    const r = req.rows[0];
    if (!r) throw new NotYet(`batch ${d.batchId} not known yet`);
    if (r.status !== "paid") throw new PermanentError(`batch ${d.batchId} upheld before it was paid`);
    if (r.applicant_id !== d.candidateId) throw new PermanentError(`batch ${d.batchId} belongs to another applicant`);
    // Never more refunds than objections paid for.
    const count = await tx.query<{ n: number }>(`select count(*)::int as n from objection_refunds where batch_id = $1`, [d.batchId]);
    const exists = await tx.query(`select 1 from objection_refunds where item_id = $1`, [d.itemId]);
    if (!exists.rowCount && count.rows[0]!.n >= r.items) throw new PermanentError(`batch ${d.batchId}: more upheld items than paid for`);
    await tx.query(
      `insert into objection_refunds (item_id, batch_id, applicant_id, amount_paise, status, created_at)
       values ($1, $2, $3, $4, 'pending', now()) on conflict do nothing`,
      [d.itemId, d.batchId, d.candidateId, d.refundPaise],
    );
    return;
  }
  throw new PermanentError(`unexpected event ${message.type}`);
}
