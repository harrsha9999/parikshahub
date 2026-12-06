import { random, randomUUID } from "../support/seed.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allocatedCycle, api, cardCounts, serviceDbUrl, URLS, waitFor, type ProgressRow, approveWaivers } from "../support/http.js";

/**
 * Scenario 3: "A centre with 900 candidates cancels three days before the exam. They are moved without disturbing
 * anyone else who does not need to move, their admit cards are reissued, their old cards show as invalid, and each
 * is notified once." Plus invariant 3: re-running allocation on the same data still gives the identical result.
 */
const A = URLS.allocation;
const R = URLS.registration;
const N = process.env.NOTIFICATION_URL ?? "http://127.0.0.1:3006";
const SYNTHETIC = Number(process.env.S3_CANDIDATES ?? 10_800);
const REAL = 60;
const cycleId = `s03-${randomUUID().slice(0, 8)}`;
let alloc: pg.Pool;
let notif: pg.Pool;

const progress = () => api<ProgressRow[]>("GET", `${A}/cycles/${cycleId}/admit-cards/progress`).then((r) => r.body);
async function inParallel<T, R>(items: T[], width: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += width) out.push(...(await Promise.all(items.slice(i, i + width).map(fn))));
  return out;
}

beforeAll(() => {
  alloc = new pg.Pool({ connectionString: serviceDbUrl("allocation"), max: 3 });
  notif = new pg.Pool({ connectionString: serviceDbUrl("notification"), max: 3 });
});
afterAll(async () => {
  await alloc?.end();
  await notif?.end();
});

