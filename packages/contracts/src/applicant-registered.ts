import { z } from "zod";

/**
 * applicant.registered, versions 1 and 2 (scenario 17: "One event type changes shape. Services on the old and new
 * versions run side by side, and nothing breaks").
 *
 * Producers emit either version (registration's APPLICANT_EVENT_VERSION setting). Every consumer reads through
 * readApplicantRegistered(), which accepts both and returns one shape (an "upcaster"). A newer version this code
 * does not know yet is read leniently for the fields it needs; if even that fails, the consumer dead-letters it
 * (someone is told) instead of guessing.
 *
 * v1 (flat):   applicantId, applicationNo, fullName?, phone?, dateOfBirth, districtPrefs[3], needsGroundFloor,
 *              needsScribe, appliedAt
 * v2 (grouped): applicantId, applicationNo, name: { full }, contact: { phone }, dateOfBirth,
 *              preferences: { districts[3] }, accessibility: { groundFloor, scribe }, appliedAt
 */
export const APPLICANT_REGISTERED_LATEST = 2;

const v1 = z.object({
  applicantId: z.uuid(),
  applicationNo: z.string(),
  fullName: z.string().optional(),
  phone: z.string().optional(),
  dateOfBirth: z.iso.date(),
  districtPrefs: z.array(z.string()).length(3),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  appliedAt: z.iso.datetime(),
});

const v2 = z.object({
  applicantId: z.uuid(),
  applicationNo: z.string(),
  name: z.object({ full: z.string() }),
  contact: z.object({ phone: z.string() }),
  dateOfBirth: z.iso.date(),
  preferences: z.object({ districts: z.array(z.string()).length(3) }),
  accessibility: z.object({ groundFloor: z.boolean(), scribe: z.boolean() }),
  appliedAt: z.iso.datetime(),
});

export type ApplicantRegistered = z.infer<typeof v1>;

/** Build the event payload in the requested version. */
export function writeApplicantRegistered(a: Required<ApplicantRegistered>, version: 1 | 2): { version: number; data: unknown } {
  if (version === 1) return { version: 1, data: a };
  return {
    version: 2,
    data: {
      applicantId: a.applicantId,
      applicationNo: a.applicationNo,
      name: { full: a.fullName },
      contact: { phone: a.phone },
      dateOfBirth: a.dateOfBirth,
      preferences: { districts: a.districtPrefs },
      accessibility: { groundFloor: a.needsGroundFloor, scribe: a.needsScribe },
      appliedAt: a.appliedAt,
    },
  };
}

/** Read any version into one shape. Throws (the consumer dead-letters it) if the data fits neither. */
export function readApplicantRegistered(version: number, data: unknown): ApplicantRegistered {
  if (version === 1) return v1.parse(data);
  // v2, or a newer version read leniently: zod ignores fields it does not know.
  const d = v2.parse(data);
  return {
    applicantId: d.applicantId,
    applicationNo: d.applicationNo,
    fullName: d.name.full,
    phone: d.contact.phone,
    dateOfBirth: d.dateOfBirth,
    districtPrefs: d.preferences.districts,
    needsGroundFloor: d.accessibility.groundFloor,
    needsScribe: d.accessibility.scribe,
    appliedAt: d.appliedAt,
  };
}
