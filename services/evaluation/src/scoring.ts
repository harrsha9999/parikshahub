import type { PoolClient } from "pg";
import type { Clock } from "@ph/clock";
import { sendJob, type Cause } from "@ph/messaging";
import { config, QUEUES } from "./config.js";

/**
 * Scoring rules from the brief, in integer quarter-marks (so no floating point ever touches a mark):
 *   correct +1 (4), wrong -0.25 (-1), blank 0, dropped question +1 (4) for everyone whatever they marked,
 *   a question with more than one correct answer accepts any of them,
 *   more than one bubble marked ("*") counts as wrong (our decision; usual OMR practice).
 */
export interface KeyQuestion {
  accepted: string;
  dropped: boolean;
}

export interface SheetScore {
  rawQuarters: number;
  correct: number;
  wrong: number;
  blank: number;
  droppedAwarded: number;
  /** One letter per question: C correct, W wrong, B blank, D dropped. */
  outcome: string;
}

export function scoreSheet(responses: string, key: readonly KeyQuestion[]): SheetScore {
  if (responses.length !== 150 || key.length !== 150) throw new Error("150 responses and 150 key entries required");
  let correct = 0;
  let wrong = 0;
  let blank = 0;
  let droppedAwarded = 0;
  let outcome = "";
  for (let q = 0; q < 150; q++) {
    const k = key[q]!;
    const r = responses[q]!;
    if (k.dropped) {
      droppedAwarded++;
      outcome += "D";
    } else if (r === "-") {
      blank++;
      outcome += "B";
    } else if (r !== "*" && k.accepted.includes(r)) {
      correct++;
      outcome += "C";
    } else {
      wrong++;
      outcome += "W";
    }
  }
  return { rawQuarters: 4 * (correct + droppedAwarded) - wrong, correct, wrong, blank, droppedAwarded, outcome };
}

/** Key versions never change once written, so a process can keep them in memory. */
const keyCache = new Map<string, Map<number, KeyQuestion[]>>();

export async function loadKey(tx: PoolClient, cycleId: string, version: number): Promise<Map<number, KeyQuestion[]>> {
  const cacheKey = `${cycleId}|${version}`;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;
  const { rows } = await tx.query<{ shift: number; question_no: number; accepted: string; dropped: boolean }>(
    `select shift, question_no, accepted, dropped from answer_keys where cycle_id = $1 and key_version = $2
      order by shift, question_no`,
    [cycleId, version],
  );
  const byShift = new Map<number, KeyQuestion[]>();
  for (const r of rows) {
    const list = byShift.get(r.shift) ?? [];
    list[r.question_no - 1] = { accepted: r.accepted, dropped: r.dropped };
    byShift.set(r.shift, list);
  }
  if (byShift.size !== 3 || [...byShift.values()].some((l) => l.filter(Boolean).length !== 150)) {
    throw new Error(`key ${cycleId} v${version} is incomplete`);
  }
  keyCache.set(cacheKey, byShift);
  return byShift;
}

/**
 * Score sheets against one key version, inside the caller's transaction. Sheets not in "read" state (flagged
 * absent, in review, quarantined) are skipped; a sheet already scored for this version is left alone (primary key),
 * so a redelivered batch after a crash scores nothing twice.
 */
