import { createHash } from "node:crypto";
import { random, randomUUID } from "../support/seed.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerName, isRunning, killContainer, startContainer } from "../support/docker.js";
import {
  allocatedCycle,
  api,
  cardCounts,
  serviceDbUrl,
  solidPng,
  URLS,
  waitFor,
  type ProgressRow, approveWaivers } from "../support/http.js";

/**
 * Scenarios 4, 5 and 6: admit cards. Runs against the live stack; scenario 4 kills a real worker container.
 * Size: S4_CARDS (default 4,000) cards per run.
 */
const A = URLS.allocation;
const R = URLS.registration;
const CARDS = Number(process.env.S4_CARDS ?? 4000);
let db: pg.Pool;

const progress = (cycleId: string) => api<ProgressRow[]>("GET", `${A}/cycles/${cycleId}/admit-cards/progress`).then((r) => r.body);
const invariantsOk = async (cycleId: string) => {
  const { body } = await api<Array<{ ok: boolean; name: string; detail: string }>>("GET", `${A}/internal/invariants?cycle=${cycleId}`);
  for (const inv of body) expect(inv.ok, `${inv.name}: ${inv.detail}`).toBe(true);
};

beforeAll(() => {
  db = new pg.Pool({ connectionString: serviceDbUrl("allocation") });
});
afterAll(async () => {
  // Never leave a worker down for the next test.
  await startContainer(containerName("card-worker-bulk", 1)).catch(() => undefined);
  await db?.end();
});

describe("scenario 4: admit card generation survives a worker killed halfway", () => {
  const cycleId = `s04-${randomUUID().slice(0, 8)}`;

  it(`generates all ${CARDS} cards with no gaps and no duplicates`, async () => {
    const run = await allocatedCycle(cycleId, CARDS);
    expect(run.status).toBe("completed");
    const { body: release } = await api("POST", `${A}/cycles/${cycleId}/admit-cards/release`);
    expect(release.issued).toBe(CARDS);

    // Kill one of the two bulk workers once about a quarter of the cards exist.
    await waitFor(() => progress(cycleId), (p) => cardCounts(p).generated >= CARDS * 0.25, "a quarter generated", 180_000);
    const victim = containerName("card-worker-bulk", 1);
    await killContainer(victim);
    expect(await isRunning(victim)).toBe(false);
    const atKill = cardCounts(await progress(cycleId));
    expect(atKill.queued).toBeGreaterThan(0); // really halfway, not after the end

    // The surviving worker finishes the run, including the batch the killed one was holding.
    await waitFor(() => progress(cycleId), (p) => cardCounts(p).queued === 0, "all cards generated", 300_000);
    await startContainer(victim);

    const final = cardCounts(await progress(cycleId));
    expect(final.generated).toBe(CARDS);

    // No gaps: every seated candidate has exactly one current card. No duplicates: one card and one file each.
    const { rows } = await db.query(
      `select count(*)::int as cards, count(distinct candidate_id)::int as candidates,
              count(distinct object_key)::int as files, count(*) filter (where pdf_sha256 is null)::int as without_pdf
         from admit_cards where cycle_id = $1 and status = 'generated'`,
      [cycleId],
    );
    expect(rows[0]).toEqual({ cards: CARDS, candidates: CARDS, files: CARDS, without_pdf: 0 });

    // The stored files are the ones recorded: download a sample and compare fingerprints.
    const sample = await db.query(
      `select candidate_id, pdf_sha256 from admit_cards where cycle_id = $1 order by random() limit 15`,
      [cycleId],
    );
    for (const card of sample.rows) {
      const res = await fetch(`${A}/candidates/${card.candidate_id}/admit-card.pdf`);
      expect(res.status).toBe(200);
      const sha = createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex");
      expect(sha).toBe(card.pdf_sha256);
    }
    await invariantsOk(cycleId);
  }, 600_000);
});

