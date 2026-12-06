import { Help } from "../help.js";
import { useEffect, useState } from "react";
import type { PageProps } from "../main.js";
import { dateTime, getJson, type KeySet } from "../data.js";

interface Answer { q: number; accepted: string; dropped: boolean }

/**
 * The published answer keys of an exam, per shift (each shift has its own paper). A revised key is shown against the
 * provisional one, so candidates see exactly which answers changed and which questions were dropped.
 */
export function AnswerKeys({ exam }: PageProps) {
  const [keys, setKeys] = useState<KeySet[] | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [shift, setShift] = useState(1);
  const [answers, setAnswers] = useState<Answer[] | null>(null);
  const [first, setFirst] = useState<Answer[] | null>(null);

  useEffect(() => {
    if (!exam) return;
    setKeys(null);
    void getJson<KeySet[]>(`/public/answer-keys/${encodeURIComponent(exam.id)}`).then((k) => {
      setKeys(k ?? []);
      setVersion(k && k.length > 0 ? k.at(-1)!.version : null);
    });
  }, [exam]);
  useEffect(() => {
    if (!exam || version === null) return;
    const base = `/public/answer-keys/${encodeURIComponent(exam.id)}`;
    setAnswers(null);
    void getJson<Answer[]>(`${base}/${version}/${shift}`).then(setAnswers);
    void (version > 1 ? getJson<Answer[]>(`${base}/1/${shift}`) : Promise.resolve(null)).then(setFirst);
  }, [exam, version, shift]);

  if (!exam) return null;
  const chosen = keys?.find((k) => k.version === version);
  const shifts = exam.schedule.shifts.map((s) => s.shift);
  const before = new Map((first ?? []).map((a) => [a.q, a]));
  const changed = (a: Answer) => {
    const b = before.get(a.q);
    return b !== undefined && (b.accepted !== a.accepted || b.dropped !== a.dropped);
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Answer key</h1>
          <p>Each shift has its own paper. Correct +1, wrong -0.25, blank 0. A dropped question gives everyone +1.</p>
        </div>
      </div>
      <Help steps={[<>Choose the key version and the shift. Each shift has its own paper.</>, <>The <strong>provisional</strong> key comes first. Candidates may object to its answers (see Objections).</>, <>After the experts decide, the <strong>final</strong> key is published. Changed and dropped questions are highlighted.</>, <>Marking: correct +1, wrong -0.25, blank 0. A dropped question gives everyone +1.</>]} />
      {keys && keys.length === 0 && <div className="card"><p>No answer key has been published for this exam yet.</p></div>}
      {keys && keys.length > 0 && (
        <div className="card">
          <div className="inline">
            <label className="field">
              Key
              <select value={version ?? ""} onChange={(e) => setVersion(Number(e.target.value))}>
                {keys.map((k) => (
                  <option key={k.version} value={k.version}>
                    Version {k.version}: {k.kind === "provisional" ? "provisional" : "final"}{k.current ? " (in use)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <div className="segmented">
              {shifts.map((s) => (
                <button key={s} type="button" className={s === shift ? "on" : ""} onClick={() => setShift(s)}>Shift {s}</button>
              ))}
            </div>
          </div>
          {chosen && <p className="note">Published {dateTime(chosen.publishedAt)}. {chosen.reason}</p>}
        </div>
      )}
      {answers && (
        <div className="card">
          <h2>
            Shift {shift}: {answers.length} questions
            {first && <span className="note"> · {answers.filter(changed).length} changed since the provisional key</span>}
          </h2>
          <div className="key-grid">
            {answers.map((a) => (
              <div key={a.q} className={`key-cell${a.dropped ? " dropped" : ""}${changed(a) ? " changed" : ""}`}>
                <span className="qn">{a.q}</span>
                <span className="ans">{a.dropped ? "Dropped" : a.accepted.split("").join(" / ")}</span>
              </div>
            ))}
          </div>
          <p className="note legend">
            <span className="key-cell changed sample" /> changed in this version · <span className="key-cell dropped sample" /> dropped: +1 for everyone ·
            two letters: either answer is accepted
          </p>
        </div>
      )}
    </>
  );
}
