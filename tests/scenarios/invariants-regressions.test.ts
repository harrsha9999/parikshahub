/**
 * Cases found by an adversarial review that the 18 scenarios did not cover, plus invariant 4 under random sequences
 * of upload actions. All run against the live services.
 */
import { createHash } from "node:crypto";
import { random, randomUUID } from "../support/seed.js";
import fc from "fast-check";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeSheet } from "@ph/contracts";
import { containerName, startContainer, stopContainer } from "../support/docker.js";
import { allocatedCycle, api, serviceDbUrl, waitFor } from "../support/http.js";

const E = process.env.EVALUATION_URL ?? "http://127.0.0.1:3003";
const RES = process.env.RESULTS_URL ?? "http://127.0.0.1:3004";
const PUB = process.env.PUBLIC_READ_URL ?? "http://127.0.0.1:3005";
const SIM = process.env.SIMULATORS_URL ?? "http://127.0.0.1:4000";
const ALLOC = process.env.ALLOCATION_URL ?? "http://127.0.0.1:3002";
const NOTIFY = process.env.NOTIFICATION_URL ?? "http://127.0.0.1:3006";
const GATEWAY = process.env.GATEWAY_URL ?? "http://127.0.0.1:8080";
import { SEED } from "../support/seed.js";

let evaluation: pg.Pool;
let notification: pg.Pool;
beforeAll(() => {
  evaluation = new pg.Pool({ connectionString: serviceDbUrl("evaluation"), max: 3 });
  notification = new pg.Pool({ connectionString: serviceDbUrl("notification"), max: 2 });
});
afterAll(async () => {
  await evaluation.end();
  await notification.end();
});

const newCycle = (tag: string) => `reg-${tag}-${randomUUID().slice(0, 8)}`;
const gate = (cycleId: string) => api("GET", `${E}/internal/cycles/${cycleId}/publication-readiness`).then((r) => r.body);
const shiftKeys = async (cycleId: string) => {
  const shifts: Record<string, { key: string }> = {};
  for (const s of [1, 2, 3]) shifts[String(s)] = { key: (await api("GET", `${SIM}/hub/answer-key?cycleId=${cycleId}&shift=${s}`)).body.key };
  return shifts;
};
const publishKey = async (cycleId: string, kind: "provisional" | "revised") =>
  api("POST", `${E}/cycles/${cycleId}/key-sets`, { kind, reason: `${kind} key`, shifts: await shiftKeys(cycleId) });
const normalised = (cycleId: string, version: number) =>
  waitFor(
    () => api("GET", `${E}/cycles/${cycleId}/revisions`).then((r) => r.body),
    (b: any) => b.revisions.some((r: any) => r.key_version === version && r.status === "normalised"),
    "normalised",
  );

function sheet(cycleId: string, candidateId: string) {
  const bytes = encodeSheet(
    { cycleId, candidateId, shift: 1, hubId: "HUB-01", scannedAt: "2027-02-20T06:00:00Z", legible: true },
    "ABCD-".repeat(30),
  );
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}
const announce = (cycleId: string, hub: string, batch: string, sheets: Array<{ sha256: string; bytes: Buffer }>) =>
  api("PUT", `${E}/hubs/${hub}/batches/${batch}`, {
    cycleId,
    sheets: sheets.map((s, i) => ({ sheetRef: `S${i}`, sha256: s.sha256, sizeBytes: s.bytes.length })),
  });
const upload = (hub: string, batch: string, i: number, bytes: Buffer) =>
  api("PUT", `${E}/hubs/${hub}/batches/${batch}/sheets/S${i}`, bytes, { contentType: "application/octet-stream" });

