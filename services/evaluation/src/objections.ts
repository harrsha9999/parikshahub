import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Clock } from "@ph/clock";
import { causedBy, cycleClock, inTransaction, PermanentError, publishEvent, recordCycleClock, type Cause, type Envelope } from "@ph/messaging";
import { currentKeyVersion } from "./scoring.js";
import { HttpError } from "./sheets.js";

/** Rs 100 per question objected to (brief). */
export const OBJECTION_FEE_PAISE = 10_000;

export const objectionSchema = z.object({
  candidateId: z.uuid(),
  items: z
    .array(
      z.object({
        shift: z.int().min(1).max(3),
        questionNo: z.int().min(1).max(150),
        claimedAnswer: z.string().regex(/^(DROP|[ABCD]{1,4})$/, "an answer A-D (or several), or DROP"),
      }),
    )
    .min(1)
    .max(150),
});

/**
 * A candidate files objections against the current (provisional) key. The batch waits for payment: registration
 * hears objection.batch_created, takes Rs 100 per item, and answers with objection.paid.
 */
export async function fileObjections(pool: Pool, cycleId: string, input: z.infer<typeof objectionSchema>, cause: Cause, clock: Clock) {
  return inTransaction(pool, async (tx) => {
    const keyVersion = await currentKeyVersion(tx, cycleId);
    if (keyVersion === null) throw new HttpError(409, "no answer key has been published yet");
    const kind = await tx.query<{ kind: string; objections_close_at: Date | null }>(
      `select kind, objections_close_at from key_sets where cycle_id = $1 and version = $2`,
      [cycleId, keyVersion],
    );
    if (kind.rows[0]!.kind !== "provisional") throw new HttpError(409, "objections are only taken against the provisional key");
    const closes = kind.rows[0]!.objections_close_at;
    if (closes && clock.now().getTime() >= closes.getTime()) throw new HttpError(409, `objections closed at ${closes.toISOString()}`);
    const keys = new Set(input.items.map((i) => `${i.shift}:${i.questionNo}`));
    if (keys.size !== input.items.length) throw new HttpError(400, "the same question appears twice");

    const batchId = randomUUID();
    const amountPaise = OBJECTION_FEE_PAISE * input.items.length;
    await tx.query(
      `insert into objection_batches (id, cycle_id, candidate_id, key_version, amount_paise, status, created_at)
       values ($1, $2, $3, $4, $5, 'awaiting_payment', $6)`,
      [batchId, cycleId, input.candidateId, keyVersion, amountPaise, clock.now()],
    );
    try {
      await tx.query(
        `insert into objection_items (id, batch_id, cycle_id, candidate_id, key_version, shift, question_no, claimed_answer, status)
         select gen_random_uuid(), $1, $2, $3, $4, s, q, a, 'pending'
           from unnest($5::smallint[], $6::smallint[], $7::text[]) as t(s, q, a)`,
        [batchId, cycleId, input.candidateId, keyVersion, input.items.map((i) => i.shift), input.items.map((i) => i.questionNo), input.items.map((i) => i.claimedAnswer)],
      );
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new HttpError(409, "you have already objected to one of these questions");
      throw err;
    }
    await publishEvent(
      tx,
      {
        type: "objection.batch_created",
        cycleId,
        aggregateId: batchId,
        data: { batchId, candidateId: input.candidateId, items: input.items.length, amountPaise },
      },
      cause,
      clock,
    );
    return { batchId, items: input.items.length, amountPaise, status: "awaiting_payment" };
  });
}

/** Registration says the batch is paid: its objections go to the subject experts. Idempotent. */
export async function handleRegistrationEvent(message: Envelope, tx: PoolClient, clock: Clock) {
  if (message.type === "cycle.clock_set") return recordCycleClock(tx, message.data);
  if (message.type !== "objection.paid") throw new PermanentError(`unexpected event ${message.type}`);
  const data = z.object({ batchId: z.uuid() }).parse(message.data);
  const now = (await cycleClock(tx, message.cycleId, clock)).now();
  await tx.query(
    `update objection_batches set status = 'paid', paid_at = $2 where id = $1 and status = 'awaiting_payment'`,
    [data.batchId, now],
  );
}

export const decisionSchema = z.object({
  decision: z.enum(["upheld", "rejected"]),
  decidedBy: z.string().min(1),
  note: z.string().max(500).default(""),
});

/**
 * A subject expert decides one objection. Only paid objections can be decided, and only once. Upheld ones are
 * announced (objection.upheld) so registration refunds that item's Rs 100, exactly once.
 */
export async function decideObjection(pool: Pool, itemId: string, input: z.infer<typeof decisionSchema>, cause: Cause, clock: Clock) {
  return inTransaction(pool, async (tx) => {
    const { rows } = await tx.query<{ status: string; batch_status: string; batch_id: string; candidate_id: string; cycle_id: string }>(
      `select i.status, b.status as batch_status, i.batch_id, i.candidate_id, i.cycle_id
         from objection_items i join objection_batches b on b.id = i.batch_id
        where i.id = $1 for update of i`,
      [itemId],
    );
    const item = rows[0];
    if (!item) throw new HttpError(404, "no such objection");
    if (item.batch_status !== "paid") throw new HttpError(409, "this objection has not been paid for");
    if (item.status !== "pending") return { itemId, status: item.status, changed: false };
    clock = await cycleClock(tx, item.cycle_id, clock);
    await tx.query(
      `update objection_items set status = $2, decided_by = $3, decision_note = $4, decided_at = $5 where id = $1`,
      [itemId, input.decision, input.decidedBy, input.note, clock.now()],
    );
    if (input.decision === "upheld") {
      await publishEvent(
        tx,
        {
          type: "objection.upheld",
          cycleId: item.cycle_id,
          aggregateId: itemId,
          data: { itemId, batchId: item.batch_id, candidateId: item.candidate_id, refundPaise: OBJECTION_FEE_PAISE },
        },
        cause,
        clock,
      );
    }
    return { itemId, status: input.decision, changed: true };
  });
}

export { causedBy };
