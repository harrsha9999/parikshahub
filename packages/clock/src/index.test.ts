import { describe, expect, it } from "vitest";
import { ManualClock, hasReached, offsetClock } from "./index.js";

describe("clock", () => {
  it("an offset clock follows changes to its offset at once", () => {
    const base = new ManualClock("2027-03-01T04:29:00Z");
    let offset = 0;
    const clock = offsetClock(() => offset, base);

    expect(clock.now().toISOString()).toBe("2027-03-01T04:29:00.000Z");
    offset = 60_000;
    expect(clock.now().toISOString()).toBe("2027-03-01T04:30:00.000Z");
  });

  it("hasReached is false one millisecond before the minute and true at it", () => {
    const publishAt = new Date("2027-03-01T04:30:00Z");
    const clock = new ManualClock("2027-03-01T04:29:59.999Z");

    expect(hasReached(clock, publishAt)).toBe(false);
    clock.advance(1);
    expect(hasReached(clock, publishAt)).toBe(true);
  });

  it("a manual clock refuses to move backwards by accident", () => {
    const clock = new ManualClock("2027-03-01T00:00:00Z");
    expect(() => clock.advance(-1)).toThrow(RangeError);
  });
});