describe("invariant 6: the publication gate", () => {
  it("refuses a provisional key, and opens for the revised (final) key", async () => {
    const cycleId = newCycle("key");
    await api("POST", `${E}/cycles/${cycleId}/synthetic-sheets`, { count: 60, seed: SEED });
    await publishKey(cycleId, "provisional");
    await normalised(cycleId, 1);
    expect((await gate(cycleId)).blockers.join()).toMatch(/provisional/);
    await publishKey(cycleId, "revised");
    await normalised(cycleId, 2);
    expect(await gate(cycleId)).toMatchObject({ ready: true, keyKind: "revised" });
  });

  it("stays closed while an announced sheet has not arrived, or a centre has sent none of its attendance", async () => {
    const cycleId = newCycle("gate");
    const batch = `${cycleId}-B`;
    const sheets = [sheet(cycleId, randomUUID()), sheet(cycleId, randomUUID())];
    await announce(cycleId, "HUB-01", batch, sheets);
    await upload("HUB-01", batch, 0, sheets[0]!.bytes);
    await api("POST", `${E}/cycles/${cycleId}/centres/C-1/shifts/1/close`, { expectedRecords: 10 });
    const blockers = (await gate(cycleId)).blockers.join(" | ");
    expect(blockers).toMatch(/1 sheet\(s\) announced by HUB-01 .* have not arrived/);
    expect(blockers).toMatch(/centre C-1 shift 1 sent 0 of 10/);
    await upload("HUB-01", batch, 1, sheets[1]!.bytes);
    expect((await gate(cycleId)).blockers.join()).not.toMatch(/have not arrived/);
  });
});

describe("invariant 6: every centre where candidates were seated must report attendance", () => {
  it("holds publication while a seated centre has sent nothing, and opens once all have closed", async () => {
    const cycleId = newCycle("centres");
    await allocatedCycle(cycleId, 300, 61);
    const silent = (b: any) => b.blockers.find((x: string) => x.includes("have not reported attendance"));
    const before = await gate(cycleId);
    expect(silent(before)).toBeTruthy();
    const expected = (await api("GET", `${ALLOC}/internal/cycles/${cycleId}/expected-attendance`)).body as Array<{ centreId: string; shift: number }>;
    expect(expected.length).toBeGreaterThan(0);
    for (const e of expected.slice(1)) await api("POST", `${E}/cycles/${cycleId}/centres/${e.centreId}/shifts/${e.shift}/close`, { expectedRecords: 0 });
    expect(silent(await gate(cycleId))).toContain("1 centre-shift(s)");
    const last = expected[0]!;
    await api("POST", `${E}/cycles/${cycleId}/centres/${last.centreId}/shifts/${last.shift}/close`, { expectedRecords: 0 });
    expect(silent(await gate(cycleId))).toBeUndefined();
  }, 300_000);
});

describe("invariant 10: a result needs its date of birth", () => {
  it("never shows a row that has no date of birth, with or without one in the request", async () => {
    const cycleId = newCycle("dob");
    await api("POST", `${E}/cycles/${cycleId}/synthetic-sheets`, { count: 30, seed: SEED });
    await publishKey(cycleId, "revised");
    await normalised(cycleId, 1);
    await waitFor(
      () => api("POST", `${RES}/cycles/${cycleId}/publications`, { publishAt: new Date(Date.now() + 3000).toISOString(), reason: "first publication" }),
      (r) => r.status === 201,
      "scheduled",
    );
    await waitFor(() => api("GET", `${PUB}/results/${cycleId}`).then((r) => r.body), (b: any) => b.visibleRevision === 1, "visible");
    const rows = (await api("GET", `${RES}/internal/cycles/${cycleId}/revisions/1/rows?limit=1`)).body;
    for (const query of ["", "?dob=2000-01-01"]) {
      const res = await api("GET", `${PUB}/results/${cycleId}/${rows[0].candidate_id}${query}`);
      expect(res.status).toBe(404);
      expect(res.body.status).toBe("no_result");
    }
  });
});

describe("invariant 7: two publications requested at the same moment", () => {
  it("creates exactly one new revision; the other request is refused", async () => {
    const cycleId = newCycle("race");
    await api("POST", `${E}/cycles/${cycleId}/synthetic-sheets`, { count: 40, seed: SEED });
    await publishKey(cycleId, "revised");
    await normalised(cycleId, 1);
    const publishAt = new Date(Date.now() + 60_000).toISOString();
    const both = await Promise.all(
      [0, 1].map(() => api("POST", `${RES}/cycles/${cycleId}/publications`, { publishAt, reason: "first publication" })),
    );
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const revs = (await api("GET", `${RES}/cycles/${cycleId}/revisions`)).body;
    expect(revs).toHaveLength(1);
  });
});

