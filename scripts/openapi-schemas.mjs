/**
 * Print the JSON Schema of every request body, generated from the zod schemas the services validate with
 * (z.toJSONSchema), keyed "METHOD path" as in docs/openapi.yaml. scripts/openapi-apply.py writes them into the spec.
 *   docker compose run --rm -T tests node scripts/openapi-schemas.mjs > /tmp/schemas.json && python3 scripts/openapi-apply.py /tmp/schemas.json
 * Schemas the services export are imported as they are. The few one-line ones still inline in a route handler are
 * restated here, copied exactly, next to the file that owns them (a change there must be copied here).
 */
import { z } from "zod";
import { announcementSchema, examScheduleSchema, siteSettingsSchema } from "@ph/contracts";
import { applicationSchema } from "../services/registration/dist/applicants.js";
import { decisionSchema, objectionSchema } from "../services/evaluation/dist/objections.js";
import { attendanceSchema, keySetSchema, reviewSchema } from "../services/evaluation/dist/operations.js";
import { callbackSchema, cycleSchema } from "../services/registration/dist/app.js";
import { centresSpec } from "../services/allocation/dist/app.js";
import { manifestSchema } from "../services/evaluation/dist/app.js";
import { departmentsSchema, publicationSchema } from "../services/results/dist/app.js";

const inline = {
  // registration/src/app.ts
  Cycle: cycleSchema,
  ClockMove: z.object({ offsetMs: z.int().optional(), advanceMs: z.int().optional() }),
  PaymentStart: z.object({ purpose: z.enum(["exam_fee", "objection"]).default("exam_fee"), referenceId: z.string().max(64).default("") }),
  GatewayCallback: callbackSchema,
  // allocation/src/app.ts
  CentresSpec: centresSpec,
  CandidatesSpec: z.object({ seed: z.int().default(42), count: z.int().min(1).max(2_000_000), districts: z.int().default(30) }),
  CentreCancellation: z.object({ reason: z.string().min(5).max(500) }),
  CardReissue: z.object({ reason: z.string().min(5).max(200) }),
  // evaluation/src/app.ts
  BatchManifest: manifestSchema,
  ShiftClose: z.object({ expectedRecords: z.int().nonnegative() }),
  ReviewClaim: z.object({ reviewer: z.string().min(1) }),
  // results/src/app.ts
  Departments: departmentsSchema,
  Publication: publicationSchema,
  // notification/src/app.ts
  Campaign: z.object({ key: z.string().min(3), text: z.string().min(3).max(300), candidateIds: z.array(z.uuid()).optional(), windowSeconds: z.int().positive().optional() }),
};
const named = {
  Application: applicationSchema, Objections: objectionSchema, ObjectionDecision: decisionSchema, KeySet: keySetSchema,
  Attendance: attendanceSchema, Review: reviewSchema, ExamSchedule: examScheduleSchema, SiteSettingsInput: siteSettingsSchema,
  AnnouncementInput: announcementSchema, ...inline,
};
const routes = {
  "POST /api/registration/cycles": "Cycle",
  "POST /api/registration/cycles/{cycleId}/clock": "ClockMove",
  "POST /api/registration/cycles/{cycleId}/applicants": "Application",
  "POST /api/registration/applicants/{applicantId}/payments": "PaymentStart",
  "POST /gateway/callback": "GatewayCallback",
  "POST /api/allocation/cycles/{cycleId}/centres/generate": "CentresSpec",
  "POST /api/allocation/cycles/{cycleId}/candidates/generate": "CandidatesSpec",
  "POST /api/allocation/cycles/{cycleId}/centres/{centreId}/cancel": "CentreCancellation",
  "PUT /api/registration/cycles/{cycleId}/schedule": "ExamSchedule",
  "POST /api/allocation/cycles/{cycleId}/admit-cards/reissue": "CardReissue",
  "PUT /api/registration/settings": "SiteSettingsInput",
  "POST /api/registration/cycles/{cycleId}/announcements": "AnnouncementInput",
  "PUT /api/evaluation/hubs/{hubId}/batches/{batchId}": "BatchManifest",
  "POST /api/evaluation/cycles/{cycleId}/key-sets": "KeySet",
  "POST /api/evaluation/cycles/{cycleId}/objections": "Objections",
  "POST /api/evaluation/objection-items/{itemId}/decision": "ObjectionDecision",
  "POST /api/evaluation/cycles/{cycleId}/attendance": "Attendance",
  "POST /api/evaluation/cycles/{cycleId}/centres/{centreId}/shifts/{shift}/close": "ShiftClose",
  "POST /api/evaluation/cycles/{cycleId}/review/claim": "ReviewClaim",
  "POST /api/evaluation/review/{sheetId}": "Review",
  "PUT /api/results/cycles/{cycleId}/departments": "Departments",
  "POST /api/results/cycles/{cycleId}/publications": "Publication",
  "POST /api/notification/cycles/{cycleId}/campaigns": "Campaign",
  "POST /public/exams/{cycleId}/apply": "Application",
  "POST /public/applicants/{applicantId}/payments": "PaymentStart",
};
const schemas = {};
for (const [name, s] of Object.entries(named)) {
  const js = z.toJSONSchema(s, { io: "input", unrepresentable: "any" });
  delete js.$schema;
  schemas[name] = js;
}
console.log(JSON.stringify({ schemas, routes }));
