#!/usr/bin/env node
import { DEMO_SCHEDULE } from "./demo-schedule.mjs";
import { demoDepartments } from "./demo-departments.mjs";
/**
 * Demo data, created by `docker compose up` (the one-shot `seed` service). Idempotent: if the demo cycle already has
 * published results it does nothing. Everything goes through the services' own APIs, as a real operator would.
 *
 * Cycle "demo-2027": 200 registered applicants (with phones and dates of birth) plus a generated crowd of 19,800,
 * 40 centres in 10 districts, an allocation, admit cards, a scored and normalised exam, 40 departments with webhooks,
 * and revision 1 of the results published.
 */
const CYCLE = process.env.DEMO_CYCLE ?? "demo-2027";
const URL = {
  registration: process.env.REGISTRATION_URL ?? "http://registration:3000",
  allocation: process.env.ALLOCATION_URL ?? "http://allocation:3000",
  evaluation: process.env.EVALUATION_URL ?? "http://evaluation:3000",
  results: process.env.RESULTS_URL ?? "http://results:3000",
  simulators: process.env.SIMULATORS_URL ?? "http://simulators:4000",
};
const REGISTERED = 200;
const CROWD = 19_800;

async function call(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(600_000),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
  return { status: res.status, body: json };
}
async function until(what, check, timeoutMs = 600_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`timed out: ${what}`);
}
const log = (msg) => console.log(`[seed ${new Date().toISOString().slice(11, 19)}] ${msg}`);

const existing = await call("GET", `${URL.results}/cycles/${CYCLE}/revisions`);
if (Array.isArray(existing.body) && existing.body.length > 0) {
  log(`demo cycle ${CYCLE} already has results (revision ${existing.body.at(-1).revision}); nothing to do`);
  process.exit(0);
}

log(`creating demo cycle ${CYCLE}`);
await call("POST", `${URL.registration}/cycles`, { id: CYCLE, name: "Combined Recruitment Examination 2027 (demo)" });
// The board publishes the exam schedule (staff enter this through the API; nothing about it is hard-coded).
await call("PUT", `${URL.registration}/cycles/${CYCLE}/schedule`, DEMO_SCHEDULE);

const FIRST = ["Aarav", "Ananya", "Arjun", "Divya", "Farhan", "Gayatri", "Harish", "Ishita", "Kiran", "Lakshmi"];
const LAST = ["Reddy", "Sharma", "Naidu", "Iyer", "Khan", "Rao", "Patel", "Das", "Menon", "Gupta"];
const people = [];
for (let i = 0; i < REGISTERED; i += 20) {
  const batch = await Promise.all(Array.from({ length: Math.min(20, REGISTERED - i) }, (_, j) => {
    const n = i + j;
    const dob = `${1994 + (n % 9)}-${String(1 + (n % 12)).padStart(2, "0")}-${String(1 + (n % 27)).padStart(2, "0")}`;
    const d = (k) => `D${String(1 + ((n + k) % 10)).padStart(2, "0")}`;
    return call("POST", `${URL.registration}/cycles/${CYCLE}/applicants`, {
      fullName: `${FIRST[n % 10]} ${LAST[Math.floor(n / 10) % 10]}`, dateOfBirth: dob, phone: `9${String(800000000 + n).padStart(9, "0")}`,
      districtPrefs: [d(0), d(3), d(6)], needsGroundFloor: n % 40 === 0, feeWaiver: true,
    }).then((r) => ({ id: r.body.applicantId, dob, shift: (n % 3) + 1 }));
  }));
  people.push(...batch);
}
log(`${people.length} applicants registered`);
// Fee waivers are claims until staff verify them: the board approves this list.
const waivers = await call("POST", `${URL.registration}/cycles/${CYCLE}/waiver-claims/decide`, { decision: "approved", decidedBy: "demo seed", all: true });
log(`${waivers.body.decided} fee waivers approved`);
// Applications close before seats are allocated.
await call("POST", `${URL.registration}/cycles/${CYCLE}/close-applications`);