describe("invariant 4 under random sequences of upload actions", () => {
  it("no sheet is lost or stored twice, whatever order hubs announce, upload, repeat and damage (seeded)", async () => {
    const action = fc.record({
      hub: fc.constantFrom(0, 1),
      sheet: fc.nat(3),
      kind: fc.constantFrom("upload", "upload", "upload", "damaged", "reannounce"),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 3, maxLength: 20 }), async (actions) => {
        const cycleId = newCycle("rnd");
        const sheets = Array.from({ length: 4 }, () => sheet(cycleId, randomUUID()));
        const hubs = ["HUB-01", "HUB-02"];
        const batches = hubs.map((h) => `${cycleId}-${h}`);
        for (const [i, h] of hubs.entries()) expect((await announce(cycleId, h, batches[i]!, sheets)).status).toBe(200);
        const arrived = new Set<number>();
        for (const a of actions) {
          const hub = hubs[a.hub]!;
          const batch = batches[a.hub]!;
          if (a.kind === "reannounce") expect((await announce(cycleId, hub, batch, sheets)).status).toBe(200);
          else if (a.kind === "damaged") {
            const res = await upload(hub, batch, a.sheet, sheets[a.sheet]!.bytes.subarray(0, 40));
            expect([200, 422]).toContain(res.status); // 200 only if that line had already arrived intact
          } else {
            expect((await upload(hub, batch, a.sheet, sheets[a.sheet]!.bytes)).status).toBe(200);
            arrived.add(a.sheet);
          }
        }
        const stored = await evaluation.query(`select sha256 from sheets where cycle_id = $1`, [cycleId]);
        expect(stored.rows.map((r) => r.sha256).sort()).toEqual([...arrived].map((i) => sheets[i]!.sha256).sort());
        if (arrived.size === 0) return;
        await publishKey(cycleId, "provisional");
        await waitFor(
          () => evaluation.query(`select count(*)::int as n, count(distinct sheet_id)::int as d from scores where cycle_id = $1`, [cycleId]).then((r) => r.rows[0]),
          (r) => r.n === arrived.size && r.d === arrived.size,
          "every arrived sheet scored exactly once",
        );
      }),
      { numRuns: 15, seed: SEED },
    );
  }, 600_000);
});

describe("review claims, owed notifications and department access", () => {
  it("rejects a review whose claim has expired", async () => {
    const cycleId = newCycle("claim");
    await api("POST", `${SIM}/hub/batches`, { cycleId, hubId: "HUB-09", batchId: `${cycleId}-B`, candidates: [{ candidateId: randomUUID(), shift: 1 }], illegible: 1 });
    await api("POST", `${SIM}/hub/batches/${cycleId}-B/upload`, {});
    const claim = await waitFor(
      () => api("POST", `${E}/cycles/${cycleId}/review/claim`, { reviewer: "asha" }),
      (r) => r.status === 200,
      "a sheet to review",
    );
    await evaluation.query(`update review_tasks set claimed_until = now() - interval '1 minute' where sheet_id = $1`, [claim.body.id]);
    const res = await api("POST", `${E}/review/${claim.body.id}`, { reviewer: "asha", responses: "A".repeat(150) });
    expect(res.status).toBe(409);
  });

  it("invariant 9 fails for a registered applicant owed news with no phone, and not for a generated test id", async () => {
    const cycleId = newCycle("reach");
    const applicant = randomUUID();
    const generatedId = randomUUID();
    const check = () => api("GET", `${NOTIFY}/internal/invariants?cycle=${cycleId}`).then((r) => r.body[0]);
    // News owed for 11 minutes: to a real applicant (registered, no number yet) and to an id that never registered.
    await notification.query(`insert into applicants (candidate_id, cycle_id) values ($1, $2)`, [applicant, cycleId]);
    for (const id of [applicant, generatedId]) {
      await notification.query(
        `insert into pending_news (candidate_id, key, cycle_id, text, created_at) values ($1, $2, $3, 'your result is out', now() - interval '11 minutes')`,
        [id, `reach:${cycleId}`, cycleId],
      );
    }
    let inv = await check();
    expect(inv.ok).toBe(false);
    expect(inv.violations).toEqual([expect.objectContaining({ candidate_id: applicant, problem: "registered applicant with no phone number" })]);
    expect(inv.detail).toContain("1 registered applicant(s) with no phone");

    // The number arrives: the news goes out and the violation clears; the generated id stays labelled, not hidden.
    await notification.query(`insert into contacts (candidate_id, cycle_id, phone) values ($1, $2, '9000000003')`, [applicant, cycleId]);
    inv = await waitFor(check, (i) => i.ok, "invariant 9 to pass once the number arrives");
    expect(inv.detail).toContain("1 waiting for a phone number (1 of them generated test ids that never registered)");
  });

  it("sends news that was waiting for a phone number once the number arrives", async () => {
    const cycleId = newCycle("owed");
    const candidate = randomUUID();
    await notification.query(
      `insert into pending_news (candidate_id, key, cycle_id, text, created_at) values ($1, $2, $3, 'your result is out', now())`,
      [candidate, `owed:${cycleId}`, cycleId],
    );
    await notification.query(`insert into contacts (candidate_id, cycle_id, phone) values ($1, $2, '9000000001')`, [candidate, cycleId]);
    await waitFor(
      () => notification.query(`select count(*)::int as n from notifications where candidate_id = $1`, [candidate]).then((r) => r.rows[0].n),
      (n) => n === 1,
      "the owed notification",
    );
  });

  it("lets a department login read its own feed and no other", async () => {
    const authorization = `Basic ${Buffer.from("department:ph-department-demo").toString("base64")}`;
    const status = async (code: string) =>
      (await fetch(`${GATEWAY}/api/notification/departments/${code}/feed?cycleId=demo-2027`, { headers: { authorization } })).status;
    expect(await status("PWD")).toBe(200);
    expect(await status("REV")).toBe(403);
  });
});

