import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

/**
 * Seeded demo-data generators. The same seed always produces the same centres and candidates, so a scenario can be
 * repeated exactly ("repeatable from a seed"). Creating 9 lakh applicants through the HTTP API would take hours, so
 * scenario 2 generates them here, directly in allocation's own candidate table.
 */

/** mulberry32: a tiny, well-known seeded random number generator. Same seed, same sequence. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A UUID-shaped id derived from a seed and a number: stable across runs, unique within a cycle. */
export function stableUuid(...parts: Array<string | number>): string {
  const h = createHash("sha256").update(parts.join("|")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const districtCode = (n: number) => `D${String(n).padStart(2, "0")}`;

// Synthetic names for demo data: common given names and surnames, combined at random. No real people.
const GIVEN = ["Aarav", "Ananya", "Arjun", "Divya", "Farhan", "Gayatri", "Harish", "Ishita", "Kiran", "Lakshmi",
  "Manoj", "Nandini", "Pranav", "Priya", "Rahul", "Sana", "Suresh", "Tanvi", "Vikram", "Yamini"];
const FAMILY = ["Reddy", "Sharma", "Naidu", "Iyer", "Khan", "Rao", "Patel", "Das", "Menon", "Gupta", "Varma",
  "Chowdary", "Pillai", "Singh", "Joshi", "Nair", "Kumar", "Bhat", "Shetty", "Mishra"];
const syntheticName = (rnd: () => number) =>
  `${GIVEN[Math.floor(rnd() * GIVEN.length)]} ${FAMILY[Math.floor(rnd() * FAMILY.length)]}`;

export interface CentreSpec {
  centres: number;
  districts: number;
  minSeats: number;
  maxSeats: number;
}

/** Centres plus one row per physical seat per shift (generated inside Postgres with generate_series). */
export async function generateCentres(tx: PoolClient, cycleId: string, seed: number, spec: CentreSpec) {
  const rnd = seededRandom(seed);
  const rows: Array<[string, string, string, number, number, number, string]> = [];
  for (let i = 1; i <= spec.centres; i++) {
    const district = districtCode(((i - 1) % spec.districts) + 1);
    const capacity = spec.minSeats + Math.floor(rnd() * (spec.maxSeats - spec.minSeats + 1));
    const scribe = Math.max(2, Math.round(capacity * 0.01));
    const ground = Math.max(4, Math.round(capacity * 0.08));
    rows.push([`${cycleId}-C${String(i).padStart(3, "0")}`, district, `Exam Centre ${i}`, capacity, ground, scribe, `Plot ${i}, Exam Road, District ${district}`]);
  }
  await tx.query(
    `insert into centres (id, cycle_id, district_code, name, capacity, ground_floor_seats, scribe_seats, address)
     select id, $1, d, n, cap, g, s, adr
       from unnest($2::text[], $3::text[], $4::text[], $5::int[], $6::int[], $7::int[], $8::text[]) as t(id, d, n, cap, g, s, adr)`,
    [cycleId, ...transpose(rows)],
  );
  await tx.query(
    `insert into seats (centre_id, shift, seat_no, ground_floor, scribe_room)
     select c.id, sh, n, n <= c.scribe_seats + c.ground_floor_seats, n <= c.scribe_seats
       from centres c
      cross join generate_series(1, 3) as sh
      cross join lateral generate_series(1, c.capacity) as n
      where c.cycle_id = $1`,
    [cycleId],
  );
  const totals = await tx.query<{ seats: string }>(
    `select sum(capacity) * 3 as seats from centres where cycle_id = $1`,
    [cycleId],
  );
  return { centres: rows.length, seats: Number(totals.rows[0]!.seats) };
}

/**
 * Candidates with three different district preferences. Some districts are more popular than others, so first
 * choices crowd, as they do in reality. About 1% need a ground-floor seat and 0.3% a scribe.
 */
export async function generateCandidates(tx: PoolClient, cycleId: string, seed: number, count: number, districts: number) {
  const rnd = seededRandom(seed ^ 0x5eed);
  // Popularity weights: district 1 is the most wanted, falling off gently.
  const weights = Array.from({ length: districts }, (_, i) => 1 / Math.sqrt(i + 1));
  const total = weights.reduce((a, b) => a + b, 0);
  const pick = () => {
    let r = rnd() * total;
    for (let i = 0; i < districts; i++) {
      r -= weights[i]!;
      if (r <= 0) return i + 1;
    }
    return districts;
  };
  const start = Date.UTC(2027, 0, 5, 4, 30);
  const BATCH = 20_000;
  for (let from = 0; from < count; from += BATCH) {
    const ids: string[] = [];
    const nos: string[] = [];
    const prefs: string[] = [];
    const ground: boolean[] = [];
    const scribe: boolean[] = [];
    const applied: string[] = [];
    const names: string[] = [];
    for (let i = from; i < Math.min(count, from + BATCH); i++) {
      names.push(syntheticName(rnd));
      const chosen = new Set<number>();
      while (chosen.size < 3) chosen.add(pick());
      const need = rnd();
      ids.push(stableUuid(cycleId, seed, i));
      nos.push(`PH-${cycleId}-${String(i + 1).padStart(7, "0")}`);
      prefs.push(JSON.stringify([...chosen].map(districtCode)));
      scribe.push(need < 0.003);
      ground.push(need >= 0.003 && need < 0.013);
      // Applications spread over 30 days, in order, with a few seconds of jitter.
      applied.push(new Date(start + Math.floor((i / count) * 30 * 86_400_000) + Math.floor(rnd() * 5000)).toISOString());
    }
    await tx.query(
      `insert into candidates (id, cycle_id, application_no, district_prefs, needs_ground_floor, needs_scribe,
                               applied_at, eligible, source_version, full_name)
       select id, $1, no, p::jsonb, g, s, a::timestamptz, true, 1, n
         from unnest($2::uuid[], $3::text[], $4::text[], $5::bool[], $6::bool[], $7::text[], $8::text[])
              as t(id, no, p, g, s, a, n)`,
      [cycleId, ids, nos, prefs, ground, scribe, applied, names],
    );
  }
  return { candidates: count };
}

function transpose<T extends unknown[]>(rows: T[]): unknown[][] {
  return rows[0] ? rows[0].map((_, i) => rows.map((r) => r[i])) : [];
}
