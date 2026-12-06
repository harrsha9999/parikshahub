import { random, randomUUID } from "../support/seed.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scoreSheet } from "../../services/evaluation/src/scoring.js";
import { containerName, killContainer, startContainer } from "../support/docker.js";
import { api, serviceDbUrl, URLS, waitFor } from "../support/http.js";

// A hub uploads a whole batch in one request; thousands of sheets can take over a minute on a busy machine.
const UPLOAD_TIMEOUT_MS = 180_000;

/**
 * Scenarios 7, 8, 11, 15, 16: answer sheet upload, review, scoring and attendance, against the live stack.
 * Sizes: S8_ILLEGIBLE (default 300 of 1,000 sheets), S11_SHEETS (default 50,000; the brief says 3 lakh).
 */
const E = process.env.EVALUATION_URL ?? "http://127.0.0.1:3003";
const SIM = URLS.simulators;
const ILLEGIBLE = Number(process.env.S8_ILLEGIBLE ?? 300);
const S11_SHEETS = Number(process.env.S11_SHEETS ?? 50_000);
let db: pg.Pool;

type Progress = { sheets: Record<string, number>; keySets: Array<{ version: number; scored: number; current: boolean }>; receipts: any; reviewOpen: number };
const progress = (cycleId: string) => api<Progress>("GET", `${E}/cycles/${cycleId}/progress`).then((r) => r.body);
const scoredFor = (p: Progress, v: number) => p.keySets.find((k) => k.version === v)?.scored ?? 0;
const candidates = (n: number) => Array.from({ length: n }, (_, i) => ({ candidateId: randomUUID(), shift: (i % 3) + 1 }));

/** The question setters' key (from the simulator), published as the provisional key. */
async function publishProvisionalKey(cycleId: string) {
  const shifts: Record<string, { key: string }> = {};
  for (const s of [1, 2, 3]) shifts[String(s)] = { key: (await api("GET", `${SIM}/hub/answer-key?cycleId=${cycleId}&shift=${s}`)).body.key };
  const res = await api("POST", `${E}/cycles/${cycleId}/key-sets`, { kind: "provisional", reason: "provisional key", shifts });
  expect(res.status).toBe(201);
  return shifts;
}

async function invariantsOk(cycleId: string) {
  const { body } = await api<Array<{ ok: boolean; name: string; detail: string }>>("GET", `${E}/internal/invariants?cycle=${cycleId}`);
  for (const inv of body) expect(inv.ok, `${inv.name}: ${inv.detail}`).toBe(true);
  return body;
}

beforeAll(() => {
  db = new pg.Pool({ connectionString: serviceDbUrl("evaluation") });
});
afterAll(async () => {
  await startContainer(containerName("scorer", 1)).catch(() => undefined);
  await db?.end();
});

describe("scenario 7: a broken upload resumes; another hub uploads the same batch twice", () => {
  const cycleId = `s07-${randomUUID().slice(0, 8)}`;

  it("ends with exactly one sheet per scan, each scored once", async () => {
    const key = await publishProvisionalKey(cycleId);
    const people = candidates(600);
    await api("POST", `${SIM}/hub/batches`, { cycleId, hubId: "HUB-07", batchId: `${cycleId}-B1`, candidates: people });

    // The network fails after 250 sheets.
    const first = await api("POST", `${SIM}/hub/batches/${cycleId}-B1/upload`, { breakAfter: 250 }, { timeoutMs: UPLOAD_TIMEOUT_MS });
    expect(first.body).toMatchObject({ sent: 250, broke: true });
    const early = await api("POST", `${E}/hubs/HUB-07/batches/${cycleId}-B1/complete`);
    expect(early.status).toBe(409);
    expect(early.body.missing).toHaveLength(350);

    // The hub reconnects and resumes: only the 350 missing sheets are sent.
    const resumed = await api("POST", `${SIM}/hub/batches/${cycleId}-B1/upload`, {}, { timeoutMs: UPLOAD_TIMEOUT_MS });
    expect(resumed.body).toMatchObject({ sent: 350, skippedAlreadyThere: 250, broke: false });
    expect(resumed.body.complete.complete).toBe(true);

    // Another hub uploads the very same batch, and then does it again.
    for (const attempt of [1, 2]) {
      const copy = await api("POST", `${SIM}/hub/batches/${cycleId}-B1/upload`, { asHubId: "HUB-11", asBatchId: `${cycleId}-B1-copy` }, { timeoutMs: UPLOAD_TIMEOUT_MS });
      expect(copy.body).toMatchObject({ sent: 0, broke: false });
      expect(copy.body.skippedAlreadyThere).toBe(attempt === 1 ? 600 : 600);
    }

    const done = await waitFor(() => progress(cycleId), (p) => scoredFor(p, 1) === 600, "all 600 scored", 120_000);
    expect(done.sheets).toEqual({ read: 600 });
    expect(Number(done.receipts.sheets_received)).toBe(600);
    expect(Number(done.receipts.duplicate_receipts)).toBe(600);
    const { rows } = await db.query(`select count(*)::int as sheets from sheets where cycle_id = $1`, [cycleId]);
    expect(rows[0].sheets).toBe(600);

    // Marks are right: recompute a few by hand from what is really on the sheet and the key.
    const truth = (await api<any[]>("GET", `${SIM}/hub/batches/${cycleId}-B1/truth`)).body;
    for (const t of truth.slice(0, 10)) {
      const marks = (await api<any[]>("GET", `${E}/candidates/${t.candidateId}/marks`)).body;
      const expected = scoreSheet(t.responses, [...key[String(t.shift)]!.key].map((a) => ({ accepted: a, dropped: false })));
      expect(marks[0].outcome).toBe(expected.outcome);
      expect(Number(marks[0].raw)).toBe(expected.rawQuarters / 4);
      expect(marks[0].sheet_sha256).toBe(t.sha256); // invariant 5: the mark names its sheet image
    }
    await invariantsOk(cycleId);
  }, 300_000);
});

