import { offsetClock, systemClock, type Clock } from "@ph/clock";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";

/**
 * Each exam cycle has its own clock: real time plus the offset registration announced (cycle.clock_set).
 * The brief: "Time is something your system can be told, so the publication minute and deadlines can be tested
 * without waiting." Every service that decides something by time asks for the cycle's clock, never the wall clock.
 */
export const CYCLE_CLOCK_SET = "cycle.clock_set";

const clockSet = z.object({ cycleId: z.string(), offsetMs: z.number(), setAt: z.number() });

/** Follow a cycle.clock_set event. A late, older setting never replaces a newer one. */
export async function recordCycleClock(tx: PoolClient, data: unknown): Promise<void> {
  const d = clockSet.parse(data);
  await tx.query(
    `insert into cycle_clocks (cycle_id, offset_ms, set_at) values ($1, $2, $3)
     on conflict (cycle_id) do update set offset_ms = excluded.offset_ms, set_at = excluded.set_at
     where excluded.set_at > cycle_clocks.set_at`,
    [d.cycleId, d.offsetMs, d.setAt],
  );
}

/** This cycle's clock, built on `base` (the real clock in production, a manual one in unit tests). */
export async function cycleClock(db: Pool | PoolClient, cycleId: string, base: Clock = systemClock): Promise<Clock> {
  const { rows } = await db.query<{ offset_ms: string }>(`select offset_ms from cycle_clocks where cycle_id = $1`, [cycleId]);
  const offset = Number(rows[0]?.offset_ms ?? 0);
  return offsetClock(() => offset, base);
}

/** SQL for "now" on the clock of the cycle named by the given column, for deadlines checked inside a query. */
export function cycleNowSql(cycleIdColumn: string): string {
  return `(now() + coalesce((select cc.offset_ms from cycle_clocks cc where cc.cycle_id = ${cycleIdColumn}), 0) * interval '1 millisecond')`;
}
