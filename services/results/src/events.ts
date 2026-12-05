import type { PoolClient } from "pg";
import { z } from "zod";
import { readApplicantRegistered } from "@ph/contracts";
import { PermanentError, type Envelope } from "@ph/messaging";
import { buildMerit } from "./merit.js";
import { clockFor } from "./publish.js";

/**
 * What results hears:
 *   applicant.registered -> date of birth and application number (merit tie-break, result display)
 *   cycle.clock_set      -> this cycle's clock offset (newest setting wins)
 *   marks.normalised     -> build the merit list for the new normalisation version
 */
export const RESULT_INPUT_EVENTS = ["applicant.registered", "cycle.clock_set", "marks.normalised"] as const;

export async function handleEvent(message: Envelope, tx: PoolClient): Promise<void> {
  switch (message.type) {
    case "applicant.registered": {
      const d = readApplicantRegistered(message.version, message.data); // v1 or v2 (scenario 17)
      await tx.query(
        `insert into candidate_facts (candidate_id, cycle_id, application_no, date_of_birth) values ($1, $2, $3, $4)
         on conflict (candidate_id) do update set application_no = excluded.application_no, date_of_birth = excluded.date_of_birth`,
        [d.applicantId, message.cycleId, d.applicationNo, d.dateOfBirth],
      );
      return;
    }
    case "cycle.clock_set": {
      const d = z.object({ cycleId: z.string(), offsetMs: z.int(), setAt: z.number() }).parse(message.data);
      await tx.query(
        `insert into cycle_clocks (cycle_id, offset_ms, set_at) values ($1, $2, $3)
         on conflict (cycle_id) do update set offset_ms = excluded.offset_ms, set_at = excluded.set_at
         where excluded.set_at > cycle_clocks.set_at`,
        [d.cycleId, d.offsetMs, d.setAt],
      );
      return;
    }
    case "marks.normalised": {
      const d = z.object({ cycleId: z.string(), normVersion: z.int().positive() }).parse(message.data);
      await buildMerit(tx, d.cycleId, d.normVersion, await clockFor(tx, d.cycleId));
      return;
    }
    default:
      throw new PermanentError(`unexpected event ${message.type}`);
  }
}
