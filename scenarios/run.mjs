#!/usr/bin/env node
/**
 * The scenario runner: one command runs any scenario end to end against the running system, injects its faults,
 * then checks every invariant and prints the report.
 *
 *   docker compose run --rm scenario 4                 scenario 4
 *   docker compose run --rm scenario 4 7 10 --seed 42  several, with a seed for the generated data
 *   docker compose run --rm scenario all               every scenario, in order
 *   docker compose run --rm scenario list              what each number does
 *
 * Against the live deployment: run the same command on the server (it then drives the live containers).
 * Exit code 0 only if every scenario passed and every invariant holds.
 */
import { spawnSync } from "node:child_process";

const SCENARIOS = {
  1: ["Payment: gateway times out, success callback twice, one an hour late", "tests/scenarios/s01-payment.test.ts", "scenario 1:"],
  2: ["Allocation for the whole cohort; no overfill, needs met, identical on rerun", "tests/scenarios/s02-allocation.test.ts", "scenario 2:"],
  3: ["Centre with ~900 candidates cancels; only they move; cards reissued; told once", "tests/scenarios/s03-centre-cancelled.test.ts", "scenario 3:"],
  4: ["Admit card generation with a worker killed halfway: no gaps, no duplicates", "tests/scenarios/s04-s05-s06-admit-cards.test.ts", "scenario 4:"],
  5: ["Photo update: only that card regenerated, ahead of the bulk run", "tests/scenarios/s04-s05-s06-admit-cards.test.ts", "scenario 5:"],
  6: ["Thousands check their card during generation", "tests/scenarios/s04-s05-s06-admit-cards.test.ts", "scenario 6:"],
  7: ["Upload breaks halfway and resumes; another hub uploads the same batch twice", "tests/scenarios/s07-s08-s11-s15-s16-sheets.test.ts", "scenario 7:"],
  8: ["Unreadable sheets go to people; scoring continues; normalisation waits", "tests/scenarios/s07-s08-s11-s15-s16-sheets.test.ts", "scenarios 8 and 16"],
  9: ["12,000 objections paid; upheld ones refunded exactly once", "tests/scenarios/s09-objections.test.ts", "scenario 9:"],
  10: ["Revised key (3 changed, 1 dropped): re-score, re-normalise, explain", "tests/scenarios/s10-revised-key.test.ts", "scenario 10:|normalisation waits"],
  11: ["Scoring worker crashes halfway through re-scoring", "tests/scenarios/s07-s08-s11-s15-s16-sheets.test.ts", "scenario 11:"],
  12: ["Results at the announced minute; lookups with scoring stopped", "tests/scenarios/s12-s14-s18-results.test.ts", "scenario 12:"],
  13: ["SMS at 100/s with 2% silent drops; WhatsApp fallback; no duplicates", "tests/scenarios/s13-s14-notifications.test.ts", "scenario 13:"],
  14: ["Corrected revision; departments told, one endpoint down", "tests/scenarios/s12-s14-s18-results.test.ts tests/scenarios/s13-s14-notifications.test.ts", "scenario 12:|scenario 14 "],
  15: ["Attendance hours late and out of order; absent sheet flagged", "tests/scenarios/s07-s08-s11-s15-s16-sheets.test.ts", "scenario 15:"],
  16: ["Corrupt sheet image: quarantined, nothing blocked, someone told", "tests/scenarios/s07-s08-s11-s15-s16-sheets.test.ts", "scenarios 8 and 16"],
  17: ["One event changes shape; old and new versions side by side", "tests/scenarios/s17-event-versions.test.ts", "scenario 17:"],
  18: ["Merit list deleted; rebuilt from history; matches exactly", "tests/scenarios/s12-s14-s18-results.test.ts", "scenario 12:|scenario 14 |scenario 18:"],
};

const args = process.argv.slice(2);
const seedAt = args.indexOf("--seed");
const seed = seedAt >= 0 ? args[seedAt + 1] : "2027";
// One run id for every scenario in this run; SEED + RUN_ID on a fresh database replays it exactly.
const runId = process.env.RUN_ID ?? (await import("node:crypto")).randomBytes(3).toString("hex");
console.log(`seed ${seed}, run id ${runId} (repeat with: SEED=${seed} RUN_ID=${runId})`);
const picked = args.filter((a, i) => i !== seedAt && i !== seedAt + 1);
if (picked.length === 0 || picked[0] === "list") {
  for (const [n, [what]] of Object.entries(SCENARIOS)) console.log(`${n.padStart(2)}  ${what}`);
  process.exit(picked[0] === "list" ? 0 : 2);
}
const numbers = picked[0] === "all" ? Object.keys(SCENARIOS).map(Number) : picked.map(Number);
for (const n of numbers) if (!SCENARIOS[n]) { console.error(`unknown scenario ${n}`); process.exit(2); }

const outcome = [];
for (const n of numbers) {
  const [what, files, pattern] = SCENARIOS[n];
  console.log(`\n=== scenario ${n}: ${what} (seed ${seed}) ===`);
  const started = Date.now();
  const run = spawnSync("npx", ["vitest", "run", ...files.split(" "), "-t", pattern, "--silent=false"], {
    stdio: "inherit",
    // Scenarios share test files (14 and 18 re-run 12's): each gets its own ids, still fixed by seed + run id.
    env: { ...process.env, SEED: seed, RUN_ID: `${runId}-${n}`, LOG_LEVEL: "warn" },
  });
  outcome.push({ n, what, passed: run.status === 0, seconds: Math.round((Date.now() - started) / 1000) });
}

// Then check every invariant across every service.
const ops = process.env.OPS_URL ?? "http://ops:3000";
let report;
try {
  report = await (await fetch(`${ops}/invariants`, { signal: AbortSignal.timeout(300_000) })).json();
} catch (err) {
  report = { ok: false, checks: [{ invariant: 0, name: `ops unreachable: ${err.message}`, ok: false, detail: "", service: "ops" }] };
}

console.log("\n=== scenarios ===");
for (const o of outcome) console.log(`${o.passed ? "PASS" : "FAIL"}  ${String(o.n).padStart(2)}  ${o.what}  (${o.seconds}s)`);
console.log("\n=== invariants (all services, all cycles) ===");
for (const c of report.checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${String(c.invariant).padStart(2)}  [${c.service}] ${c.name}${c.ok ? "" : `: ${c.detail}`}`);
const ok = outcome.every((o) => o.passed) && report.ok;
console.log(`\n${ok ? "ALL PASSED" : "SOMETHING FAILED"}`);
process.exit(ok ? 0 : 1);
