import { useState } from "react";

/** A candidate checks their result: application id + date of birth (public; served by the read model). */
export function ResultLookup() {
  const params = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  const [cycle, setCycle] = useState(params.get("cycle") ?? "");
  const [candidate, setCandidate] = useState(params.get("candidate") ?? "");
  const [dob, setDob] = useState("");
  const [state, setState] = useState<{ status: "idle" | "loading" | "done"; body?: any; code?: number }>({ status: "idle" });

  async function lookup(e: React.FormEvent) {
    e.preventDefault();
    setState({ status: "loading" });
    try {
      const res = await fetch(`/results/${encodeURIComponent(cycle.trim())}/${encodeURIComponent(candidate.trim())}?dob=${encodeURIComponent(dob)}`);
      setState({ status: "done", code: res.status, body: await res.json().catch(() => ({})) });
    } catch {
      setState({ status: "done", code: 0, body: {} });
    }
  }

  const r = state.body;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Check your result</h1>
          <p>Results appear for everyone at the announced minute. Use your candidate id and date of birth.</p>
        </div>
      </div>
      <div className="card">
        <form className="inline" onSubmit={lookup}>
          <label className="field">Exam cycle<input required value={cycle} onChange={(e) => setCycle(e.target.value)} placeholder="cycle id" /></label>
          <label className="field">Candidate id<input required value={candidate} onChange={(e) => setCandidate(e.target.value)} placeholder="from your admit card" /></label>
          <label className="field">Date of birth<input required type="date" value={dob} onChange={(e) => setDob(e.target.value)} /></label>
          <button type="submit" disabled={state.status === "loading"}>{state.status === "loading" ? "Checking..." : "Check"}</button>
        </form>
      </div>

      {state.status === "done" && state.code === 404 && r?.status === "not_published" && (
        <div className="card">
          <h2>Not published yet</h2>
          <p className="note">{r.publishAt ? `Results go live at ${new Date(r.publishAt).toLocaleString()}.` : "No publication has been announced for this cycle yet."}</p>
        </div>
      )}
      {state.status === "done" && state.code === 404 && r?.status !== "not_published" && (
        <div className="card"><p className="error">No result for these details. Check the candidate id and date of birth.</p></div>
      )}
      {state.status === "done" && state.code !== 200 && state.code !== 404 && (
        <div className="card"><p className="error">The result service did not answer (HTTP {state.code || "network error"}). Please try again in a minute.</p></div>
      )}
      {state.status === "done" && state.code === 200 && (
        <>
          {r.withdrawn && (
            <div className="card">
              <h2>No longer in the result <span className="badge warn">revision {r.revision}</span></h2>
              <p className="note">A correction removed your entry. The reason is below.</p>
            </div>
          )}
          {!r.withdrawn && <div className="card">
            <h2>Your result <span className="badge info">revision {r.revision}</span></h2>
            <div className="result-big">
              <div><div className="k">Rank</div><div className="v">{r.rank}</div></div>
              <div><div className="k">Normalised marks</div><div className="v">{r.normalisedMarks.toFixed(2)}</div></div>
              <div><div className="k">Raw marks</div><div className="v">{r.rawMarks.toFixed(2)}</div></div>
              <div><div className="k">Wrong answers</div><div className="v">{r.wrongAnswers}</div></div>
              <div><div className="k">Selected for</div><div className="v">{r.selectedFor ?? "-"}</div></div>
            </div>
          </div>}
          {r.changes.length > 0 && (
            <div className="card">
              <h2>Why your result changed</h2>
              <table>
                <thead><tr><th>Revision</th><th>Reason</th><th>Before</th><th>After</th></tr></thead>
                <tbody>
                  {r.changes.map((c: any) => (
                    <tr key={c.revision}>
                      <td>{c.revision}</td>
                      <td>{c.reason}</td>
                      <td className="note">{c.before ? `rank ${c.before.rank}, ${c.before.normalised}` : "-"}</td>
                      <td className="note">{c.after ? `rank ${c.after.rank}, ${c.after.normalised}` : "not in the list"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </>
  );
}
