import { random, randomUUID } from "../support/seed.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerName, isRunning, startContainer, stopContainer } from "../support/docker.js";
import { api, serviceDbUrl, URLS, waitFor, approveWaivers } from "../support/http.js";

/**
 * Scenario 12: results go live at the announced minute, for everyone at once; lookups keep working at peak with the
 *              scoring services stopped.
 * Scenario 14 (first half): after publication one shift's normalisation is found wrong; a corrected revision is
 *              published, ranks change, candidates and affected departments can see it. (Webhook delivery to
 *              departments, including one that is down for a day, is tested with notifications.)
 * Scenario 18: the merit list is deleted, rebuilt from the system's own history, and matches the published one.
 */
const R = URLS.registration;
const E = process.env.EVALUATION_URL ?? "http://127.0.0.1:3003";
const RES = process.env.RESULTS_URL ?? "http://127.0.0.1:3004";
const PUB = process.env.PUBLIC_READ_URL ?? "http://127.0.0.1:3005";
const SIM = URLS.simulators;
const REGISTERED = 300;
const EXTRA = 2700;
const cycleId = `s12-${randomUUID().slice(0, 8)}`;
let resultsDb: pg.Pool;
let people: Array<{ id: string; dob: string; shift: number }> = [];

const SCORING_AND_RESULTS = [
  ["evaluation", 1], ["evaluation-coordinator", 1], ["evaluation-ingest", 1], ["scorer", 1], ["scorer", 2],
  ["results", 1], ["results-events", 1], ["results-publisher", 1],
] as const;

async function inParallel<T, R>(items: T[], width: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += width) out.push(...(await Promise.all(items.slice(i, i + width).map(fn))));
  return out;
}
const revisionsOf = () => api<any>("GET", `${E}/cycles/${cycleId}/revisions`).then((r) => r.body);
const lookup = (p: { id: string; dob: string }) => api("GET", `${PUB}/results/${cycleId}/${p.id}?dob=${p.dob}`);

beforeAll(async () => {
  resultsDb = new pg.Pool({ connectionString: serviceDbUrl("results"), max: 3 });
  await api("POST", `${R}/cycles`, { id: cycleId, name: "Scenario 12" });
  people = await inParallel(Array.from({ length: REGISTERED }, (_, i) => i), 50, async (i) => {
    const dob = `19${90 + (i % 10)}-0${1 + (i % 9)}-1${i % 10}`;
    const r = await api("POST", `${R}/cycles/${cycleId}/applicants`, {
      fullName: `Result Candidate ${i}`, dateOfBirth: dob, phone: `8${String(100000000 + i).slice(-9)}`,
      districtPrefs: ["D01", "D02", "D03"], feeWaiver: true,
    });
    return { id: r.body.applicantId as string, dob, shift: (i % 3) + 1 };
  });
  await approveWaivers(cycleId);
  // Results learns each date of birth from registration's events.
  await waitFor(
    () => resultsDb.query(`select count(*)::int as n from candidate_facts where cycle_id = $1`, [cycleId]).then((r) => r.rows[0].n),
    (n) => n === REGISTERED, "results knows every date of birth", 60_000,
  );
  const shifts: Record<string, { key: string }> = {};
  for (const s of [1, 2, 3]) shifts[String(s)] = { key: (await api("GET", `${SIM}/hub/answer-key?cycleId=${cycleId}&shift=${s}`)).body.key };
  await api("POST", `${E}/cycles/${cycleId}/synthetic-sheets/for`, { candidates: people.map((p) => ({ candidateId: p.id, shift: p.shift })), seed: 12 });
  await api("POST", `${E}/cycles/${cycleId}/synthetic-sheets`, { count: EXTRA, seed: 13 });
  await api("POST", `${E}/cycles/${cycleId}/key-sets`, { kind: "revised", reason: "final key for this test", shifts });
  await waitFor(revisionsOf, (r) => r.revisions[0]?.status === "normalised", "marks normalised", 120_000);
  await api("PUT", `${RES}/cycles/${cycleId}/departments`, {
    departments: [
      { code: "REV", name: "Revenue Department", posts: 50 },
      { code: "PWD", name: "Public Works Department", posts: 30 },
      { code: "EDU", name: "School Education", posts: 20 },
    ],
  });
}, 300_000);

