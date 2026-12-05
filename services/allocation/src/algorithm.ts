import { createHash } from "node:crypto";

/**
 * The allocation algorithm: a pure function (no database, no clock, no randomness), so the same input always gives
 * the same output. Every ordering ends in a tie-break on an id, so nothing depends on chance or on the order rows
 * happened to arrive in.
 *
 * Rules (from the brief, plus our documented decisions):
 *  1. Candidates who need a ground-floor seat or a scribe go first, so the few special seats go to them.
 *  2. Then preference rounds: everyone's 1st district (in application-time order), then everyone's 2nd, then 3rd.
 *  3. Within a district: the candidate's preferred shift first (fixed per candidate, from a hash of the id, so early
 *     applicants do not all land in shift 1), then the other shifts; the centre with the most free seats of the
 *     right kind (ties by centre id); the lowest free seat number.
 *  4. If all three districts are full: any district with space (most free seats, ties by district code), flagged.
 *  5. If someone cannot be seated at all, the run fails as a whole. A partial allocation is never produced.
 */

export interface CentreInput {
  id: string;
  districtCode: string;
  capacity: number;
  groundFloorSeats: number;
  scribeSeats: number;
}

export interface CandidateInput {
  id: string;
  districtPrefs: readonly string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  /** ISO timestamp; earlier applicants are placed first within a round. */
  appliedAt: string;
}

export interface Assignment {
  candidateId: string;
  centreId: string;
  shift: 1 | 2 | 3;
  seatNo: number;
  groundFloor: boolean;
  scribeRoom: boolean;
  needsGroundFloor: boolean;
  needsScribe: boolean;
  prefRank: 0 | 1 | 2 | 3;
}

export type AllocationResult =
  | { ok: true; assignments: Assignment[]; outputHash: string; stats: AllocationStats }
  | { ok: false; reason: string; unplaced: string[] };

export interface AllocationStats {
  candidates: number;
  byPrefRank: Record<"0" | "1" | "2" | "3", number>;
  accessibilityCandidates: number;
}

export const SHIFTS = [1, 2, 3] as const;
type Shift = (typeof SHIFTS)[number];
type SeatKind = "scribe" | "ground" | "any";

/**
 * Free seats of one centre in one shift, split by kind. Seat numbers: 1..scribe are the scribe room,
 * then ground-floor seats, then upstairs (matches how the seats table is generated).
 */
class ShiftPool {
  private nextScribe: number;
  private nextGround: number;
  private nextUpper: number;
  private readonly scribeEnd: number;
  private readonly groundEnd: number;

  constructor(private readonly centre: CentreInput) {
    this.scribeEnd = centre.scribeSeats;
    this.groundEnd = centre.scribeSeats + centre.groundFloorSeats;
    this.nextScribe = 1;
    this.nextGround = this.scribeEnd + 1;
    this.nextUpper = this.groundEnd + 1;
  }

  free(kind: SeatKind): number {
    const scribe = this.scribeEnd - this.nextScribe + 1;
    const ground = this.groundEnd - this.nextGround + 1;
    const upper = this.centre.capacity - this.nextUpper + 1;
    if (kind === "scribe") return scribe;
    if (kind === "ground") return scribe + ground;
    return scribe + ground + upper;
  }

  /**
   * Take the lowest free seat of the kind needed. General candidates take upstairs seats first, then plain ground
   * floor, then the scribe room, so special seats are used by others only when nothing else is left.
   */
  take(kind: SeatKind): { seatNo: number; groundFloor: boolean; scribeRoom: boolean } | null {
    const order: Array<"scribe" | "ground" | "upper"> =
      kind === "scribe" ? ["scribe"] : kind === "ground" ? ["ground", "scribe"] : ["upper", "ground", "scribe"];
    for (const bucket of order) {
      if (bucket === "scribe" && this.nextScribe <= this.scribeEnd) {
        return { seatNo: this.nextScribe++, groundFloor: true, scribeRoom: true };
      }
      if (bucket === "ground" && this.nextGround <= this.groundEnd) {
        return { seatNo: this.nextGround++, groundFloor: true, scribeRoom: false };
      }
      if (bucket === "upper" && this.nextUpper <= this.centre.capacity) {
        return { seatNo: this.nextUpper++, groundFloor: false, scribeRoom: false };
      }
    }
    return null;
  }
}

