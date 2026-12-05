import type { PoolClient } from "pg";
import { z } from "zod";
import { PermanentError, type Envelope } from "@ph/messaging";

/**
 * Keeps allocation's copy of candidates in step with registration, using only registration's events.
 *
 * Events can arrive in any order (a retried message may overtake a later one), so:
 *  - each event creates the candidate row if it is missing and fills in only its own fields;
 *  - fields are only overwritten by an event at least as new as what we hold (aggregateVersion), so a late, older
 *    event can never undo a newer one.
 */
const registeredV1 = z.object({
  applicantId: z.uuid(),
  applicationNo: z.string(),
  districtPrefs: z.array(z.string()).length(3),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  appliedAt: z.iso.datetime(),
});

const feeSettledV1 = z.object({
  applicantId: z.uuid(),
  how: z.enum(["paid", "waived"]),
});

export const REGISTRATION_EVENTS = ["applicant.registered", "applicant.fee_settled"] as const;

export async function handleRegistrationEvent(message: Envelope, tx: PoolClient): Promise<void> {
  switch (message.type) {
    case "applicant.registered": {
      const parsed = registeredV1.safeParse(message.data);
      if (!parsed.success) throw new PermanentError(`applicant.registered v${message.version}: ${parsed.error.message}`);
      const d = parsed.data;
      await tx.query(
        `insert into candidates (id, cycle_id, application_no, district_prefs, needs_ground_floor, needs_scribe,
                                 applied_at, source_version)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (id) do update set
           application_no = excluded.application_no,
           district_prefs = excluded.district_prefs,
           needs_ground_floor = excluded.needs_ground_floor,
           needs_scribe = excluded.needs_scribe,
           applied_at = excluded.applied_at,
           source_version = greatest(candidates.source_version, excluded.source_version)
         where candidates.district_prefs is null or excluded.source_version >= candidates.source_version`,
        [
          d.applicantId,
          message.cycleId,
          d.applicationNo,
          JSON.stringify(d.districtPrefs),
          d.needsGroundFloor,
          d.needsScribe,
          d.appliedAt,
          message.aggregateVersion,
        ],
      );
      return;
    }
    case "applicant.fee_settled": {
      const parsed = feeSettledV1.safeParse(message.data);
      if (!parsed.success) throw new PermanentError(`applicant.fee_settled v${message.version}: ${parsed.error.message}`);
      await tx.query(
        `insert into candidates (id, cycle_id, eligible, source_version) values ($1, $2, true, $3)
         on conflict (id) do update set
           eligible = true,
           source_version = greatest(candidates.source_version, excluded.source_version)`,
        [parsed.data.applicantId, message.cycleId, message.aggregateVersion],
      );
      return;
    }
    default:
      // Bound only to the events above; anything else is a wiring mistake worth seeing in the DLQ.
      throw new PermanentError(`unexpected event type ${message.type}`);
  }
}
