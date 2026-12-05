import { offsetClock, type Clock } from "@ph/clock";
import type { PoolClient, Pool } from "pg";

/**
 * Each exam cycle has its own clock: real time plus the cycle's offset. Moving a scenario's cycle to "an hour later"
 * or to the publication minute changes only that cycle.
 */
export async function clockFor(db: Pool | PoolClient, cycleId: string): Promise<Clock> {
  const { rows } = await db.query<{ clock_offset_ms: string }>(`select clock_offset_ms from cycles where id = $1`, [
    cycleId,
  ]);
  if (!rows[0]) throw new NotFound(`no cycle ${cycleId}`);
  const offset = Number(rows[0].clock_offset_ms);
  return offsetClock(() => offset);
}

export class NotFound extends Error {
  override readonly name = "NotFound";
}

export class Conflict extends Error {
  override readonly name = "Conflict";
}