describe(`scenarios 8 and 16: ${ILLEGIBLE} unreadable sheets and corrupt files`, () => {
  const cycleId = `s08-${randomUUID().slice(0, 8)}`;

  it("scores the rest without waiting, quarantines and reports corrupt files, and people clear the review queue", async () => {
    await publishProvisionalKey(cycleId);
    const people = candidates(1000);
    const batchId = `${cycleId}-B1`;
    await api("POST", `${SIM}/hub/batches`, { cycleId, hubId: "HUB-08", batchId, candidates: people, illegible: ILLEGIBLE, corrupt: 2 });
    const up = await api("POST", `${SIM}/hub/batches/${batchId}/upload`, {}, { timeoutMs: UPLOAD_TIMEOUT_MS });
    expect(up.body.complete.complete).toBe(true);

    // Scoring of readable sheets does not wait for the review queue.
    const readable = 1000 - ILLEGIBLE - 2;
    const p = await waitFor(() => progress(cycleId), (x) => scoredFor(x, 1) === readable, "readable sheets scored", 120_000);
    expect(p.sheets).toEqual({ read: readable, needs_review: ILLEGIBLE, quarantined: 2 });
    expect(p.reviewOpen).toBe(ILLEGIBLE);

    // Someone is told: alerts list and alert events (sheet.quarantined in the outbox, published to the broker).
    const alerts = (await api<any[]>("GET", `${E}/cycles/${cycleId}/alerts`)).body;
    expect(alerts).toHaveLength(2);
    expect(alerts[0].problem).toMatch(/checksum|marker|unreadable|lengths|characters/);
    const events = await db.query(
      `select count(*)::int as n from outbox where routing_key = 'sheet.quarantined' and envelope->>'cycleId' = $1`,
      [cycleId],
    );
    expect(events.rows[0].n).toBe(2);

    // Three reviewers work through the queue at once; nobody is given the same sheet.
    const truth = new Map((await api<any[]>("GET", `${SIM}/hub/batches/${batchId}/truth`)).body.map((t) => [t.sha256, t.responses]));
    const handled: string[] = [];
    await Promise.all(
      ["rev-a", "rev-b", "rev-c"].map(async (reviewer) => {
        for (;;) {
          const claim = await api("POST", `${E}/cycles/${cycleId}/review/claim`, { reviewer });
          if (claim.status === 204) return;
          handled.push(claim.body.id);
          const done = await api("POST", `${E}/review/${claim.body.id}`, { reviewer, responses: truth.get(claim.body.sha256) });
          expect(done.status).toBe(200);
        }
      }),
    );
    expect(handled).toHaveLength(ILLEGIBLE);
    expect(new Set(handled).size).toBe(ILLEGIBLE);

    const after = await waitFor(() => progress(cycleId), (x) => scoredFor(x, 1) === 1000 - 2, "reviewed sheets scored", 120_000);
    expect(after.sheets).toEqual({ read: 998, quarantined: 2 });
    expect(after.reviewOpen).toBe(0);
    await invariantsOk(cycleId);
  }, 300_000);
});