afterAll(async () => {
  for (const [s, i] of SCORING_AND_RESULTS) await startContainer(containerName(s, i)).catch(() => undefined);
  await resultsDb?.end();
});

describe("scenario 12: results go live at the announced minute, with scoring stopped", () => {
  it("shows nothing before the minute, everything at the minute, and keeps answering with scoring and results down", async () => {
    const publishAt = new Date(Date.now() + 12_000);
    const sched = await api("POST", `${RES}/cycles/${cycleId}/publications`, { publishAt: publishAt.toISOString(), reason: "first publication" });
    expect(sched.status).toBe(201);
    expect(sched.body.rows).toBe(REGISTERED + EXTRA);

    // Loaded into the read model before the minute; nobody can see it yet.
    await waitFor(() => api("GET", `${PUB}/results/${cycleId}`).then((r) => r.body), (b) => b.nextPublicationAt !== null, "read model loaded", 60_000);
    const early = await lookup(people[0]!);
    expect(early.status).toBe(404);
    expect(early.body).toEqual({ status: "not_published", publishAt: publishAt.toISOString() });

    // Stop scoring and the whole results service (gracefully, as an operator would).
    for (const [s, i] of SCORING_AND_RESULTS) await stopContainer(containerName(s, i));
    for (const [s, i] of SCORING_AND_RESULTS) expect(await isRunning(containerName(s, i))).toBe(false);

    // At the minute: everyone at once.
    while (Date.now() < publishAt.getTime()) await new Promise((r) => setTimeout(r, 50));
    let firstOk = 0;
    while (!firstOk) {
      if ((await lookup(people[0]!)).status === 200) firstOk = Date.now();
      else await new Promise((r) => setTimeout(r, 20));
    }
    expect(firstOk - publishAt.getTime()).toBeLessThan(1500);

    // Peak: 3,000 lookups, 100 at a time, all answered from the read model.
    const results = await inParallel(Array.from({ length: 3000 }, (_, i) => people[i % REGISTERED]!), 100, lookup);
    expect(results.every((r) => r.status === 200)).toBe(true);
    const ms = results.map((r) => r.ms).sort((a, b) => a - b);
    console.log(`scenario 12: first result ${firstOk - publishAt.getTime()} ms after the minute; 3000 lookups p50 ${ms[1500]} ms, p95 ${ms[2850]} ms`);

    const mine = (await lookup(people[5]!)).body;
    expect(mine).toMatchObject({ revision: 1, cycleId });
    expect(typeof mine.rank).toBe("number");
    // Privacy: a wrong date of birth gets the same answer as an unknown candidate.
    expect((await api("GET", `${PUB}/results/${cycleId}/${people[5]!.id}?dob=1900-01-01`)).status).toBe(404);
    expect((await api("GET", `${PUB}/results/${cycleId}/${randomUUID()}?dob=1999-01-01`)).status).toBe(404);

    for (const [s, i] of SCORING_AND_RESULTS) await startContainer(containerName(s, i));
    await waitFor(() => api("GET", `${RES}/health`).catch(() => ({ status: 0 })), (r) => r.status === 200, "results back", 60_000);
    await waitFor(() => api("GET", `${RES}/cycles/${cycleId}/revisions`).then((r) => r.body), (r: any[]) => r[0]?.status === "published", "publisher caught up", 60_000);
    const { body: inv } = await api<any[]>("GET", `${RES}/internal/invariants?cycle=${cycleId}`);
    for (const r of inv) expect(r.ok, `${r.name}: ${r.detail}`).toBe(true);
  }, 300_000);
});

