import { Help } from "../help.js";
import { useEffect, useState } from "react";
import type { PageProps } from "../main.js";
import { StaffLogin, staffFetch, staffUser } from "../staff.js";

const OPTIONS = ["A", "B", "C", "D", "-", "*"] as const;

/**
 * Human review of answer sheets the machine could not read with confidence. An expert takes the oldest open sheet
 * (nobody else is given it while their claim lasts), reads the scan, corrects the marks and submits. The sheet then
 * goes through the same checks and scoring as a machine-read one. "-" is a blank answer, "*" a multiple mark.
 */
export function Review({ exam }: PageProps) {
  const [cycle, setCycle] = useState(exam?.id ?? "");
  const [needLogin, setNeedLogin] = useState(!staffUser());
  const [sheet, setSheet] = useState<any>(null);
  const [marks, setMarks] = useState<string[]>([]);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  // The exam list arrives after the page opens: fill in the chosen exam once it does.
  useEffect(() => {
    if (exam && !cycle) setCycle(exam.id);
  }, [exam, cycle]);

  async function next() {
    setMsg("");
    setBusy(true);
    const res = await staffFetch(`/api/evaluation/cycles/${encodeURIComponent(cycle.trim())}/review/claim`, { method: "POST", body: JSON.stringify({ reviewer: staffUser() }) });
    if (res.status === 401) {
      setBusy(false);
      return setNeedLogin(true);
    }
    if (res.status === 204) {
      setBusy(false);
      setSheet(null);
      return setMsg("No sheets are waiting for review in this exam.");
    }
    if (!res.ok) {
      setBusy(false);
      return setMsg(`Could not take a sheet (HTTP ${res.status}).`);
    }
    const claimed = await res.json();
    const scan = await staffFetch(`/api/evaluation/review/${claimed.id}/scan`).then((r) => r.json());
    setSheet({ ...scan, sha256: claimed.sha256, hub: claimed.first_hub_id });
    setMarks((scan.marks ?? "-".repeat(150)).split(""));
    setBusy(false);
  }

  async function submit() {
    setBusy(true);
    const res = await staffFetch(`/api/evaluation/review/${sheet.sheetId}`, { method: "POST", body: JSON.stringify({ reviewer: staffUser(), responses: marks.join("") }) });
    const body = await res.json().catch(() => ({}));
    setBusy(false);
    if (res.ok) {
      setSheet(null);
      setMsg(`Saved. The sheet is back with the scorer (status: ${body.result ?? "done"}). Take the next sheet when ready.`);
    } else setMsg(res.status === 409 ? "Your claim on this sheet expired and it went back to the queue. Take the next sheet." : `Not saved (HTTP ${res.status}): ${body.error ?? ""}`);
  }

  if (needLogin) return <StaffLogin roles={["expert", "admin"]} probe="/api/evaluation/cycles/demo-2027/alerts" onDone={() => setNeedLogin(false)} />;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Sheet review</h1>
          <p>Answer sheets the reader could not settle. Signed in as {staffUser()}.</p>
        </div>
      </div>
      <Help steps={[<>Sign in as <strong>expert</strong>, check the exam id, and press <strong>Take the next sheet</strong>. It is yours alone for 10 minutes.</>, <>Read each answer from the scan and correct the box: A-D for the marked option, "-" for blank, "*" for more than one mark (scores zero).</>, <>Press <strong>Submit the reading</strong>. The sheet goes back to scoring. If your 10 minutes run out, it returns to the queue.</>]} />
      <div className="card">
        <form className="inline" onSubmit={(e) => (e.preventDefault(), void next())}>
          <label className="field">Exam (cycle id)<input required value={cycle} onChange={(e) => setCycle(e.target.value)} /></label>
          <button type="submit" disabled={busy || Boolean(sheet)}>Take the next sheet</button>
        </form>
        {msg && <p className="note">{msg}</p>}
      </div>
      {sheet && (
        <div className="card">
          <h2>Sheet {sheet.sheetId.slice(0, 8)} <span className="badge warn">yours until {new Date(sheet.claimedUntil).toLocaleTimeString("en-IN")}</span></h2>
          <table className="facts">
            <tbody>
              <tr><th>Why it is here</th><td>{sheet.problem ?? (sheet.header?.legible === false ? "marks not legible to the reader" : "flagged for review")}</td></tr>
              <tr><th>Candidate</th><td><code>{sheet.header?.candidateId ?? "unreadable"}</code>, shift {sheet.header?.shift ?? "?"}</td></tr>
              <tr><th>Scanned</th><td>{sheet.header ? `${sheet.header.hubId}, ${new Date(sheet.header.scannedAt).toLocaleString("en-IN")}` : sheet.unreadable}</td></tr>
            </tbody>
          </table>
          <p className="note">Read each answer from the scan and correct it. A-D: the marked option; "-": left blank; "*": more than one mark (scores zero).</p>
          <div className="key-grid">
            {marks.map((m, i) => (
              <label key={i} className="key-cell">
                <span className="qn">{i + 1}</span>
                <select
                  className="ans"
                  value={m}
                  aria-label={`Question ${i + 1}`}
                  onChange={(e) => setMarks(marks.map((x, j) => (j === i ? e.target.value : x)))}
                >
                  {OPTIONS.map((o) => <option key={o}>{o}</option>)}
                </select>
              </label>
            ))}
          </div>
          <p><button onClick={submit} disabled={busy}>{busy ? "Saving..." : "Submit the reading"}</button></p>
        </div>
      )}
    </>
  );
}
