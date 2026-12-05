import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { allocate, hashAssignments, moveDisplaced, type CandidateInput, type CentreInput } from "./algorithm.js";

/**
 * Property-based tests: fast-check generates hundreds of random worlds (centres, capacities, special seats,
 * candidates, preferences, needs) and the invariants must hold in every one. When one fails, fast-check shrinks it
 * to the smallest failing example and prints it.
 */
const DISTRICTS = ["D01", "D02", "D03", "D04"];

const centreArb = (i: number) =>
  fc
    .record({
      districtCode: fc.constantFrom(...DISTRICTS),
      capacity: fc.integer({ min: 1, max: 12 }),
      groundFloorSeats: fc.integer({ min: 0, max: 4 }),
      scribeSeats: fc.integer({ min: 0, max: 2 }),
    })
    .map((c): CentreInput => {
      const scribeSeats = Math.min(c.scribeSeats, c.capacity);
      const groundFloorSeats = Math.min(c.groundFloorSeats, c.capacity - scribeSeats);
      return { id: `C${String(i).padStart(3, "0")}`, districtCode: c.districtCode, capacity: c.capacity, groundFloorSeats, scribeSeats };
    });

const centresArb = fc.integer({ min: 1, max: 8 }).chain((n) => fc.tuple(...Array.from({ length: n }, (_, i) => centreArb(i))));

const candidatesArb = fc.array(
  fc.record({
    prefs: fc.shuffledSubarray(DISTRICTS, { minLength: 3, maxLength: 3 }),
    needs: fc.constantFrom("none", "none", "none", "none", "ground", "scribe"),
    minute: fc.integer({ min: 0, max: 50 }),
  }),
  { maxLength: 60 },
).map((list) =>
  list.map(
    (c, i): CandidateInput => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      districtPrefs: c.prefs,
      needsGroundFloor: c.needs === "ground",
      needsScribe: c.needs === "scribe",
      appliedAt: new Date(Date.UTC(2027, 0, 1, 10, c.minute)).toISOString(),
    }),
  ),
);

