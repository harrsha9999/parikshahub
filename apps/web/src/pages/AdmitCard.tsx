import { useState } from "react";

/** A candidate's own admit card: where it is (queue position while generating) and the PDF, with id + date of birth. */
export function AdmitCard() {
  const [candidate, setCandidate] = useState("");
  const [dob, setDob] = useState("");
  const [state, setState] = useState<{ code: number; body: any } | null>(null);
  const [loading, setLoading] = useState(false);
  const q = () => `${encodeURIComponent(candidate.trim())}?dob=${encodeURIComponent(dob)}`;

  async function look(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      const res = await fetch(`/admit-card/${q()}`);
      setState({ code: res.status, body: await res.json().catch(() => ({})) });
    } catch {
      setState({ code: 0, body: {} });
    }
    setLoading(false);
  }

  const c = state?.body;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Your admit card</h1>
          <p>Where your card is, and the download once it is ready. Use your candidate id and date of birth.</p>
        </div>
      </div>
      <div className="card">
        <form className="inline" onSubmit={look}>
          <label className="field">Candidate id<input required value={candidate} onChange={(e) => setCandidate(e.target.value)} placeholder="from your application" /></label>
          <label className="field">Date of birth<input required type="date" value={dob} onChange={(e) => setDob(e.target.value)} /></label>
          <button type="submit" disabled={loading}>{loading ? "Checking..." : "Show my card"}</button>
        </form>
      </div>
      {state && state.code === 404 && <div className="card"><p className="error">No admit card for these details. Check the id and date of birth.</p></div>}
      {state && state.code !== 200 && state.code !== 404 && (
        <div className="card"><p className="error">The service did not answer (HTTP {state.code || "network error"}). Please try again in a minute.</p></div>
      )}
      {state && state.code === 200 && (
        <div className="card">
          <h2>
            Admit card version {c.version}{" "}
            <span className={`badge ${c.status === "generated" ? "ok" : "warn"}`}>{c.status === "generated" ? "ready" : "being generated"}</span>
          </h2>
          <p>Centre {c.seat.centreId}, shift {c.seat.shift}, seat {c.seat.seatNo}</p>
          {c.queue && <p className="note">Position {c.queue.position} of {c.queue.waiting} in the queue. Check again shortly.</p>}
          {c.status === "generated" && <p><a href={`/admit-card/${q().replace("?", "/pdf?")}`} target="_blank" rel="noreferrer">Download the PDF</a></p>}
          {c.history.length > 0 && (
            <p className="note">Earlier cards are no longer valid: {c.history.map((h: any) => `v${h.version} (${h.reason})`).join("; ")}</p>
          )}
        </div>
      )}
    </>
  );
}
