import type { Pool } from "pg";
import { HttpError } from "./sheets.js";

/**
 * "Why did my marks change?" (helpdesk, scenario 10). Compares a candidate's result under two key versions,
 * question by question, and explains each difference in plain words, with the raw and normalised marks before and
 * after and the statistics behind them.
 */
const MARK: Record<string, number> = { C: 1, W: -0.25, B: 0, D: 1 };
const WORD: Record<string, string> = { C: "correct", W: "wrong", B: "blank", D: "dropped (mark given to all)" };
const fmt = (n: number) => (n > 0 ? `+${n.toFixed(2)}` : n.toFixed(2));

export async function explainChange(pool: Pool, candidateId: string, fromVersion?: number, toVersion?: number) {
  const scored = await pool.query<{ key_version: number; shift: number; raw_quarters: number; outcome: string; cycle_id: string; sheet_id: string }>(
    `select key_version, shift, raw_quarters, outcome, cycle_id, sheet_id from scores where candidate_id = $1 order by key_version`,
    [candidateId],
  );
  if (scored.rowCount! < 1) throw new HttpError(404, "no marks for this candidate yet");
  const versions = scored.rows.map((r) => r.key_version);
  const to = toVersion ?? versions[versions.length - 1]!;
  const from = fromVersion ?? versions.filter((v) => v < to).pop();
  if (from === undefined) throw new HttpError(409, "there is only one key version; nothing has changed");
  const a = scored.rows.find((r) => r.key_version === from);
  const b = scored.rows.find((r) => r.key_version === to);
  if (!a || !b) throw new HttpError(404, "this candidate has no score for one of those key versions");

  const { cycle_id: cycleId, shift, sheet_id: sheetId } = b;
  const sheet = await pool.query<{ responses: string }>(`select responses from sheets where id = $1`, [sheetId]);
  const responses = sheet.rows[0]!.responses;
  const keys = await pool.query<{ key_version: number; question_no: number; accepted: string; dropped: boolean }>(
    `select key_version, question_no, accepted, dropped from answer_keys
      where cycle_id = $1 and shift = $2 and key_version = any($3::int[])`,
    [cycleId, shift, [from, to]],
  );
  const key = (v: number, q: number) => keys.rows.find((k) => k.key_version === v && k.question_no === q)!;

  const questions = [];
  for (let q = 1; q <= 150; q++) {
    const before = a.outcome[q - 1]!;
    const after = b.outcome[q - 1]!;
    const kA = key(from, q);
    const kB = key(to, q);
    if (before === after && kA.accepted === kB.accepted && kA.dropped === kB.dropped) continue;
    const answered = responses[q - 1] === "-" ? "left it blank" : responses[q - 1] === "*" ? "marked more than one bubble" : `answered ${responses[q - 1]}`;
    const keyChange = kB.dropped
      ? "question dropped"
      : kA.dropped
        ? `question restored with answer ${kB.accepted}`
        : `key changed ${kA.accepted} -> ${kB.accepted}`;
    questions.push({
      question: q,
      yourAnswer: responses[q - 1],
      before: { accepted: kA.dropped ? null : kA.accepted, result: WORD[before], marks: MARK[before] },
      after: { accepted: kB.dropped ? null : kB.accepted, result: WORD[after], marks: MARK[after] },
      explanation: `Q${q}: ${keyChange}. You ${answered}: ${WORD[before]} (${fmt(MARK[before]!)}) -> ${WORD[after]} (${fmt(MARK[after]!)})`,
    });
  }

  const norm = async (keyVersion: number) => {
    const { rows } = await pool.query<{ norm_version: number; normalised_centi: number; stats: string }>(
      `select m.norm_version, m.normalised_centi, v.stats
         from normalised_marks m join normalisation_versions v on v.cycle_id = m.cycle_id and v.version = m.norm_version
        where m.candidate_id = $1 and m.key_version = $2 order by m.norm_version desc limit 1`,
      [candidateId, keyVersion],
    );
    if (!rows[0]) return null;
    const stats = JSON.parse(rows[0].stats);
    return {
      normVersion: rows[0].norm_version,
      normalised: rows[0].normalised_centi / 100,
      shiftMean: stats.shifts[String(shift)].mean,
      shiftSd: stats.shifts[String(shift)].sd,
      overallMean: stats.overall.mean,
      overallSd: stats.overall.sd,
    };
  };

  return {
    candidateId,
    shift,
    from: { keyVersion: from, raw: a.raw_quarters / 4, normalisation: await norm(from) },
    to: { keyVersion: to, raw: b.raw_quarters / 4, normalisation: await norm(to) },
    rawChange: (b.raw_quarters - a.raw_quarters) / 4,
    questionsChanged: questions.length,
    questions,
    note:
      "Normalised marks can change even if your raw marks did not: the revised key changed other candidates' raw marks, " +
      "which moves the shift and overall averages used in the formula.",
  };
}