describe("scenario 14 (first half): a corrected revision after publication", () => {
  it("publishes revision 2 with a reason; ranks change; candidates see what changed and why", async () => {
    // Shift 2's normalisation was wrong: 30 of its candidates were absent, but attendance arrived only now.
    const absent = people.filter((p) => p.shift === 2).slice(0, 30);
    const att = await api("POST", `${E}/cycles/${cycleId}/attendance`, {
      centreId: "C-LATE",
      records: absent.map((p) => ({ candidateId: p.id, shift: 2, status: "absent", recordedAt: "2027-02-20T05:00:00Z" })),
    });
    expect(att.body.sheetsChanged).toBe(30);
    await api("POST", `${E}/cycles/${cycleId}/centres/C-LATE/shifts/2/close`, { expectedRecords: 30 });
    await waitFor(revisionsOf, (r) => r.normalisations.length === 2 && r.revisions[0].status === "normalised", "re-normalised", 120_000);

    const publishAt = new Date(Date.now() + 8_000);
    const reason = "Shift 2 normalisation corrected: 30 absent candidates had been counted in its statistics";
    const sched = await api("POST", `${RES}/cycles/${cycleId}/publications`, { publishAt: publishAt.toISOString(), reason });
    expect(sched.status).toBe(201);
    expect(sched.body.revision).toBe(2);
    expect(sched.body.changed).toBeGreaterThan(30);

    await waitFor(() => api("GET", `${RES}/cycles/${cycleId}/revisions`).then((r) => r.body), (r: any[]) => r[1]?.status === "published", "revision 2 live", 60_000);
    const changes = (await api<any[]>("GET", `${RES}/cycles/${cycleId}/revisions/2/changes`)).body;
    const gone = changes.filter((c) => c.after === null);
    expect(gone).toHaveLength(30); // the absent candidates leave the list
    expect(changes.some((c) => c.before && c.after && c.before.rank !== c.after.rank)).toBe(true);

    // A candidate whose rank moved sees revision 2, its reason, and before/after.
    const moved = changes.find((c) => c.before && c.after && people.some((p) => p.id === c.candidate_id));
    const p = people.find((x) => x.id === moved.candidate_id)!;
    const seen = (await lookup(p)).body;
    expect(seen.revision).toBe(2);
    expect(seen.changes.at(-1)).toMatchObject({ revision: 2, reason });

    // The departments affected are named in the published event (webhook delivery comes with notifications).
    const event = await resultsDb.query(
      `select envelope->'data' as data from outbox where routing_key = 'results.revision_published' and envelope->>'cycleId' = $1 order by seq desc limit 1`,
      [cycleId],
    );
    expect(event.rows[0].data.revision).toBe(2);
    expect(event.rows[0].data.affectedDepartments.length).toBeGreaterThan(0);
  }, 300_000);
});

describe("scenario 18: the merit list is deleted and rebuilt from history", () => {
  it("rebuilds revision 2 exactly, and the read model rebuilds too", async () => {
    const before = (await api<any[]>("GET", `${RES}/cycles/${cycleId}/revisions`)).body[1];
    const del = await api("DELETE", `${RES}/cycles/${cycleId}/revisions/2/rows`);
    expect(del.status).toBe(200);
    const empty = await resultsDb.query(`select count(*)::int as n from revision_rows where cycle_id = $1 and revision = 2`, [cycleId]);
    expect(empty.rows[0].n).toBe(0);
    // Candidates are unaffected meanwhile: they read the read model.
    expect((await lookup(people[0]!)).status).toBe(200);

    const rebuilt = await api("POST", `${RES}/cycles/${cycleId}/revisions/2/rebuild`);
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.body).toMatchObject({ matches: true, hash: before.hash, rows: before.rows });

    // The read model itself can be wiped and rebuilt from results' history.
    const pr = await api("POST", `${PUB}/internal/rebuild/${cycleId}`);
    expect(pr.body).toEqual({ cycleId, revisions: 2 });
    expect((await lookup(people[0]!)).body.revision).toBe(2);
    const { body: inv } = await api<any[]>("GET", `${RES}/internal/invariants?cycle=${cycleId}`);
    for (const r of inv) expect(r.ok, `${r.name}: ${r.detail}`).toBe(true);
  }, 300_000);
});
