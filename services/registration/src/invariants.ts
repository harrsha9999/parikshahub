import type { Pool } from "pg";

export interface InvariantResult {
  invariant: number;
  name: string;
  ok: boolean;
  detail: string;
  violations: unknown[];
}

/**
 * Invariant 1 (fee part), checked on the live data: no applicant has paid the exam fee more than once, net of
 * refunds; every settled applicant has exactly one paid order or one waiver; refunds never exceed charges.
 */
export async function checkInvariants(pool: Pool, cycleId?: string): Promise<InvariantResult[]> {
  const cycleFilter = cycleId ? `and a.cycle_id = $1` : "";
  const params = cycleId ? [cycleId] : [];

  const overcharged = await pool.query(
    `select a.id as applicant_id,
            sum(case when l.kind = 'fee_charge' then l.amount_paise else 0 end) as charged,
            sum(case when l.kind = 'fee_refund' then l.amount_paise else 0 end) as refunded,
            c.fee_paise
       from applicants a
       join cycles c on c.id = a.cycle_id
       join ledger_entries l on l.applicant_id = a.id
      where true ${cycleFilter}
      group by a.id, c.fee_paise
     having sum(case when l.kind = 'fee_charge' then l.amount_paise else 0 end)
          - sum(case when l.kind = 'fee_refund' then l.amount_paise else 0 end) > c.fee_paise
         or sum(case when l.kind = 'fee_refund' then l.amount_paise else 0 end)
          > sum(case when l.kind = 'fee_charge' then l.amount_paise else 0 end)`,
    params,
  );

  const mismatched = await pool.query(
    `select a.id as applicant_id, a.fee_status,
            count(o.id) filter (where o.status = 'paid') as paid_orders,
            count(l.id) filter (where l.kind = 'fee_waiver') as waivers
       from applicants a
       left join payment_orders o on o.applicant_id = a.id
       left join ledger_entries l on l.applicant_id = a.id and l.kind = 'fee_waiver'
      where true ${cycleFilter}
      group by a.id, a.fee_status
     having (a.fee_status = 'paid' and count(o.id) filter (where o.status = 'paid') <> 1)
         or (a.fee_status = 'waived' and count(l.id) filter (where l.kind = 'fee_waiver') <> 1)
         or (a.fee_status = 'pending' and count(o.id) filter (where o.status = 'paid') <> 0)`,
    params,
  );

  const awaitingRefund = await pool.query(
    `select count(*)::int as n from payment_orders o join applicants a on a.id = o.applicant_id
      where o.status = 'duplicate_capture' ${cycleFilter}`,
    params,
  );

  const violations = [...overcharged.rows, ...mismatched.rows];
  return [
    {
      invariant: 1,
      name: "No applicant is charged the exam fee more than once",
      ok: violations.length === 0,
      detail:
        violations.length === 0
          ? `ok; ${awaitingRefund.rows[0].n} duplicate capture(s) awaiting automatic refund`
          : `${violations.length} applicant(s) violate the fee rule`,
      violations,
    },
  ];
}
