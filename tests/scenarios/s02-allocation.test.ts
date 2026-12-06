import { random, randomUUID } from "../support/seed.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Scenario 2: "Allocation runs for 9 lakh applicants. No centre is overfilled, every accessibility need is met, and
 * running it again gives an identical result."
 *
 * Default size keeps the suite quick (50,000 candidates, 25 centres, about 80% of seats filled). The brief's size:
 *   S2_SCALE=full  -> 9,00,000 candidates, 450 centres, 30 districts
 */
const ALLOC = process.env.ALLOCATION_URL ?? "http://127.0.0.1:3002";
const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? "postgres://admin:local-admin-pw@127.0.0.1:55432/postgres";
const FULL = process.env.S2_SCALE === "full";
const SIZE = FULL
  ? { candidates: 900_000, centres: 450, districts: 30 }
  : { candidates: 50_000, centres: 25, districts: 10 };
const SEED = Number(process.env.SEED ?? 2027);
const cycleId = `s02-${randomUUID().slice(0, 8)}`;
let db: pg.Pool;

async function api<T = any>(method: string, path: string, body?: unknown, timeoutMs = 600_000) {
  const res = await fetch(`${ALLOC}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: res.status, body: (await res.json()) as T };
}

async function runAllocation(): Promise<any> {
  const { status, body } = await api("POST", `/cycles/${cycleId}/allocation-runs`);
  expect(status).toBe(202);
  const deadline = Date.now() + (FULL ? 900_000 : 180_000);
  while (Date.now() < deadline) {
    const { body: run } = await api("GET", `/allocation-runs/${body.runId}`);
    if (run.status === "completed" || run.status === "failed") return run;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("allocation run did not finish in time");
}

beforeAll(async () => {
  db = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, "/allocation") });
  const centres = await api("POST", `/cycles/${cycleId}/centres/generate`, {
    seed: SEED,
    centres: SIZE.centres,
    districts: SIZE.districts,
  });
  expect(centres.status).toBe(201);
  const people = await api("POST", `/cycles/${cycleId}/candidates/generate`, {
    seed: SEED,
    count: SIZE.candidates,
    districts: SIZE.districts,
  });
  expect(people.status).toBe(201);
  console.log(`scenario 2 data: ${SIZE.candidates} candidates, ${centres.body.centres} centres, ${centres.body.seats} seats`);
}, 900_000);

afterAll(async () => {
  await db?.end();
});

describe(`scenario 2: allocation for ${SIZE.candidates.toLocaleString("en-IN")} applicants`, () => {
  let first: any;
  let second: any;

  it("completes, seating every candidate", async () => {
    first = await runAllocation();
    expect(first.failure_reason).toBeNull();
    expect(first.status).toBe("completed");
    expect(first.active).toBe(true);
    expect(first.stats.candidates).toBe(SIZE.candidates);
    console.log("first run:", JSON.stringify(first.stats));
  }, 900_000);

  it("gives an identical result when run again on the same data", async () => {
    second = await runAllocation();
    expect(second.status).toBe("completed");
    expect(second.active).toBe(false);
    expect(second.input_hash).toBe(first.input_hash);
    expect(second.output_hash).toBe(first.output_hash);

    // Not only the fingerprint: compare seat by seat. Every candidate must be in both runs, in the same seat.
    const { rows } = await db.query(
      `select count(*)::int as compared,
              count(*) filter (where a.centre_id <> b.centre_id or a.shift <> b.shift or a.seat_no <> b.seat_no)::int
                as differing
         from seat_assignments a
         join seat_assignments b on b.run_id = $2 and b.candidate_id = a.candidate_id
        where a.run_id = $1`,
      [first.id, second.id],
    );
    expect(rows[0].compared).toBe(SIZE.candidates);
    expect(rows[0].differing).toBe(0);
  }, 900_000);

  it("overfills no centre and shift, and meets every accessibility need (checked in the database)", async () => {
    const over = await db.query(
      `select a.centre_id, a.shift, count(*) as n, max(c.capacity) as cap
         from seat_assignments a join centres c on c.id = a.centre_id
        where a.run_id = $1 group by a.centre_id, a.shift having count(*) > max(c.capacity)`,
      [first.id],
    );
    expect(over.rowCount).toBe(0);

    const needs = await db.query(
      `select count(*) filter (where needs_ground_floor) as need_ground,
              count(*) filter (where needs_ground_floor and not ground_floor) as ground_unmet,
              count(*) filter (where needs_scribe) as need_scribe,
              count(*) filter (where needs_scribe and not scribe_room) as scribe_unmet,
              count(distinct candidate_id) as seated, count(*) as seats
         from seat_assignments where run_id = $1`,
      [first.id],
    );
    const n = needs.rows[0];
    expect(Number(n.ground_unmet)).toBe(0);
    expect(Number(n.scribe_unmet)).toBe(0);
    expect(Number(n.need_scribe)).toBeGreaterThan(0);
    expect(Number(n.seated)).toBe(SIZE.candidates);
    expect(Number(n.seats)).toBe(SIZE.candidates);

    const { body: invariants } = await api<Array<{ ok: boolean; name: string; detail: string }>>(
      "GET",
      `/internal/invariants?cycle=${cycleId}`,
    );
    for (const inv of invariants) expect(inv.ok, `${inv.name}: ${inv.detail}`).toBe(true);
  });
});
