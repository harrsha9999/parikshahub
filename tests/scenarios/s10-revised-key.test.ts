import { random, randomUUID } from "../support/seed.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, serviceDbUrl, URLS, waitFor } from "../support/http.js";

// A hub uploads a whole batch in one request; thousands of sheets can take over a minute on a busy machine.
const UPLOAD_TIMEOUT_MS = 180_000;

/**
 * Scenario 10: "The revised key changes 3 answers and drops 1 question. Every affected sheet is re-scored,
 * normalisation is recomputed, and each candidate can see why their marks changed."
 * Plus: normalisation waits while sheets are in human review (scenario 8's "decide when it must").
 */
const E = process.env.EVALUATION_URL ?? "http://127.0.0.1:3003";
const SIM = URLS.simulators;
const SHEETS = Number(process.env.S10_SHEETS ?? 9000);
let db: pg.Pool;

type Revisions = {
  revisions: Array<{ key_version: number; status: string; blocked_reason: string | null; norm_version: number | null }>;
  normalisations: Array<{ version: number; key_version: number; candidates: number; stats: any }>;
};
const revisions = (cycleId: string) => api<Revisions>("GET", `${E}/cycles/${cycleId}/revisions`).then((r) => r.body);
const revision = (r: Revisions, v: number) => r.revisions.find((x) => x.key_version === v);

async function setterKey(cycleId: string) {
  const shifts: Record<string, { key: string; dropped?: number[] }> = {};
  for (const s of [1, 2, 3]) shifts[String(s)] = { key: (await api("GET", `${SIM}/hub/answer-key?cycleId=${cycleId}&shift=${s}`)).body.key };
  return shifts;
}

beforeAll(() => {
  db = new pg.Pool({ connectionString: serviceDbUrl("evaluation") });
});
afterAll(async () => {
  await db?.end();
});

describe("scenario 10: revised key changes 3 answers and drops 1 question", () => {
  const cycleId = `s10-${randomUUID().slice(0, 8)}`;

  it("re-scores, re-normalises, and explains every change to each candidate", async () => {
    await api("POST", `${E}/cycles/${cycleId}/synthetic-sheets`, { count: SHEETS, seed: 10 }, { timeoutMs: 300_000 });
    const key = await setterKey(cycleId);
    await api("POST", `${E}/cycles/${cycleId}/key-sets`, { kind: "provisional", reason: "provisional key", shifts: key });
    await waitFor(() => revisions(cycleId), (r) => revision(r, 1)?.status === "normalised", "v1 normalised", 300_000);

    // Revised key: shift 1 questions 3, 40, 99 get a different answer; shift 2 question 7 is dropped.
    const flip = (k: string, q: number) => k.slice(0, q - 1) + (k[q - 1] === "A" ? "B" : "A") + k.slice(q);
    const revised = {
      "1": { key: flip(flip(flip(key["1"]!.key, 3), 40), 99) },
      "2": { key: key["2"]!.key, dropped: [7] },
      "3": { key: key["3"]!.key },
    };
    const pub = await api("POST", `${E}/cycles/${cycleId}/key-sets`, { kind: "revised", reason: "objections upheld: 3 answers corrected, Q7 (shift 2) dropped", shifts: revised });
    expect(pub.status).toBe(201);

    const done = await waitFor(() => revisions(cycleId), (r) => revision(r, 2)?.status === "normalised", "v2 normalised", 300_000);
    expect(revision(done, 1)!.status).toBe("superseded");
    const v2 = done.normalisations.find((n) => n.key_version === 2)!;
    expect(v2.candidates).toBe(SHEETS);

    // Every sheet re-scored once against the revised key.
    const counts = await db.query(
      `select count(*)::int as scores, count(distinct sheet_id)::int as sheets from scores where cycle_id = $1 and key_version = 2`,
      [cycleId],
    );
    expect(counts.rows[0]).toEqual({ scores: SHEETS, sheets: SHEETS });

    // The normalised marks follow the brief's formula (recomputed here independently, in floating point).
    const marks = await db.query<{ shift: number; raw_quarters: number; normalised_centi: number }>(
      `select shift, raw_quarters, normalised_centi from normalised_marks where cycle_id = $1 and norm_version = $2`,
      [cycleId, v2.version],
    );
    const raws = marks.rows.map((m) => m.raw_quarters / 4);
    const meanOf = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const sdOf = (xs: number[]) => Math.sqrt(meanOf(xs.map((x) => (x - meanOf(xs)) ** 2)));
    const oMean = meanOf(raws);
    const oSd = sdOf(raws);
    const byShift = new Map([1, 2, 3].map((s) => {
      const xs = marks.rows.filter((m) => m.shift === s).map((m) => m.raw_quarters / 4);
      return [s, { mean: meanOf(xs), sd: sdOf(xs) }];
    }));
    for (const m of marks.rows.slice(0, 500)) {
      const sh = byShift.get(m.shift)!;
      const expected = ((m.raw_quarters / 4 - sh.mean) / sh.sd) * oSd + oMean;
      expect(Math.abs(m.normalised_centi / 100 - expected)).toBeLessThanOrEqual(0.005 + 1e-9);
    }

    // Each candidate can see why. Shift 1: someone whose answer to Q40 matches the new key.
    const newQ40 = revised["1"].key[39]!;
    const s1 = await db.query<{ candidate_id: string }>(
      `select s.candidate_id from sheets s where s.cycle_id = $1 and s.shift = 1 and substr(s.responses, 40, 1) = $2 limit 1`,
      [cycleId, newQ40],
    );
    const why1 = (await api("GET", `${E}/candidates/${s1.rows[0]!.candidate_id}/marks/changes`)).body;
    const q40 = why1.questions.find((q: any) => q.question === 40);
    expect(q40.before.result).toBe("wrong");
    expect(q40.after.result).toBe("correct");
    expect(q40.explanation).toMatch(/Q40: key changed .* -> .*\. You answered .*: wrong \(-0\.25\) -> correct \(\+1\.00\)/);
    expect(why1.questionsChanged).toBeGreaterThanOrEqual(1);
    expect(why1.from.normalisation.normalised).not.toBeNull();

    // Shift 2: question 7 dropped, whatever they marked.
    const s2 = await db.query<{ candidate_id: string }>(`select candidate_id from sheets where cycle_id = $1 and shift = 2 limit 1`, [cycleId]);
    const why2 = (await api("GET", `${E}/candidates/${s2.rows[0]!.candidate_id}/marks/changes`)).body;
    const q7 = why2.questions.find((q: any) => q.question === 7);
    expect(q7.after.result).toMatch(/dropped/);
    expect(q7.explanation).toMatch(/question dropped/);

    // Shift 3: no answer changed, so the raw mark is the same; the normalised mark may still move, and they are told why.
    const s3 = await db.query<{ candidate_id: string }>(`select candidate_id from sheets where cycle_id = $1 and shift = 3 limit 1`, [cycleId]);
    const why3 = (await api("GET", `${E}/candidates/${s3.rows[0]!.candidate_id}/marks/changes`)).body;
    expect(why3.questionsChanged).toBe(0);
    expect(why3.rawChange).toBe(0);
    expect(why3.note).toMatch(/averages/);

    const { body: inv } = await api<any[]>("GET", `${E}/internal/invariants?cycle=${cycleId}`);
    for (const r of inv) expect(r.ok, `${r.name}: ${r.detail}`).toBe(true);
  }, 600_000);
});

