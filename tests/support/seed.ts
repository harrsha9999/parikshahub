/**
 * One source of randomness for every test: ids, phone numbers and generated data all come from SEED (default 42),
 * so a run can be repeated. The databases keep earlier runs' data, so each run also carries RUN_ID (random unless
 * given) to keep its exams and ids apart. SEED=42 RUN_ID=abc123 on a fresh database replays a run exactly; the
 * scenario runner prints both.
 */
import { createHash, randomBytes } from "node:crypto";

export const SEED = Number(process.env.SEED ?? 42);
export const RUN_ID = (process.env.RUN_ID ??= randomBytes(3).toString("hex"));

let counter = 0;
const digest = (n: number) => createHash("sha256").update(`${SEED}|${RUN_ID}|${n}`).digest();

/** A UUID (version 4 layout) from the seed: the same sequence for the same SEED and RUN_ID. */
export function randomUUID(): string {
  const b = digest(counter++);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.subarray(0, 16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A number in [0, 1) from the seed, in place of Math.random(). */
export function random(): number {
  return digest(counter++).readUInt32BE(0) / 2 ** 32;
}
