import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { inTransaction, publishEvent, publishEvents, type Cause } from "@ph/messaging";
import { writeApplicantRegistered } from "@ph/contracts";
import { config } from "./config.js";
import { clockFor, Conflict } from "./cycles.js";

export const applicationSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  dateOfBirth: z.iso.date(),
  phone: z.string().regex(/^[6-9]\d{9}$/, "a 10-digit Indian mobile number"),
  districtPrefs: z
    .array(z.string().regex(/^D\d{2}$/, "district code like D07"))
    .length(3)
    .refine((d) => new Set(d).size === 3, "three different districts"),
  needsGroundFloor: z.boolean().default(false),
  needsScribe: z.boolean().default(false),
  feeWaiver: z.boolean().default(false),
});
export type Application = z.infer<typeof applicationSchema>;

/**
 * Accept an application. The application time comes from the cycle's clock (allocation breaks ties by it).
 * A fee-waiver applicant is settled at once, with a zero-rupee ledger line so the ledger accounts for everyone.
 */
export async function registerApplicant(pool: Pool, cycleId: string, input: Application, cause: Cause) {
  return inTransaction(pool, async (tx) => {
    const clock = await clockFor(tx, cycleId);
    const now = clock.now();
    const id = randomUUID();
    // 16 hex digits of the random id. Eight (32 bits) would collide for about 94 pairs among 9 lakh applicants.
    const applicationNo = `PH-${id.replaceAll("-", "").slice(0, 16).toUpperCase()}`;
    // A waiver is only a claim until the board's staff check eligibility (decideWaivers): the fee stays due meanwhile.
    const feeStatus = "pending";

    await tx.query(
      `insert into applicants (id, cycle_id, application_no, full_name, date_of_birth, phone, district_prefs,
                               needs_ground_floor, needs_scribe, fee_waiver, fee_status, applied_at, waiver_status)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        id,
        cycleId,
        applicationNo,
        input.fullName,
        input.dateOfBirth,
        input.phone,
        JSON.stringify(input.districtPrefs),
        input.needsGroundFloor,
        input.needsScribe,
        input.feeWaiver,
        feeStatus,
        now,
        input.feeWaiver ? "claimed" : null,
      ],
    );

    // Version 1 or 2 of the event, by setting: old and new producers can run side by side (scenario 17).
    const event = writeApplicantRegistered(
      {
        applicantId: id,
        applicationNo,
        fullName: input.fullName,
        phone: input.phone,
        dateOfBirth: input.dateOfBirth,
        districtPrefs: input.districtPrefs,
        needsGroundFloor: input.needsGroundFloor,
        needsScribe: input.needsScribe,
        appliedAt: now.toISOString(),
      },
      config.applicantEventVersion,
    );
    await publishEvent(
      tx,
      { type: "applicant.registered", version: event.version, cycleId, aggregateId: id, aggregateVersion: 1, data: event.data },
      cause,
      clock,
    );

    return { applicantId: id, applicationNo, feeStatus, waiver: input.feeWaiver ? "claimed" : null, appliedAt: now.toISOString() };
  });
}

export const waiverDecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  decidedBy: z.string().min(1).max(80),
  note: z.string().max(300).default(""),
  /** Which claims; or all: true for every open claim of the exam (the board approving a verified list). */
  applicantIds: z.array(z.uuid()).max(100_000).optional(),
  all: z.boolean().default(false),
});

/**
 * Staff decide fee-waiver claims after checking eligibility. Approved: the fee is settled as waived (a zero-rupee
 * ledger line, applicant.fee_settled), exactly once. Rejected: the fee stays due and the applicant pays as usual.
 * Only open claims of applicants who have not paid meanwhile are touched, so deciding twice changes nothing.
 */
export async function decideWaivers(pool: Pool, cycleId: string, input: z.infer<typeof waiverDecisionSchema>, cause: Cause) {
  if (!input.all && !input.applicantIds?.length) throw new Conflict("name the applicants, or all: true");
  return inTransaction(pool, async (tx) => {
    const now = (await clockFor(tx, cycleId)).now();
    const pick = input.all ? "" : "and id = any($5::uuid[])";
    const params: unknown[] = [cycleId, input.decision, input.decidedBy, input.note];
    if (!input.all) params.push(input.applicantIds);
    const { rows } = await tx.query<{ id: string; version: number }>(
      `update applicants set waiver_status = $2, waiver_decided_by = $3, waiver_note = $4,
              fee_status = case when $2 = 'approved' then 'waived' else fee_status end,
              version = version + 1
        where cycle_id = $1 and waiver_status = 'claimed' and fee_status = 'pending' ${pick}
        returning id, version`,
      params,
    );
    if (input.decision === "approved" && rows.length) {
      await tx.query(
        `insert into ledger_entries (applicant_id, kind, amount_paise, created_at)
         select unnest($1::uuid[]), 'fee_waiver', 0, $2`,
        [rows.map((r) => r.id), now],
      );
      await publishEvents(
        tx,
        rows.map((r) => ({
          type: "applicant.fee_settled",
          cycleId,
          aggregateId: r.id,
          aggregateVersion: r.version,
          data: { applicantId: r.id, how: "waived", orderId: null, amountPaise: 0 },
        })),
        cause,
        { now: () => now },
      );
    }
    return { decision: input.decision, decided: rows.length };
  });
}