/** A fixed preferred shift per candidate, spread evenly and independent of application time. */
export function preferredShift(candidateId: string): Shift {
  const firstByte = createHash("sha256").update(candidateId).digest()[0]!;
  return SHIFTS[firstByte % 3]!;
}

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function allocate(centres: readonly CentreInput[], candidates: readonly CandidateInput[]): AllocationResult {
  // pools[district] -> list of { centre, shifts } sorted by centre id
  const pools = new Map<string, Array<{ centre: CentreInput; shifts: Record<Shift, ShiftPool> }>>();
  for (const centre of [...centres].sort((a, b) => byString(a.id, b.id))) {
    const list = pools.get(centre.districtCode) ?? [];
    list.push({ centre, shifts: { 1: new ShiftPool(centre), 2: new ShiftPool(centre), 3: new ShiftPool(centre) } });
    pools.set(centre.districtCode, list);
  }
  const districtCodes = [...pools.keys()].sort(byString);

  const kindOf = (c: CandidateInput): SeatKind => (c.needsScribe ? "scribe" : c.needsGroundFloor ? "ground" : "any");

  function pickSeat(c: CandidateInput, district: string, rank: Assignment["prefRank"]): Assignment | null {
    const list = pools.get(district);
    if (!list) return null;
    const kind = kindOf(c);
    const first = preferredShift(c.id);
    const shiftOrder = [first, ...SHIFTS.filter((s) => s !== first)];
    for (const shift of shiftOrder) {
      let best: { pool: ShiftPool; centre: CentreInput; free: number } | null = null;
      for (const { centre, shifts } of list) {
        const pool = shifts[shift];
        const free = pool.free(kind);
        // Strictly greater keeps the earlier centre id on ties (list is sorted by id).
        if (free > 0 && (!best || free > best.free)) best = { pool, centre, free };
      }
      if (best) {
        const seat = best.pool.take(kind)!;
        return {
          candidateId: c.id,
          centreId: best.centre.id,
          shift,
          ...seat,
          needsGroundFloor: c.needsGroundFloor || c.needsScribe,
          needsScribe: c.needsScribe,
          prefRank: rank,
        };
      }
    }
    return null;
  }

  const byTime = (a: CandidateInput, b: CandidateInput) => byString(a.appliedAt, b.appliedAt) || byString(a.id, b.id);
  const special = candidates.filter((c) => c.needsGroundFloor || c.needsScribe).sort(byTime);
  const general = candidates.filter((c) => !c.needsGroundFloor && !c.needsScribe).sort(byTime);

  const assignments: Assignment[] = [];
  const placed = new Set<string>();

  // 1. Accessibility first: their own preferences in order, then any district.
  for (const c of special) {
    let a: Assignment | null = null;
    for (let i = 0; i < 3 && !a; i++) a = pickSeat(c, c.districtPrefs[i]!, (i + 1) as 1 | 2 | 3);
    for (const d of districtCodes) {
      if (a) break;
      a = pickSeat(c, d, 0);
    }
    if (a) {
      assignments.push(a);
      placed.add(c.id);
    }
  }

  // 2. Preference rounds for everyone else.
  let waiting = general;
  for (let round = 0; round < 3; round++) {
    const next: CandidateInput[] = [];
    for (const c of waiting) {
      const a = pickSeat(c, c.districtPrefs[round]!, (round + 1) as 1 | 2 | 3);
      if (a) {
        assignments.push(a);
        placed.add(c.id);
      } else next.push(c);
    }
    waiting = next;
  }

  // 3. Outside preferences: the district with the most free seats, ties by code.
  for (const c of waiting) {
    const ranked = districtCodes
      .map((d) => ({ d, free: pools.get(d)!.reduce((n, p) => n + SHIFTS.reduce((m, s) => m + p.shifts[s].free("any"), 0), 0) }))
      .filter((x) => x.free > 0)
      .sort((x, y) => y.free - x.free || byString(x.d, y.d));
    const a = ranked.length ? pickSeat(c, ranked[0]!.d, 0) : null;
    if (a) {
      assignments.push(a);
      placed.add(c.id);
    }
  }

  const unplaced = candidates.filter((c) => !placed.has(c.id)).map((c) => c.id);
  if (unplaced.length > 0) {
    return {
      ok: false,
      reason: `${unplaced.length} candidate(s) could not be given a suitable seat; nothing was allocated`,
      unplaced: unplaced.slice(0, 100),
    };
  }

  const stats: AllocationStats = {
    candidates: candidates.length,
    byPrefRank: { "0": 0, "1": 0, "2": 0, "3": 0 },
    accessibilityCandidates: special.length,
  };
  for (const a of assignments) stats.byPrefRank[String(a.prefRank) as "0"]++;

  return { ok: true, assignments, outputHash: hashAssignments(assignments), stats };
}

/**
 * An amendment: a centre is cancelled after allocation. Only its candidates move; everyone else keeps their exact
 * seat. Each displaced candidate (accessibility needs first, then by shift, seat and id) gets the free seat closest to
 * what they had: same district and shift, then same district other shifts, then their own district preferences,
 * then any district with space (flagged as outside preferences). Pure and deterministic, so replaying the same
 * amendments on the same base always gives the same result. If anyone cannot be seated, the amendment fails as a whole.
 */