describe("scenario 3: a centre with about 900 candidates cancels before the exam", () => {
  it("moves only its candidates, reissues their cards, invalidates the old ones, tells each once, and stays repeatable", async () => {
    // Real applicants (they have phones, so they can be notified), then the synthetic crowd, then allocation.
    await api("POST", `${R}/cycles`, { id: cycleId, name: "Scenario 3" });
    const real = await inParallel(Array.from({ length: REAL }, (_, i) => i), 30, async (i) => {
      const r = await api("POST", `${R}/cycles/${cycleId}/applicants`, {
        fullName: `Moved Candidate ${i}`, dateOfBirth: "2000-03-03", phone: `${9300000000 + Math.floor(random() * 600_000_000) + i}`,
        districtPrefs: ["D01", "D02", "D03"], feeWaiver: true,
      });
      return r.body.applicantId as string;
    });
    await approveWaivers(cycleId);
    await waitFor(
      () => alloc.query(`select count(*)::int as n from candidates where cycle_id = $1 and eligible and district_prefs is not null`, [cycleId]).then((r) => r.rows[0].n),
      (n) => n === REAL, "allocation knows the real applicants", 60_000,
    );
    const run1 = await allocatedCycle(cycleId, SYNTHETIC, 303);
    expect(run1.status).toBe("completed");
    await api("POST", `${A}/cycles/${cycleId}/admit-cards/release`);
    await waitFor(progress, (p) => cardCounts(p).queued === 0, "cards generated", 600_000);

    // The busiest centre that has some of our real applicants in it.
    const target = await alloc.query<{ centre_id: string; seated: number }>(
      `select a.centre_id, count(*)::int as seated from seat_assignments a
        where a.run_id = $1 and a.centre_id in (select centre_id from seat_assignments where run_id = $1 and candidate_id = any($2::uuid[]))
        group by a.centre_id order by count(*) desc limit 1`,
      [run1.id, real],
    );
    const centreId = target.rows[0]!.centre_id;
    const displaced = target.rows[0]!.seated;
    console.log(`scenario 3: cancelling ${centreId} with ${displaced} candidates`);
    expect(displaced).toBeGreaterThan(600);

    const cancel = await api("POST", `${A}/cycles/${cycleId}/centres/${encodeURIComponent(centreId)}/cancel`, { reason: "building unsafe after inspection, three days before the exam" });
    expect(cancel.status).toBe(202);
    const run2 = await waitFor(() => api("GET", `${A}/allocation-runs/${cancel.body.runId}`).then((r) => r.body), (r) => r.status === "completed" || r.status === "failed", "amended run", 300_000);
    expect(run2.failure_reason).toBeNull();
    expect(run2.active).toBe(true);

    // Nobody outside the cancelled centre moved; everyone inside it did, out of it.
    const diff = await alloc.query(
      `select count(*) filter (where o.centre_id <> $3 and (n.centre_id <> o.centre_id or n.shift <> o.shift or n.seat_no <> o.seat_no))::int as disturbed,
              count(*) filter (where o.centre_id = $3)::int as displaced,
              count(*) filter (where n.centre_id = $3)::int as still_there,
              count(*) filter (where o.centre_id = $3 and n.shift = o.shift)::int as kept_shift
         from seat_assignments o join seat_assignments n on n.run_id = $2 and n.candidate_id = o.candidate_id
        where o.run_id = $1`,
      [run1.id, run2.id, centreId],
    );
    expect(diff.rows[0]).toMatchObject({ disturbed: 0, displaced, still_there: 0 });
    console.log(`scenario 3: ${diff.rows[0].kept_shift} of ${displaced} kept their shift`);

    // Cards: version 2 for exactly the displaced (urgent), version 1 superseded and invalid; everyone else untouched.
    await waitFor(progress, (p) => cardCounts(p).queued === 0, "reissued cards generated", 300_000);
    const cards = await alloc.query(
      `select count(*) filter (where version = 2 and status = 'generated' and priority = 'urgent')::int as reissued,
              count(*) filter (where version = 1 and status = 'superseded')::int as superseded,
              count(*) filter (where version > 2)::int as extra
         from admit_cards where cycle_id = $1`,
      [cycleId],
    );
    expect(cards.rows[0]).toEqual({ reissued: displaced, superseded: displaced, extra: 0 });
    const movedReal = (await alloc.query<{ candidate_id: string }>(
      `select candidate_id from seat_assignments where run_id = $1 and centre_id = $2 and candidate_id = any($3::uuid[])`,
      [run1.id, centreId, real],
    )).rows.map((r) => r.candidate_id);
    const card = (await api("GET", `${A}/candidates/${movedReal[0]}/admit-card`)).body;
    expect(card.version).toBe(2);
    const oldQr = (await api("GET", card.history[0].verifyUrl.replace(/^https?:\/\/[^/]+/, A))).body;
    expect(oldQr.valid).toBe(false);
    expect(oldQr.reason).toMatch(/cancelled/);
    expect((await api("GET", card.verifyUrl.replace(/^https?:\/\/[^/]+/, A))).body.valid).toBe(true);

    // Each displaced real applicant told exactly once; nobody else told.
    await waitFor(
      () => notif.query(`select count(*)::int as n from notifications where cycle_id = $1 and key = $2`, [cycleId, `moved:${cycleId}:a1`]).then((r) => r.rows[0].n),
      (n) => n === movedReal.length, "displaced applicants notified", 120_000,
    );
    const told = await notif.query<{ candidate_id: string; n: number }>(
      `select candidate_id, count(*)::int as n from notifications where cycle_id = $1 group by candidate_id`,
      [cycleId],
    );
    expect(told.rows.every((t) => t.n === 1)).toBe(true);
    expect(new Set(told.rows.map((t) => t.candidate_id))).toEqual(new Set(movedReal));

    // Invariant 3: running allocation again on the same data (base + amendment 1) gives the identical result.
    const again = await api("POST", `${A}/cycles/${cycleId}/allocation-runs`);
    const run3 = await waitFor(() => api("GET", `${A}/allocation-runs/${again.body.runId}`).then((r) => r.body), (r) => r.status === "completed", "rerun", 300_000);
    expect(run3.input_hash).toBe(run2.input_hash);
    expect(run3.output_hash).toBe(run2.output_hash);
    expect(run3.active).toBe(false);

    const { body: inv } = await api<any[]>("GET", `${A}/internal/invariants?cycle=${cycleId}`);
    for (const r of inv) expect(r.ok, `${r.name}: ${r.detail}`).toBe(true);
  }, 1_200_000);
});