describe("scenario 5: a photo update regenerates only that card, ahead of the bulk run", () => {
  const cycleId = `s05-${randomUUID().slice(0, 8)}`;

  it("supersedes the old card, makes version 2 with the new photo before the bulk run ends", async () => {
    // A real applicant, through registration (fee waived so they are eligible at once).
    await api("POST", `${R}/cycles`, { id: cycleId, name: "Scenario 5" });
    const { body: applicant } = await api("POST", `${R}/cycles/${cycleId}/applicants`, {
      fullName: "Kavya Menon",
      dateOfBirth: "2001-06-30",
      phone: "9876501234",
      districtPrefs: ["D01", "D02", "D03"],
      feeWaiver: true,
    });
    const id: string = applicant.applicantId;
    await approveWaivers(cycleId);
    await waitFor(
      () => db.query(`select eligible, full_name from candidates where id = $1`, [id]).then((r) => r.rows[0]),
      (c) => c?.eligible === true && c?.full_name === "Kavya Menon",
      "registration's events reached allocation",
    );

    // Plenty of other candidates, so the bulk run takes a while.
    const run = await allocatedCycle(cycleId, CARDS, 55);
    expect(run.stats.candidates).toBe(CARDS + 1);
    await api("POST", `${A}/cycles/${cycleId}/admit-cards/release`);
    const v1 = await api("GET", `${A}/candidates/${id}/admit-card`).then((r) => r.body);
    expect(v1.version).toBe(1);

    // While the bulk run is going, the applicant uploads a new photo.
    const photo = await solidPng(60, 80, [40, 120, 200]);
    const upload = await api("POST", `${R}/applicants/${id}/photo`, photo, { contentType: "image/png" });
    expect(upload.status).toBe(201);

    const v2 = await waitFor(
      () => api("GET", `${A}/candidates/${id}/admit-card`).then((r) => r.body),
      (c) => c.version === 2 && c.status === "generated",
      "urgent card version 2",
      60_000,
    );
    // It jumped ahead: the bulk run still had cards waiting when version 2 was done.
    const bulkAtV2 = cardCounts(await progress(cycleId), "bulk");
    expect(bulkAtV2.queued).toBeGreaterThan(0);

    // Only this candidate's card changed.
    const reissued = await db.query(`select count(*)::int as n from admit_cards where cycle_id = $1 and version > 1`, [cycleId]);
    expect(reissued.rows[0].n).toBe(1);
    const card = await db.query(`select photo_version, priority from admit_cards where id = $1`, [v2.cardId]);
    expect(card.rows[0]).toEqual({ photo_version: 1, priority: "urgent" });

    // Invariant 8: the old card's QR now says invalid; the new one says valid.
    expect(v2.history).toHaveLength(1);
    const oldCheck = await api("GET", v2.history[0].verifyUrl.replace(/^https?:\/\/[^/]+/, A)).then((r) => r.body);
    const newCheck = await api("GET", v2.verifyUrl.replace(/^https?:\/\/[^/]+/, A)).then((r) => r.body);
    expect(oldCheck.valid).toBe(false);
    expect(oldCheck.reason).toMatch(/photo (added|uploaded)/);
    expect(newCheck.valid).toBe(true);
    expect(newCheck.candidate.initials).toBe("K. M.");

    await waitFor(() => progress(cycleId), (p) => cardCounts(p).queued === 0, "bulk run finished", 300_000);
    await invariantsOk(cycleId);
  }, 600_000);

  it("rejects a forged QR code", async () => {
    const res = await api("GET", `${A}/verify/${randomUUID()}.1.forgedsignature`);
    expect(res.status).toBe(400);
    expect(res.body.valid).toBe(false);
  });
});

describe("scenario 6: many candidates check their card while generation is still running", () => {
  const cycleId = `s06-${randomUUID().slice(0, 8)}`;

  it("answers every status check correctly and nothing falls over", async () => {
    await allocatedCycle(cycleId, CARDS, 66);
    const { rows } = await db.query(`select id from candidates where cycle_id = $1`, [cycleId]);
    const ids = rows.map((r) => r.id as string);
    await api("POST", `${A}/cycles/${cycleId}/admit-cards/release`);

    const REQUESTS = 2000;
    const CONCURRENCY = 100;
    const results: Array<{ status: number; card: string; position: number | null; ms: number }> = [];
    for (let i = 0; i < REQUESTS; i += CONCURRENCY) {
      const wave = await Promise.all(
        Array.from({ length: CONCURRENCY }, (_, j) => {
          const id = ids[(i + j) * 7 % ids.length]!;
          return api("GET", `${A}/candidates/${id}/admit-card`).then((r) => ({
            status: r.status,
            card: r.body?.status,
            position: r.body?.queue?.position ?? null,
            ms: r.ms,
          }));
        }),
      );
      results.push(...wave);
    }

    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.every((r) => r.card === "queued" || r.card === "generated")).toBe(true);
    expect(results.filter((r) => r.card === "queued").every((r) => typeof r.position === "number" && r.position >= 1)).toBe(true);
    const queuedSeen = results.filter((r) => r.card === "queued").length;
    const sorted = results.map((r) => r.ms).sort((a, b) => a - b);
    console.log(
      `scenario 6: ${REQUESTS} checks, ${queuedSeen} saw their card still queued; ` +
        `p50 ${sorted[Math.floor(REQUESTS * 0.5)]} ms, p95 ${sorted[Math.floor(REQUESTS * 0.95)]} ms, max ${sorted.at(-1)} ms`,
    );
    expect(queuedSeen).toBeGreaterThan(0); // the checks really happened during generation

    // Downloading a card that is not ready says so; it is never an error.
    const queuedNow = await db.query(
      `select candidate_id from admit_cards where cycle_id = $1 and status = 'queued' order by seq desc limit 1`,
      [cycleId],
    );
    if (queuedNow.rows[0]) {
      const early = await api("GET", `${A}/candidates/${queuedNow.rows[0].candidate_id}/admit-card.pdf`);
      expect(early.status).toBe(409);
    }
    await waitFor(() => progress(cycleId), (p) => cardCounts(p).queued === 0, "generation finished", 300_000);
    await invariantsOk(cycleId);
  }, 600_000);
});
