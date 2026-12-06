import { Help } from "../help.js";
import { useCallback, useEffect, useState } from "react";
import type { PageProps } from "../main.js";
import { useExamNotices } from "../data.js";
import { CandidateSignIn, Checkout, mine, problem, rupees, useCandidate, type Who } from "../candidate.js";

const FEE_PAISE = 10_000; // Rs 100 per question (brief); evaluation charges exactly this, and refunds it if upheld.
interface Row { shift: number; questionNo: number; claimedAnswer: string }

/**
 * Object to answers in the provisional key: Rs 100 per question, refunded for every objection the experts uphold.
 * The candidate sees each question's decision here once it is made.
 */
export function Objections({ exam }: PageProps) {
  const { who, remember } = useCandidate();
  const notices = useExamNotices(exam?.id ?? null);
  if (!exam) return null;
  const current = notices?.keys.find((k) => k.current) ?? null;
  const closesAt = current?.objectionsCloseAt ? new Date(current.objectionsCloseAt) : null;
  const open = current?.kind === "provisional" && (!closesAt || closesAt.getTime() > Date.now());
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Objections</h1>
          <p>{exam.schedule.examName}. Think an answer in the provisional key is wrong? Object for {rupees(FEE_PAISE)} a question; it is refunded if the experts agree.</p>
        </div>
      </div>
      <Help steps={[<>Sign in with your applicant id and date of birth.</>, <>For each question you dispute, choose the shift and question number, and enter the answer you believe is correct: A, B, C or D; several letters if more than one is right (for example AC); or DROP if the question should be removed.</>, <>Press <strong>File</strong>, then pay Rs 100 for each question.</>, <>Subject experts decide each one. An upheld objection is refunded automatically, exactly once.</>, <>Objections are accepted only while the provisional key is current and before its closing time.</>]} />
      {notices && !open && (
        <div className="card">
          <p>
            {!current ? "No answer key has been published yet. Objections open with the provisional key."
              : current.kind === "provisional" ? `Objections closed on ${closesAt?.toLocaleString("en-IN")}.`
              : "The final (revised) answer key is published; objections are closed."}
          </p>
        </div>
      )}
      {open && closesAt && <div className="card"><p>Objections close on <strong>{closesAt.toLocaleString("en-IN")}</strong>.</p></div>}
      {!who ? <CandidateSignIn why="Objections are filed in your own name." onDone={remember} /> : <MyObjections who={who} open={open} onSignOut={() => remember(null)} />}
    </>
  );
}

function MyObjections({ who, open, onSignOut }: { who: Who; open: boolean; onSignOut: () => void }) {
  const [me, setMe] = useState<any>(null);
  const [batches, setBatches] = useState<Record<string, any>>({});
  const [rows, setRows] = useState<Row[]>([{ shift: 1, questionNo: 1, claimedAnswer: "A" }]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await mine(who);
    if (r.status !== 200) return setError(problem(r.body, r.status));
    setMe(r.body);
    const details: Record<string, any> = {};
    for (const b of r.body.objections) {
      const d = await mine(who, `/objections/${b.batchId}`);
      if (d.status === 200) details[b.batchId] = d.body;
    }
    setBatches(details);
  }, [who]);
  useEffect(() => void load(), [load]);

  const edit = (i: number, k: keyof Row) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const next = [...rows];
    next[i] = { ...next[i]!, [k]: k === "claimedAnswer" ? e.target.value.toUpperCase() : Number(e.target.value) };
    setRows(next);
  };

  async function file(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    const r = await mine(who, "/objections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items: rows }) });
    setBusy(false);
    if (r.status !== 201) return setError(problem(r.body, r.status));
    setRows([{ shift: 1, questionNo: 1, claimedAnswer: "A" }]);
    // Registration hears about the batch a moment later; it then appears below with its Pay button.
    for (let i = 0; i < 10; i++) {
      await new Promise((res) => setTimeout(res, 800));
      const m = await mine(who);
      if (m.body.objections?.some((b: any) => b.batchId === r.body.batchId)) break;
    }
    await load();
  }

  if (!me) return <div className="card"><p>{error || "Loading..."}</p></div>;
  return (
    <>
      {open && (
        <div className="card">
          <h2>New objection</h2>
          <form onSubmit={file}>
            <table className="facts">
              <thead><tr><th>Shift</th><th>Question</th><th>Correct answer (A-D, or DROP)</th><th /></tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    <td><select value={r.shift} onChange={edit(i, "shift")} aria-label="Shift">{[1, 2, 3].map((s) => <option key={s}>{s}</option>)}</select></td>
                    <td><input type="number" min={1} max={150} value={r.questionNo} onChange={edit(i, "questionNo")} aria-label="Question number" /></td>
                    <td><input value={r.claimedAnswer} onChange={edit(i, "claimedAnswer")} pattern="DROP|[ABCD]{1,4}" aria-label="Correct answer" /></td>
                    <td>{rows.length > 1 && <button type="button" className="secondary" onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p>
              <button type="button" className="secondary" onClick={() => setRows([...rows, { shift: rows.at(-1)!.shift, questionNo: Math.min(150, rows.at(-1)!.questionNo + 1), claimedAnswer: "A" }])}>Add a question</button>{" "}
              <button type="submit" disabled={busy}>{busy ? "Filing..." : `File ${rows.length} objection${rows.length > 1 ? "s" : ""} (${rupees(FEE_PAISE * rows.length)})`}</button>
            </p>
          </form>
          {error && <p className="error">{error}</p>}
        </div>
      )}
      <div className="card">
        <h2>My objections</h2>
        {me.objections.length === 0 && <p className="note">None filed yet.</p>}
        {me.objections.map((b: any) => {
          const d = batches[b.batchId];
          return (
            <div key={b.batchId} style={{ marginBottom: "1rem" }}>
              <p>
                {b.items} question{b.items > 1 ? "s" : ""}, {rupees(b.amountPaise)} · filed {new Date(b.createdAt).toLocaleString("en-IN")}{" "}
                <span className={`badge ${b.status === "paid" ? "ok" : "warn"}`}>{b.status === "paid" ? "paid" : "payment due"}</span>
              </p>
              {b.status !== "paid" && <Checkout who={who} purpose="objection" referenceId={b.batchId} onPaid={load} settled={false} />}
              {d && (
                <table className="facts">
                  <thead><tr><th>Shift</th><th>Question</th><th>Your answer</th><th>Decision</th></tr></thead>
                  <tbody>
                    {d.items.map((i: any) => (
                      <tr key={`${i.shift}-${i.questionNo}`}>
                        <td>{i.shift}</td><td>{i.questionNo}</td><td>{i.claimedAnswer}</td>
                        <td>
                          <span className={`badge ${i.status === "upheld" ? "ok" : i.status === "rejected" ? "bad" : "info"}`}>
                            {i.status === "upheld" ? `upheld: ${rupees(FEE_PAISE)} refunded` : i.status === "rejected" ? "not upheld" : b.status === "paid" ? "with the experts" : "awaiting payment"}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          );
        })}
        <p><button className="secondary" onClick={onSignOut}>Sign out</button></p>
      </div>
    </>
  );
}