export function moveDisplaced(
  centres: readonly CentreInput[],
  current: readonly Assignment[],
  cancelledCentreId: string,
  candidates: ReadonlyMap<string, CandidateInput>,
  /** Centres cancelled by earlier amendments: they have empty seats now, and nobody may be moved into them. */
  alreadyCancelled: ReadonlySet<string> = new Set(),
): Assignment[] {
  const closed = new Set([...alreadyCancelled, cancelledCentreId]);
  const byId = new Map(centres.map((c) => [c.id, c]));
  const cancelled = byId.get(cancelledCentreId);
  if (!cancelled) throw new Error(`unknown centre ${cancelledCentreId}`);
  const displaced = current.filter((a) => a.centreId === cancelledCentreId);
  const staying = current.filter((a) => a.centreId !== cancelledCentreId);

  // Free seats per centre and shift, by kind, in seat order.
  const taken = new Set(staying.map((a) => `${a.centreId}|${a.shift}|${a.seatNo}`));
  type Free = { scribe: number[]; ground: number[]; upper: number[] };
  const free = new Map<string, Free>();
  for (const c of centres) {
    if (closed.has(c.id)) continue;
    for (const shift of SHIFTS) {
      const f: Free = { scribe: [], ground: [], upper: [] };
      for (let n = 1; n <= c.capacity; n++) {
        if (taken.has(`${c.id}|${shift}|${n}`)) continue;
        if (n <= c.scribeSeats) f.scribe.push(n);
        else if (n <= c.scribeSeats + c.groundFloorSeats) f.ground.push(n);
        else f.upper.push(n);
      }
      free.set(`${c.id}|${shift}`, f);
    }
  }
  const countFor = (f: Free, kind: SeatKind) =>
    kind === "scribe" ? f.scribe.length : kind === "ground" ? f.scribe.length + f.ground.length : f.scribe.length + f.ground.length + f.upper.length;
  const take = (f: Free, kind: SeatKind) => {
    const order: Array<keyof Free> = kind === "scribe" ? ["scribe"] : kind === "ground" ? ["ground", "scribe"] : ["upper", "ground", "scribe"];
    for (const bucket of order) {
      const n = f[bucket].shift();
      if (n !== undefined) return { seatNo: n, groundFloor: bucket !== "upper", scribeRoom: bucket === "scribe" };
    }
    return null;
  };
  const centresIn = (district: string) => centres.filter((c) => c.districtCode === district && !closed.has(c.id)).sort((a, b) => byString(a.id, b.id));
  const districts = [...new Set(centres.map((c) => c.districtCode))].sort(byString);

  const order = (a: Assignment) => (a.needsScribe || a.needsGroundFloor ? 0 : 1);
  const queue = [...displaced].sort((a, b) => order(a) - order(b) || a.shift - b.shift || a.seatNo - b.seatNo || byString(a.candidateId, b.candidateId));
  const moved: Assignment[] = [];
  for (const old of queue) {
    const cand = candidates.get(old.candidateId);
    const kind: SeatKind = old.needsScribe ? "scribe" : old.needsGroundFloor ? "ground" : "any";
    const prefs = cand?.districtPrefs ?? [];
    const attempts: Array<{ district: string; shifts: readonly Shift[] }> = [
      { district: cancelled.districtCode, shifts: [old.shift] },
      { district: cancelled.districtCode, shifts: SHIFTS.filter((s) => s !== old.shift) },
      ...prefs.map((d) => ({ district: d, shifts: [old.shift, ...SHIFTS.filter((s) => s !== old.shift)] as Shift[] })),
      ...districts.map((d) => ({ district: d, shifts: [old.shift, ...SHIFTS.filter((s) => s !== old.shift)] as Shift[] })),
    ];
    let placed: Assignment | null = null;
    for (const attempt of attempts) {
      if (placed) break;
      for (const shift of attempt.shifts) {
        let best: { c: CentreInput; f: Free; n: number } | null = null;
        for (const c of centresIn(attempt.district)) {
          const f = free.get(`${c.id}|${shift}`)!;
          const n = countFor(f, kind);
          if (n > 0 && (!best || n > best.n)) best = { c, f, n };
        }
        if (!best) continue;
        const seat = take(best.f, kind)!;
        const rank = prefs.indexOf(best.c.districtCode);
        placed = { ...old, centreId: best.c.id, shift, ...seat, prefRank: (rank >= 0 ? rank + 1 : 0) as Assignment["prefRank"] };
        break;
      }
    }
    if (!placed) throw new Error(`no suitable free seat for candidate ${old.candidateId} after cancelling ${cancelledCentreId}`);
    moved.push(placed);
  }
  return [...staying, ...moved];
}

/** Fingerprint of a result: the same assignments give the same hash, whatever order they are listed in. */
export function hashAssignments(assignments: readonly Assignment[]): string {
  const lines = assignments
    .map((a) => `${a.candidateId}|${a.centreId}|${a.shift}|${a.seatNo}`)
    .sort(byString);
  const hash = createHash("sha256");
  for (const line of lines) hash.update(line).update("\n");
  return hash.digest("hex");
}
