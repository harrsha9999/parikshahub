import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { scoreSheet, type KeyQuestion } from "./scoring.js";

const plainKey = (letters: string): KeyQuestion[] => [...letters].map((a) => ({ accepted: a, dropped: false }));
const KEY = "ABCD".repeat(37) + "AB"; // 150

describe("scoring rules (brief: +1, -0.25, 0; dropped +1 for all; any of several correct answers)", () => {
  it("scores correct, wrong, blank and double-marked answers", () => {
    const responses = "A" + "A" + "-" + "*" + KEY.slice(4); // q1 right, q2 wrong, q3 blank, q4 double-marked
    const s = scoreSheet(responses, plainKey(KEY));
    expect(s.correct).toBe(147);
    expect(s.wrong).toBe(2);
    expect(s.blank).toBe(1);
    expect(s.rawQuarters).toBe(147 * 4 - 2); // 146.5 marks
    expect(s.outcome.slice(0, 4)).toBe("CWBW");
  });

  it("gives everyone the mark for a dropped question, whatever they marked", () => {
    const key = plainKey(KEY);
    key[9] = { accepted: "", dropped: true };
    for (const r of ["A", "B", "-", "*"]) {
      const responses = KEY.slice(0, 9) + r + KEY.slice(10);
      const s = scoreSheet(responses, key);
      expect(s.droppedAwarded).toBe(1);
      expect(s.rawQuarters).toBe(150 * 4);
      expect(s.outcome[9]).toBe("D");
    }
  });

  it("accepts any of several correct answers", () => {
    const key = plainKey(KEY);
    key[0] = { accepted: "AC", dropped: false };
    expect(scoreSheet("C" + KEY.slice(1), key).correct).toBe(150);
    expect(scoreSheet("B" + KEY.slice(1), key).wrong).toBe(1);
  });

  it("always balances: correct + wrong + blank + dropped = 150, and marks follow from the counts", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom("A", "B", "C", "D", "-", "*"), minLength: 150, maxLength: 150 }),
        fc.array(fc.integer({ min: 0, max: 149 }), { maxLength: 5 }),
        (responses, droppedQs) => {
          const key = plainKey(KEY);
          for (const q of droppedQs) key[q] = { accepted: "", dropped: true };
          const s = scoreSheet(responses, key);
          expect(s.correct + s.wrong + s.blank + s.droppedAwarded).toBe(150);
          expect(s.rawQuarters).toBe(4 * (s.correct + s.droppedAwarded) - s.wrong);
          expect(s.rawQuarters).toBeGreaterThanOrEqual(-150);
          expect(s.rawQuarters).toBeLessThanOrEqual(600);
        },
      ),
      { numRuns: 500 },
    );
  });
});