export async function scoreSheets(tx: PoolClient, cycleId: string, keyVersion: number, sheetIds: string[], clock: Clock) {
  const key = await loadKey(tx, cycleId, keyVersion);
  const { rows } = await tx.query<{ id: string; candidate_id: string; shift: number; sha256: string; responses: string }>(
    `select s.id, s.candidate_id, s.shift, s.sha256, s.responses
       from sheets s
      where s.id = any($1::uuid[]) and s.status = 'read'
        and not exists (select 1 from scores x where x.sheet_id = s.id and x.key_version = $2)`,
    [sheetIds, keyVersion],
  );
  if (rows.length === 0) return { scored: 0, skipped: sheetIds.length };
  const results = rows.map((s) => ({ s, r: scoreSheet(s.responses, key.get(s.shift)!) }));
  await tx.query(
    `insert into scores (sheet_id, key_version, cycle_id, candidate_id, shift, sheet_sha256, raw_quarters, correct,
                         wrong, blank, dropped_awarded, outcome, scored_at)
     select sid, $2, $3, cid, sh, sha, rq, c, w, b, d, o, $4
       from unnest($1::uuid[], $5::uuid[], $6::smallint[], $7::text[], $8::int[], $9::smallint[], $10::smallint[],
                   $11::smallint[], $12::smallint[], $13::text[]) as t(sid, cid, sh, sha, rq, c, w, b, d, o)
     on conflict do nothing`,
    [
      results.map((x) => x.s.id),
      keyVersion,
      cycleId,
      clock.now(),
      results.map((x) => x.s.candidate_id),
      results.map((x) => x.s.shift),
      results.map((x) => x.s.sha256),
      results.map((x) => x.r.rawQuarters),
      results.map((x) => x.r.correct),
      results.map((x) => x.r.wrong),
      results.map((x) => x.r.blank),
      results.map((x) => x.r.droppedAwarded),
      results.map((x) => x.r.outcome),
    ],
  );
  return { scored: rows.length, skipped: sheetIds.length - rows.length };
}

/** The cycle's current key version, or null before any key exists. */
export async function currentKeyVersion(tx: PoolClient, cycleId: string): Promise<number | null> {
  const { rows } = await tx.query<{ version: number }>(
    `select version from key_sets where cycle_id = $1 and current`,
    [cycleId],
  );
  return rows[0]?.version ?? null;
}

/** Queue scoring for one sheet against the current key (if any), inside the caller's transaction. */
export async function queueScoring(tx: PoolClient, cycleId: string, sheetId: string, cause: Cause, clock: Clock) {
  // Take turns with key publication (which holds this lock exclusively). Without it a sheet read at the same moment a
  // key is published is missed by both: ingest sees no key yet, and the key's "score every read sheet" does not see
  // this sheet yet. Found by the random upload-sequence test. Shared mode: many sheets are read in parallel.
  await tx.query(`select pg_advisory_xact_lock_shared(hashtext('keyset:' || $1))`, [cycleId]);
  const version = await currentKeyVersion(tx, cycleId);
  if (version === null) return;
  await sendJob(
    tx,
    QUEUES.score,
    { type: "evaluation.score_sheets", cycleId, aggregateId: sheetId, data: { keyVersion: version, sheetIds: [sheetId] } },
    cause,
    clock,
  );
}

/**
 * Queue every readable sheet not yet scored for this key version, in batches. Used when a key is published or
 * revised (re-scoring). Reads ids page by page so 9 lakh sheets never sit in one result.
 */
export async function queueScoreAll(tx: PoolClient, cycleId: string, keyVersion: number, cause: Cause, clock: Clock) {
  let after = "00000000-0000-0000-0000-000000000000";
  let sheets = 0;
  let batches = 0;
  for (;;) {
    const { rows } = await tx.query<{ id: string }>(
      `select s.id from sheets s
        where s.cycle_id = $1 and s.status = 'read' and s.id > $3
          and not exists (select 1 from scores x where x.sheet_id = s.id and x.key_version = $2)
        order by s.id limit $4`,
      [cycleId, keyVersion, after, config.scoreBatchSize],
    );
    if (rows.length === 0) break;
    const ids = rows.map((r) => r.id);
    await sendJob(
      tx,
      QUEUES.score,
      { type: "evaluation.score_sheets", cycleId, aggregateId: ids[0]!, data: { keyVersion, sheetIds: ids } },
      cause,
      clock,
    );
    sheets += ids.length;
    batches++;
    after = ids[ids.length - 1]!;
  }
  return { sheets, batches };
}
