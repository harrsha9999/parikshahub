import type { PoolClient } from "pg";
import { z } from "zod";
import { systemClock } from "@ph/clock";
import { readApplicantRegistered } from "@ph/contracts";
import { causedBy, PermanentError, recordCycleClock, type Envelope } from "@ph/messaging";
import { queueNews } from "./candidates.js";
import { config } from "./config.js";
import { queueDepartmentMessage } from "./departments.js";

/**
 * What notification hears:
 *   applicant.registered        -> contact details (phone)
 *   results.revision_published  -> candidates told (revision 1: everyone; later: those whose result changed),
 *                                  and each affected department sent its selections (signed webhook + feed)
 *   allocation.candidates_moved -> candidates whose centre was cancelled told their new seat, once
 */
export const NOTIFY_EVENTS = ["applicant.registered", "results.revision_published", "allocation.candidates_moved", "cycle.clock_set"] as const;

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${config.resultsUrl}${path}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`results answered ${res.status} for ${path}`);
  return (await res.json()) as T;
}

export async function handleEvent(message: Envelope, tx: PoolClient) {
  const cause = causedBy(message);
  switch (message.type) {
    case "cycle.clock_set":
      await recordCycleClock(tx, message.data);
      return;
    case "applicant.registered": {
      const d = readApplicantRegistered(message.version, message.data); // v1 or v2 (scenario 17)
      await tx.query(`insert into applicants (candidate_id, cycle_id) values ($1, $2) on conflict do nothing`, [d.applicantId, message.cycleId]);
      if (!d.phone) return; // events written before phone was added carry none: owed news waits (and invariant 9 says so)
      await tx.query(
        `insert into contacts (candidate_id, cycle_id, phone, full_name) values ($1, $2, $3, $4)
         on conflict (candidate_id) do update set phone = excluded.phone, full_name = excluded.full_name`,
        [d.applicantId, message.cycleId, d.phone, d.fullName ?? null],
      );
      return;
    }
    case "results.revision_published": {
      const d = z
        .object({ cycleId: z.string(), revision: z.int(), reason: z.string(), affectedDepartments: z.array(z.string()) })
        .parse(message.data);
      const cyc = encodeURIComponent(d.cycleId);
      // Candidates: everyone for the first publication; only those whose result changed for a correction.
      const ids: string[] = [];
      if (d.revision === 1) {
        let afterRank = 0;
        for (;;) {
          const page = await getJson<Array<{ rank: number; candidate_id: string }>>(`/internal/cycles/${cyc}/revisions/1/rows?afterRank=${afterRank}&limit=10000`);
          if (page.length === 0) break;
          ids.push(...page.map((r) => r.candidate_id));
          afterRank = page[page.length - 1]!.rank;
        }
      } else {
        let after = "00000000-0000-0000-0000-000000000000";
        for (;;) {
          const page = await getJson<Array<{ candidate_id: string }>>(`/internal/cycles/${cyc}/revisions/${d.revision}/changes?after=${after}`);
          if (page.length === 0) break;
          ids.push(...page.map((r) => r.candidate_id));
          after = page[page.length - 1]!.candidate_id;
        }
      }
      const text =
        d.revision === 1
          ? "ParikshaHub: your exam result is published. Check it with your application id and date of birth."
          : `ParikshaHub: your result was revised (revision ${d.revision}): ${d.reason.slice(0, 80)}`;
      await queueNews(tx, d.cycleId, `result:${d.cycleId}:r${d.revision}`, text, ids, cause, systemClock);

      // Departments: each affected one gets its selections for this revision.
      const depts = await getJson<Array<{ code: string; webhook_url: string | null }>>(`/cycles/${cyc}/departments`);
      for (const code of d.affectedDepartments) {
        const dept = depts.find((x) => x.code === code);
        const selections = await getJson<Array<{ rank: number; candidate_id: string; application_no: string | null; normalised: string }>>(`/cycles/${cyc}/departments/${encodeURIComponent(code)}/selections?revision=${d.revision}`);
        await queueDepartmentMessage(tx, d.cycleId, code, dept?.webhook_url ?? null, d.revision, "selections.published", {
          reason: d.reason,
          selections: selections.map((s) => ({ rank: s.rank, candidateId: s.candidate_id, applicationNo: s.application_no, normalised: Number(s.normalised) })),
        }, systemClock);
      }
      return;
    }
    case "allocation.candidates_moved": {
      const d = z.object({ cycleId: z.string(), amendment: z.int(), centreName: z.string(), candidateIds: z.array(z.uuid()) }).parse(message.data);
      await queueNews(
        tx,
        d.cycleId,
        `moved:${d.cycleId}:a${d.amendment}`,
        `ParikshaHub: your exam centre ${d.centreName} was cancelled. You have a new seat; download your new admit card. The old card is no longer valid.`,
        d.candidateIds,
        cause,
        systemClock,
      );
      return;
    }
    default:
      throw new PermanentError(`unexpected event ${message.type}`);
  }
}