describe("normalisation waits for sheets in human review", () => {
  const cycleId = `s10b-${randomUUID().slice(0, 8)}`;

  it("stays blocked, with the reason, until the last reviewed sheet is in", async () => {
    await api("POST", `${E}/cycles/${cycleId}/key-sets`, { kind: "provisional", reason: "provisional key", shifts: await setterKey(cycleId) });
    const people = Array.from({ length: 30 }, (_, i) => ({ candidateId: randomUUID(), shift: (i % 3) + 1 }));
    await api("POST", `${SIM}/hub/batches`, { cycleId, hubId: "HUB-10", batchId: `${cycleId}-B1`, candidates: people, illegible: 3 });
    await api("POST", `${SIM}/hub/batches/${cycleId}-B1/upload`, {}, { timeoutMs: UPLOAD_TIMEOUT_MS });

    // Before any sheet is read it is blocked for that reason ("no answer sheets read yet"); wait for the review one.
    const blocked = await waitFor(
      () => revisions(cycleId),
      (r) => revision(r, 1)?.status === "blocked" && /3 sheet\(s\) in human review/.test(revision(r, 1)?.blocked_reason ?? ""),
      "blocked waiting for human review",
      60_000,
    );
    expect(revision(blocked, 1)!.blocked_reason).toMatch(/3 sheet\(s\) in human review/);
    expect(blocked.normalisations).toHaveLength(0);

    const truth = new Map((await api<any[]>("GET", `${SIM}/hub/batches/${cycleId}-B1/truth`)).body.map((t) => [t.sha256, t.responses]));
    for (;;) {
      const claim = await api("POST", `${E}/cycles/${cycleId}/review/claim`, { reviewer: "rev" });
      if (claim.status === 204) break;
      await api("POST", `${E}/review/${claim.body.id}`, { reviewer: "rev", responses: truth.get(claim.body.sha256) });
    }
    const done = await waitFor(() => revisions(cycleId), (r) => revision(r, 1)?.status === "normalised", "normalised", 60_000);
    expect(done.normalisations[0]!.candidates).toBe(30);
  }, 180_000);
});