describe("scenario 15: attendance arrives hours late and out of order", () => {
  const cycleId = `s15-${randomUUID().slice(0, 8)}`;

  it("flags sheets of absent candidates, ignores older records that arrive later", async () => {
    await publishProvisionalKey(cycleId);
    const [a, b, c, d, e] = candidates(5).map((x) => ({ ...x, shift: 1 }));
    const send = (records: Array<{ candidateId: string; status: string; recordedAt: string }>) =>
      api("POST", `${E}/cycles/${cycleId}/attendance`, { centreId: "C-OFFLINE", records: records.map((r) => ({ ...r, shift: 1 })) }).then((r) => r.body);

    // A: marked absent before the sheet arrives.  D: present now, corrected to absent later.
    await send([
      { candidateId: a!.candidateId, status: "absent", recordedAt: "2027-02-20T04:40:00Z" },
      { candidateId: d!.candidateId, status: "present", recordedAt: "2027-02-20T04:00:00Z" },
    ]);
    await api("POST", `${SIM}/hub/batches`, { cycleId, hubId: "HUB-15", batchId: `${cycleId}-B1`, candidates: [a, b, c, d, e] });
    await api("POST", `${SIM}/hub/batches/${cycleId}-B1/upload`, {}, { timeoutMs: UPLOAD_TIMEOUT_MS });
    await waitFor(() => progress(cycleId), (p) => scoredFor(p, 1) === 4 && p.sheets.flagged_absent === 1, "4 scored, A flagged", 60_000);

    // Hours later the offline centre's records arrive, out of order:
    //   B absent (after B's sheet was already scored); C present at 04:45 arrives BEFORE C absent at 04:30;
    //   D's correction to absent at 05:10.
    const r1 = await send([
      { candidateId: c!.candidateId, status: "present", recordedAt: "2027-02-20T04:45:00Z" },
      { candidateId: b!.candidateId, status: "absent", recordedAt: "2027-02-20T04:35:00Z" },
    ]);
    const r2 = await send([
      { candidateId: c!.candidateId, status: "absent", recordedAt: "2027-02-20T04:30:00Z" },
      { candidateId: d!.candidateId, status: "absent", recordedAt: "2027-02-20T05:10:00Z" },
    ]);
    expect(r1.applied).toBe(2);
    expect(r2.ignoredOlder).toBe(1); // C's older "absent" changed nothing

    const statuses = await db.query<{ candidate_id: string; status: string }>(
      `select candidate_id, status from sheets where cycle_id = $1`,
      [cycleId],
    );
    const status = new Map(statuses.rows.map((r) => [r.candidate_id, r.status]));
    expect(status.get(a!.candidateId)).toBe("flagged_absent");
    expect(status.get(b!.candidateId)).toBe("flagged_absent");
    expect(status.get(c!.candidateId)).toBe("read");
    expect(status.get(d!.candidateId)).toBe("flagged_absent");
    expect(status.get(e!.candidateId)).toBe("read");
    await invariantsOk(cycleId);
  }, 120_000);
});

describe(`scenario 11: a scoring worker crashes halfway through re-scoring ${S11_SHEETS.toLocaleString("en-IN")} sheets`, () => {
  const cycleId = `s11-${randomUUID().slice(0, 8)}`;

  it("re-scores every sheet exactly once", async () => {
    await api("POST", `${E}/cycles/${cycleId}/synthetic-sheets`, { count: S11_SHEETS, seed: 11 }, { timeoutMs: 600_000 });
    const key = await publishProvisionalKey(cycleId);
    await waitFor(() => progress(cycleId), (p) => scoredFor(p, 1) === S11_SHEETS, "first scoring", 900_000);

    // Revised key: 3 answers changed in shift 1, question 7 of shift 2 dropped.
    const flip = (k: string, q: number) => k.slice(0, q - 1) + (k[q - 1] === "A" ? "B" : "A") + k.slice(q);
    const revised = {
      "1": { key: flip(flip(flip(key["1"]!.key, 3), 40), 99) },
      "2": { key: key["2"]!.key, dropped: [7] },
      "3": { key: key["3"]!.key },
    };
    const pub = await api("POST", `${E}/cycles/${cycleId}/key-sets`, { kind: "revised", reason: "3 answers corrected, Q7 of shift 2 dropped", shifts: revised });
    expect(pub.body).toMatchObject({ version: 2, sheets: S11_SHEETS });

    // Kill one scorer once about 30% is re-scored.
    await waitFor(() => progress(cycleId), (p) => scoredFor(p, 2) >= S11_SHEETS * 0.3, "30% re-scored", 900_000);
    await killContainer(containerName("scorer", 1));
    const atKill = scoredFor(await progress(cycleId), 2);
    expect(atKill).toBeLessThan(S11_SHEETS);

    await waitFor(() => progress(cycleId), (p) => scoredFor(p, 2) === S11_SHEETS, "re-scoring finished", 900_000);
    await startContainer(containerName("scorer", 1));

    const { rows } = await db.query(
      `select count(*)::int as scores, count(distinct sheet_id)::int as sheets,
              count(*) filter (where shift = 2 and substr(outcome, 7, 1) <> 'D')::int as shift2_not_dropped
         from scores where cycle_id = $1 and key_version = 2`,
      [cycleId],
    );
    expect(rows[0]).toEqual({ scores: S11_SHEETS, sheets: S11_SHEETS, shift2_not_dropped: 0 });
    console.log(`scenario 11: killed at ${atKill} of ${S11_SHEETS}; finished with ${rows[0].scores} scores, none twice`);
    await invariantsOk(cycleId);
  }, 1_800_000);
});
