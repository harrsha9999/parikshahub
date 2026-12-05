/**
 * The only way any ParikshaHub code may ask what time it is.
 *
 * The brief: "Time is something your system can be told, so the publication minute and deadlines can be tested
 * without waiting." Code never calls `new Date()` or `Date.now()` for business decisions; it asks a Clock.
 * Each exam cycle has its own clock, so a scenario can move its time forward without touching the demo.
 */
export interface Clock {
  /** The current time as this clock sees it. */
  now(): Date;
}

/** Real time. Used when a cycle has never been told otherwise. */
export const systemClock: Clock = {
  now: () => new Date(),
};

/**
 * Real time shifted by an offset. The offset is read on every call, so a change made elsewhere (for example,
 * a scenario moving the cycle's time to the publication minute) takes effect at once.
 */
export function offsetClock(readOffsetMs: () => number, base: Clock = systemClock): Clock {
  return {
    now: () => new Date(base.now().getTime() + readOffsetMs()),
  };
}

/** A clock that stands still until told to move. For unit tests. */
export class ManualClock implements Clock {
  private current: number;

  constructor(start: Date | string) {
    this.current = new Date(start).getTime();
  }

  now(): Date {
    return new Date(this.current);
  }

  set(to: Date | string): void {
    this.current = new Date(to).getTime();
  }

  advance(ms: number): void {
    if (ms < 0) {
      throw new RangeError("A clock only moves forward; use set() to jump back on purpose.");
    }
    this.current += ms;
  }
}

/** True once the clock has reached the given instant. The publication gate reads exactly this. */
export function hasReached(clock: Clock, instant: Date): boolean {
  return clock.now().getTime() >= instant.getTime();
}
