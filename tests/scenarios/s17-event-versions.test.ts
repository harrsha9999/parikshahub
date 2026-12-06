import { random, randomUUID } from "../support/seed.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, serviceDbUrl, URLS, waitFor, approveWaivers } from "../support/http.js";

/**
 * Scenario 17: "One event type changes shape. Services on the old and new versions run side by side, and nothing
 * breaks." Two registration instances run at once: `registration` writes applicant.registered v1, `registration-v2`
 * writes v2 (a regrouped shape). Allocation, results and notification read both through one upcaster.
 */
const R1 = URLS.registration;
const R2 = process.env.REGISTRATION_V2_URL ?? "http://127.0.0.1:3011";
let reg: pg.Pool;
let alloc: pg.Pool;
let results: pg.Pool;
let notif: pg.Pool;

beforeAll(() => {
  reg = new pg.Pool({ connectionString: serviceDbUrl("registration"), max: 2 });
  alloc = new pg.Pool({ connectionString: serviceDbUrl("allocation"), max: 2 });
  results = new pg.Pool({ connectionString: serviceDbUrl("results"), max: 2 });
  notif = new pg.Pool({ connectionString: serviceDbUrl("notification"), max: 2 });
});
afterAll(async () => {
  for (const p of [reg, alloc, results, notif]) await p?.end();
});

describe("scenario 17: applicant.registered v1 and v2, written by old and new registration side by side", () => {
  const cycleId = `s17-${randomUUID().slice(0, 8)}`;

  it("every consumer handles both shapes, interleaved, and nothing reaches a dead-letter queue", async () => {
    const OPS = process.env.OPS_URL ?? "http://127.0.0.1:3007";
    const consumers = ["allocation.registration-events", "results.inputs", "notification.events"];
    const dlqDepth = async () => {
      const q = (await api<any>("GET", `${OPS}/queues`)).body.queues;
      return consumers.map((c) => q.find((x: any) => x.name === `${c}.dlq`)?.ready ?? 0);
    };
    const dlqBefore = await dlqDepth();
    await api("POST", `${R1}/cycles`, { id: cycleId, name: "Scenario 17" });
    const ids: Array<{ id: string; via: string }> = [];
    for (let i = 0; i < 20; i++) {
      const via = i % 2 === 0 ? R1 : R2; // interleave old and new producers
      const r = await api("POST", `${via}/cycles/${cycleId}/applicants`, {
        fullName: `Version Candidate ${i}`, dateOfBirth: "1998-09-09", phone: `${9100000000 + Math.floor(random() * 800_000_000) + i}`,
        districtPrefs: ["D04", "D05", "D06"], needsGroundFloor: i % 5 === 0, feeWaiver: true,
      });
      expect(r.status).toBe(201);
      ids.push({ id: r.body.applicantId, via: via === R1 ? "v1" : "v2" });
    }
    await approveWaivers(cycleId);

    // Both versions really were written.
    const versions = await reg.query<{ version: string; n: number }>(
      `select envelope->>'version' as version, count(*)::int as n from outbox
        where routing_key = 'applicant.registered' and envelope->>'cycleId' = $1 group by 1 order by 1`,
      [cycleId],
    );
    expect(versions.rows).toEqual([{ version: "1", n: 10 }, { version: "2", n: 10 }]);

    // Every consumer has every candidate, with the same facts whatever the version.
    await waitFor(() => alloc.query(`select count(*)::int as n from candidates where cycle_id = $1 and district_prefs is not null`, [cycleId]).then((r) => r.rows[0].n), (n) => n === 20, "allocation has all 20", 60_000);
    await waitFor(() => results.query(`select count(*)::int as n from candidate_facts where cycle_id = $1 and date_of_birth is not null`, [cycleId]).then((r) => r.rows[0].n), (n) => n === 20, "results has all 20", 60_000);
    await waitFor(() => notif.query(`select count(*)::int as n from contacts where cycle_id = $1`, [cycleId]).then((r) => r.rows[0].n), (n) => n === 20, "notification has all 20", 60_000);
    const groundFloor = await alloc.query(`select count(*)::int as n from candidates where cycle_id = $1 and needs_ground_floor`, [cycleId]);
    expect(groundFloor.rows[0].n).toBe(4); // i = 0, 5, 10, 15: read correctly from both shapes
    const names = await alloc.query(`select count(*)::int as n from candidates where cycle_id = $1 and full_name like 'Version Candidate %'`, [cycleId]);
    expect(names.rows[0].n).toBe(20);

    // Nothing failed to parse anywhere: no new dead letters in any consumer.
    expect(await dlqDepth()).toEqual(dlqBefore);
  }, 180_000);
});
