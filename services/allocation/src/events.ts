import type { PoolClient } from "pg";
import { z } from "zod";
import { systemClock } from "@ph/clock";
import { causedBy, PermanentError, recordCycleClock, type Envelope } from "@ph/messaging";
import { readApplicantRegistered, type ApplicantRegistered, examScheduleSchema } from "@ph/contracts";
import { reissueCard } from "./cards.js";

/**
 * Keeps allocation's copy of candidates in step with registration, using only registration's events.
 *
 * Events can arrive in any order (a retried message may overtake a later one), so:
 *  - each event creates the candidate row if it is missing and fills in only its own fields;
 *  - fields are only overwritten by an event at least as new as what we hold (aggregateVersion), so a late, older
 *    event can never undo a newer one.
 */

const feeSettledV1 = z.object({
  applicantId: z.uuid(),
  how: z.enum(["paid", "waived"]),
});

const photoUpdatedV1 = z.object({
  applicantId: z.uuid(),
  photoVersion: z.int().positive(),
  photoKey: z.string(),
});

export const REGISTRATION_EVENTS = ["applicant.registered", "applicant.fee_settled", "applicant.photo_updated", "cycle.scheduled", "site.settings_changed", "cycle.clock_set"] as const;

export async function handleRegistrationEvent(message: Envelope, tx: PoolClient): Promise<void> {
  switch (message.type) {
    case "cycle.clock_set":
      await recordCycleClock(tx, message.data);
      return;
    case "applicant.registered": {
      let d: ApplicantRegistered;
      try {
        d = readApplicantRegistered(message.version, message.data); // v1 or v2 (scenario 17)
      } catch (err) {
        throw new PermanentError(`applicant.registered v${message.version} unreadable: ${(err as Error).message}`);
      }
      await tx.query(
        `insert into candidates (id, cycle_id, application_no, district_prefs, needs_ground_floor, needs_scribe,
                                 applied_at, source_version, full_name, date_of_birth)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         on conflict (id) do update set
           application_no = excluded.application_no,
           full_name = excluded.full_name,
           date_of_birth = excluded.date_of_birth,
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
          d.fullName ?? null,
          d.dateOfBirth,
        ],
      );
      return;
    }
    case "site.settings_changed": {
      const d = z.object({ boardName: z.string(), platformName: z.string(), changedAt: z.number() }).parse(message.data);
      await tx.query(
        `insert into site_settings (key, board_name, platform_name, changed_at) values ('site', $1, $2, $3)
         on conflict (key) do update set board_name = excluded.board_name, platform_name = excluded.platform_name,
                                         changed_at = excluded.changed_at
         where excluded.changed_at > site_settings.changed_at`,
        [d.boardName, d.platformName, d.changedAt],
      );
      return;
    }
    case "cycle.scheduled": {
      // The schedule printed on admit cards. A late, older announcement never replaces a newer one.
      const d = examScheduleSchema.extend({ cycleId: z.string(), scheduledAt: z.number() }).parse(message.data);
      const { cycleId, scheduledAt, ...schedule } = d;
      await tx.query(
        `insert into exam_schedules (cycle_id, schedule, scheduled_at) values ($1, $2, $3)
         on conflict (cycle_id) do update set schedule = excluded.schedule, scheduled_at = excluded.scheduled_at
         where excluded.scheduled_at > exam_schedules.scheduled_at`,
        [cycleId, JSON.stringify(schedule), scheduledAt],
      );
      return;
    }
    case "applicant.photo_updated": {
      const parsed = photoUpdatedV1.safeParse(message.data);
      if (!parsed.success) throw new PermanentError(`applicant.photo_updated v${message.version}: ${parsed.error.message}`);
      const d = parsed.data;
      // Only a newer photo counts; a late, older photo event changes nothing.
      const updated = await tx.query(
        `insert into candidates (id, cycle_id, photo_version, photo_key, source_version) values ($1, $2, $3, $4, $5)
         on conflict (id) do update set
           photo_version = excluded.photo_version,
           photo_key = excluded.photo_key,
           source_version = greatest(candidates.source_version, excluded.source_version)
         where excluded.photo_version > candidates.photo_version`,
        [d.applicantId, message.cycleId, d.photoVersion, d.photoKey, message.aggregateVersion],
      );
      if (updated.rowCount === 0) return;
      // A card built from an older photo is replaced by an urgent new version (last year: "thousands of admit
      // cards carried an old photo").
      const stale = await tx.query(
        `select 1 from admit_cards where candidate_id = $1 and status in ('queued', 'generated') and photo_version < $2`,
        [d.applicantId, d.photoVersion],
      );
      if (stale.rowCount) await reissueCard(tx, d.applicantId, d.photoVersion === 1 ? "photo added" : `new photo uploaded (photo ${d.photoVersion})`, null, causedBy(message), systemClock);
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