// Every registered candidate gets a photo (a plain coloured square: no real faces in demo data), so their admit
// cards are built with it.
const { deflateSync, crc32 } = await import("node:zlib");
function squarePng(size, rgb) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])) >>> 0);
    return Buffer.concat([len, Buffer.from(type), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => rgb).flat())]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
for (const [n, p] of people.entries()) {
  const res = await fetch(`${URL.registration}/applicants/${p.id}/photo`, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: squarePng(120, [60 + (n * 37) % 160, 90 + (n * 53) % 140, 120 + (n * 29) % 120]),
  });
  if (!res.ok) throw new Error(`photo upload for ${p.id} answered ${res.status}`);
}
log(`${people.length} photos uploaded`);

await call("POST", `${URL.allocation}/cycles/${CYCLE}/centres/generate`, { seed: 2027, centres: 40, districts: 10 });
await call("POST", `${URL.allocation}/cycles/${CYCLE}/candidates/generate`, { seed: 2027, count: CROWD, districts: 10 });
// Registered applicants reach allocation through registration's events; give them a moment to arrive.
await new Promise((r) => setTimeout(r, 10_000));
const run = await call("POST", `${URL.allocation}/cycles/${CYCLE}/allocation-runs`);
await until("allocation run", async () => ["completed", "failed"].includes((await call("GET", `${URL.allocation}/allocation-runs/${run.body.runId}`)).body.status));
log("allocation done; releasing admit cards");
await call("POST", `${URL.allocation}/cycles/${CYCLE}/admit-cards/release`);

const shifts = {};
for (const s of [1, 2, 3]) shifts[String(s)] = { key: (await call("GET", `${URL.simulators}/hub/answer-key?cycleId=${CYCLE}&shift=${s}`)).body.key };
await call("POST", `${URL.evaluation}/cycles/${CYCLE}/synthetic-sheets/for`, { candidates: people.map((p) => ({ candidateId: p.id, shift: p.shift })), seed: 2027 });
await call("POST", `${URL.evaluation}/cycles/${CYCLE}/synthetic-sheets`, { count: CROWD, seed: 2028 });
await call("POST", `${URL.evaluation}/cycles/${CYCLE}/key-sets`, { kind: "revised", reason: "final answer key (demo)", shifts });
await until("marks normalised", async () => (await call("GET", `${URL.evaluation}/cycles/${CYCLE}/revisions`)).body.revisions?.[0]?.status === "normalised");
log("exam scored and normalised");

const hook = (code) => `http://simulators:4000/department/${code}/webhook`;
await call("PUT", `${URL.results}/cycles/${CYCLE}/departments`, { departments: demoDepartments(hook) });
// Every centre and shift with seated candidates must close its attendance before results can be published.
// The demo does not simulate attendance registers, so each closes with the records it sent (none).
const expected = (await call("GET", `${URL.allocation}/internal/cycles/${CYCLE}/expected-attendance`)).body;
for (const e of expected) await call("POST", `${URL.evaluation}/cycles/${CYCLE}/centres/${e.centreId}/shifts/${e.shift}/close`, { expectedRecords: 0 });
log(`${expected.length} centre-shifts closed their attendance`);
let pub;
await until("results scheduled", async () => {
  pub = await call("POST", `${URL.results}/cycles/${CYCLE}/publications`, { publishAt: new Date(Date.now() + 15_000).toISOString(), reason: "first publication" });
  return pub.status === 201;
});
log(`results revision 1 scheduled for ${pub.body.publishAt} (${pub.body.rows} candidates)`);
console.log("\nDemo candidates to try (cycle, candidate id, date of birth):");
for (const p of people.slice(0, 5)) console.log(`  ${CYCLE}  ${p.id}  ${p.dob}`);
log("done");