describe("admit card read model: status, PDF and QR checks keep working with allocation down", () => {
  const ALLOCATION_SIDE = [["allocation", 1], ["allocator", 1], ["card-worker-bulk", 1], ["card-worker-bulk", 2], ["card-worker-urgent", 1]] as const;

  it("answers card status, the PDF and QR checks from its own copy while allocation and its workers are stopped", async () => {
    // A registered candidate with a generated card, as allocation knows it.
    let card: any;
    for (let after = 0; !card; ) {
      const page = (await api<any[]>("GET", `${ALLOC}/internal/cards?afterSeq=${after}&limit=10000`)).body;
      if (page.length === 0) break;
      card = page.find((c) => c.status === "generated" && c.dateOfBirth);
      after = page[page.length - 1].seq;
    }
    expect(card, "the demo data has a generated card for a registered candidate").toBeTruthy();
    const token = card.verifyUrl.split("/").pop();
    // The read model has caught up with it.
    await waitFor(() => api("GET", `${PUB}/verify/${token}`), (r) => r.status === 200 && r.body.valid === true, "read model has the card");

    for (const [s, i] of ALLOCATION_SIDE) await stopContainer(containerName(s, i));
    try {
      const status = await api("GET", `${PUB}/admit-card/${card.candidateId}?dob=${card.dateOfBirth}`);
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({ cardId: card.cardId, status: "generated" });
      const wrongDob = await api("GET", `${PUB}/admit-card/${card.candidateId}?dob=1900-01-01`);
      expect(wrongDob.status).toBe(404);
      const pdf = await fetch(`${PUB}/admit-card/${card.candidateId}/pdf?dob=${card.dateOfBirth}`);
      expect(pdf.status).toBe(200);
      expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString()).toBe("%PDF-");
      const verify = await api("GET", `${PUB}/verify/${token}`);
      expect(verify.body).toMatchObject({ valid: true, version: card.version });
      // A phone's browser (Accept: text/html) gets a readable page, never raw JSON.
      const page = await fetch(`${PUB}/verify/${token}`, { headers: { accept: "text/html,application/xhtml+xml" } });
      const html = await page.text();
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(html).toContain("VALID ADMIT CARD");
      expect(html).toContain(card.initials);
      expect(html).not.toContain(card.dateOfBirth);
      const forgedPage = await (await fetch(`${PUB}/verify/${token.slice(0, -3)}abc`, { headers: { accept: "text/html" } })).text();
      expect(forgedPage).toContain("NOT VALID");
      const forged = await api("GET", `${PUB}/verify/${token.slice(0, -3)}abc`);
      expect(forged.body.valid).toBe(false);
    } finally {
      for (const [s, i] of ALLOCATION_SIDE) await startContainer(containerName(s, i)).catch(() => undefined);
    }
  }, 120_000);
});