describe("allocation algorithm (property-based)", () => {
  it("never overfills, seats everyone once, meets every need, or refuses the whole run", () => {
    fc.assert(
      fc.property(centresArb, candidatesArb, (centres, candidates) => {
        const result = allocate(centres, candidates);
        if (!result.ok) {
          expect(result.unplaced.length).toBeGreaterThan(0);
          return;
        }
        const { assignments } = result;
        // Invariant 3: exactly one seat per candidate.
        expect(assignments).toHaveLength(candidates.length);
        expect(new Set(assignments.map((a) => a.candidateId)).size).toBe(candidates.length);

        // Invariant 2: no seat used twice, never beyond capacity.
        const byId = new Map(centres.map((c) => [c.id, c]));
        expect(new Set(assignments.map((a) => `${a.centreId}|${a.shift}|${a.seatNo}`)).size).toBe(assignments.length);
        for (const a of assignments) {
          const centre = byId.get(a.centreId)!;
          expect(a.seatNo).toBeGreaterThanOrEqual(1);
          expect(a.seatNo).toBeLessThanOrEqual(centre.capacity);
          // The seat's kind matches its number (scribe room, then ground floor, then upstairs).
          expect(a.scribeRoom).toBe(a.seatNo <= centre.scribeSeats);
          expect(a.groundFloor).toBe(a.seatNo <= centre.scribeSeats + centre.groundFloorSeats);
        }

        // Accessibility needs are always met.
        const cand = new Map(candidates.map((c) => [c.id, c]));
        for (const a of assignments) {
          const c = cand.get(a.candidateId)!;
          if (c.needsScribe) expect(a.scribeRoom).toBe(true);
          if (c.needsGroundFloor) expect(a.groundFloor).toBe(true);
          // A preference rank of 1..3 really is that preference's district.
          if (a.prefRank > 0) expect(byId.get(a.centreId)!.districtCode).toBe(c.districtPrefs[a.prefRank - 1]);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("gives an identical result when run again, and when the input arrives in a different order", () => {
    fc.assert(
      fc.property(centresArb, candidatesArb, fc.integer(), (centres, candidates, seed) => {
        const first = allocate(centres, candidates);
        const again = allocate(centres, candidates);
        const shuffled = allocate(shuffle(centres, seed), shuffle(candidates, seed + 1));
        expect(again).toEqual(first);
        if (first.ok && shuffled.ok) expect(shuffled.outputHash).toBe(first.outputHash);
        else expect(shuffled.ok).toBe(first.ok);
      }),
      { numRuns: 300 },
    );
  });

  it("places earlier applicants first when seats run out in a district", () => {
    const centres: CentreInput[] = [
      { id: "C1", districtCode: "D01", capacity: 1, groundFloorSeats: 0, scribeSeats: 0 },
      { id: "C2", districtCode: "D02", capacity: 3, groundFloorSeats: 0, scribeSeats: 0 },
    ];
    // Only shift capacity 1 x 3 shifts = 3 seats in D01; four people want D01 first.
    const people = ["a", "b", "c", "d"].map(
      (x, i): CandidateInput => ({
        id: `00000000-0000-4000-8000-00000000000${i}`,
        districtPrefs: ["D01", "D02", "D03"],
        needsGroundFloor: false,
        needsScribe: false,
        appliedAt: `2027-01-01T10:0${i}:00.000Z`,
      }),
    );
    const result = allocate(centres, [...people].reverse());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const rank = new Map(result.assignments.map((a) => [a.candidateId, a.prefRank]));
    expect([0, 1, 2].map((i) => rank.get(people[i]!.id))).toEqual([1, 1, 1]);
    expect(rank.get(people[3]!.id)).toBe(2);
  });

  it("cancelling a centre moves only its candidates, to valid free seats, the same way every time", () => {
    fc.assert(
      fc.property(centresArb, candidatesArb, fc.nat(), (centres, candidates, pick) => {
        if (centres.length < 2) return;
        const base = allocate(centres, candidates);
        if (!base.ok) return;
        const cancelled = centres[pick % centres.length]!.id;
        const byCandidate = new Map(candidates.map((c) => [c.id, c]));
        let after: ReturnType<typeof moveDisplaced>;
        try {
          after = moveDisplaced(centres, base.assignments, cancelled, byCandidate);
        } catch {
          return; // no room left anywhere: the amendment is refused as a whole (nothing half-moved)
        }
        expect(moveDisplaced(centres, base.assignments, cancelled, byCandidate)).toEqual(after); // deterministic
        const before = new Map(base.assignments.map((a) => [a.candidateId, a]));
        expect(after).toHaveLength(base.assignments.length);
        const byId = new Map(centres.map((c) => [c.id, c]));
        for (const a of after) {
          const old = before.get(a.candidateId)!;
          if (old.centreId !== cancelled) expect(a).toEqual(old); // nobody else is disturbed
          expect(a.centreId).not.toBe(cancelled);
          const c = byId.get(a.centreId)!;
          expect(a.seatNo).toBeLessThanOrEqual(c.capacity);
          if (a.needsScribe) expect(a.scribeRoom).toBe(true);
          if (a.needsGroundFloor) expect(a.groundFloor).toBe(true);
        }
        expect(new Set(after.map((a) => `${a.centreId}|${a.shift}|${a.seatNo}`)).size).toBe(after.length);
      }),
      { numRuns: 300 },
    );
  });

  it("the hash ignores list order but changes when any seat changes", () => {
    const a = { candidateId: "x", centreId: "C1", shift: 1 as const, seatNo: 1, groundFloor: false, scribeRoom: false, needsGroundFloor: false, needsScribe: false, prefRank: 1 as const };
    const b = { ...a, candidateId: "y", seatNo: 2 };
    expect(hashAssignments([a, b])).toBe(hashAssignments([b, a]));
    expect(hashAssignments([a, b])).not.toBe(hashAssignments([a, { ...b, seatNo: 3 }]));
  });
});

/** Deterministic shuffle (so a failing case can be replayed). */
function shuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed >>> 0 || 1;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

describe("centre cancellations in sequence (property-based)", () => {
  it("never moves anyone into any cancelled centre, however many cancel one after another (200 random sequences)", () => {
    fc.assert(
      fc.property(centresArb, candidatesArb, fc.array(fc.nat(7), { minLength: 2, maxLength: 4 }), (centres, candidates, picks) => {
        const first = allocate(centres, candidates);
        if (!first.ok) return;
        const byId = new Map(candidates.map((c) => [c.id, c]));
        const cancelled = new Set<string>();
        let seats = first.assignments;
        for (const pick of picks) {
          const centre = centres[pick % centres.length]!.id;
          if (cancelled.has(centre)) continue;
          try {
            seats = moveDisplaced(centres, seats, centre, byId, cancelled);
          } catch {
            return; // refused as a whole: no suitable seat left, nothing changes
          }
          cancelled.add(centre);
          expect(seats.filter((a) => cancelled.has(a.centreId))).toEqual([]);
          expect(seats).toHaveLength(candidates.length);
          expect(new Set(seats.map((a) => `${a.centreId}|${a.shift}|${a.seatNo}`)).size).toBe(seats.length);
        }
      }),
      { numRuns: 200, seed: 42 },
    );
  });
});
