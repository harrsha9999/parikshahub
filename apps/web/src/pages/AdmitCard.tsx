import { Help } from "../help.js";
import { useState } from "react";
import type { PageProps } from "../main.js";
import { longDate, minutesBefore, useExamNotices } from "../data.js";

/**
 * "Where is my admit card?": the candidate's card status (with queue position while cards are being made), the
 * schedule for their shift, and the PDF once it is ready. Proved with candidate id + date of birth.
 */
export function AdmitCard({ exam }: PageProps) {
  const notices = useExamNotices(exam?.id ?? null);
  const [candidate, setCandidate] = useState("");
  const [dob, setDob] = useState("");
  const [state, setState] = useState<{ code: number; body: any } | null>(null);
  const [loading, setLoading] = useState(false);
  // Someone who applied but has no card (yet): their own application record, to say where they stand.
  const [applicant, setApplicant] = useState<any>(null);
  const q = () => `${encodeURIComponent(candidate.trim())}?dob=${encodeURIComponent(dob)}`;

  async function look(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      setApplicant(null);
      const res = await fetch(`/admit-card/${q()}`);
      setState({ code: res.status, body: await res.json().catch(() => ({})) });
      if (res.status === 404) {
        const a = await fetch(`/public/applicants/${encodeURIComponent(candidate.trim())}?dob=${encodeURIComponent(dob)}`);
        if (a.ok) setApplicant(await a.json());
      }
    } catch {
      setState({ code: 0, body: {} });
    }
    setLoading(false);
  }

  if (!exam) return null;
  const s = exam.schedule;
  const c = state?.body;
  const slot = c?.seat ? s.shifts.find((x) => x.shift === c.seat.shift) : undefined;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Admit card</h1>
          <p>{s.examName}. Find where your card is, and download it when it is ready.</p>
        </div>
      </div>
      <Help steps={[<>Enter the applicant id you got when you applied, and your date of birth, then press <strong>Show my card</strong>.</>, <>If cards are still being made, you see your place in the queue. Check again in a few minutes.</>, <>When it says <strong>ready</strong>, download the PDF and print it. Bring it with an original photo ID.</>, <>If your card is ever replaced (new photo, centre change), only the latest version is valid. Old ones show INVALID when scanned.</>, <>If it says <strong>not issued yet</strong>, your application is in, but no seat has been allocated to you yet.</>]} />
      {notices?.cards && !notices.cards.released && (
        <div className="card"><p>Admit cards for this exam have not been released yet. They will appear on the home page.</p></div>
      )}
      <div className="card">
        <form className="inline" onSubmit={look}>
          <label className="field">Candidate id<input required value={candidate} onChange={(e) => setCandidate(e.target.value)} placeholder="from your application" /></label>
          <label className="field">Date of birth<input required type="date" value={dob} onChange={(e) => setDob(e.target.value)} /></label>
          <button type="submit" disabled={loading}>{loading ? "Checking..." : "Show my card"}</button>
        </form>
      </div>
      {state && state.code === 404 && !applicant && <div className="card"><p className="error">No admit card for these details. Check the id and date of birth.</p></div>}
      {state && state.code === 404 && applicant && (
        <div className="card">
          <h2>{applicant.fullName}: application received</h2>
          <table className="facts">
            <tbody>
              <tr><th>Application number</th><td>{applicant.applicationNo}</td></tr>
              <tr><th>Exam</th><td>{applicant.examName}</td></tr>
              <tr><th>Exam fee</th><td>{applicant.feeStatus === "paid" ? "Paid" : applicant.feeStatus === "waived" ? "Waived" : applicant.waiverStatus === "claimed" ? "Due (your waiver claim is being checked)" : "Due"}</td></tr>
              <tr><th>Photo</th><td>{applicant.photoVersion > 0 ? "Uploaded" : "Not uploaded yet"}</td></tr>
              <tr><th>Admit card</th><td><strong>Not issued yet: no exam seat has been allocated to you</strong></td></tr>
            </tbody>
          </table>
          <p className="note">
            {applicant.feeStatus === "pending"
              ? "Pay the exam fee first (Apply, My application). Seats are only allocated to applicants whose fee is settled."
              : notices?.cards?.released
                ? "Admit cards for this exam were released after seats were allocated, and your application came after that. The board adds later applicants in a further allocation run; your card will appear here as soon as you are given a seat."
                : "Admit cards are made once the board allocates exam centres. Your application is complete; check back after the cards are released."}
          </p>
        </div>
      )}
      {state && state.code !== 200 && state.code !== 404 && (
        <div className="card"><p className="error">The service did not answer (HTTP {state.code || "network error"}). Please try again in a minute.</p></div>
      )}
      {state && state.code === 200 && (
        <div className="card">
          <h2>
            Admit card version {c.version}{" "}
            <span className={`badge ${c.status === "generated" ? "ok" : "warn"}`}>{c.status === "generated" ? "ready" : "being prepared"}</span>
          </h2>
          {c.queue && <p className="note">Your card is number {c.queue.position.toLocaleString("en-IN")} of {c.queue.waiting.toLocaleString("en-IN")} in the queue. Check again shortly.</p>}
          <table className="facts">
            <tbody>
              <tr><th>Exam</th><td>{s.examName}</td></tr>
              <tr><th>Date</th><td>{slot ? longDate(slot.date) : "To be announced"}</td></tr>
              <tr><th>Shift</th><td>{c.seat.shift}{slot ? `, ${slot.starts}-${slot.ends}` : ""}</td></tr>
              {slot && <tr><th>Report by</th><td>{minutesBefore(slot.starts, s.reportingMinutesBefore)} (gate closes {minutesBefore(slot.starts, s.gateClosesMinutesBefore)})</td></tr>}
              <tr><th>Centre</th><td>{c.centre ? <>{c.centre.name} (District {c.centre.districtCode})<div className="note">{c.centre.address}</div></> : c.seat.centreId}</td></tr>
              <tr><th>Seat</th><td>{c.seat.seatNo}</td></tr>
            </tbody>
          </table>
          {c.status === "generated" && (
            <p><a className="button" href={`/admit-card/${q().replace("?", "/pdf?")}`} target="_blank" rel="noreferrer">Download admit card (PDF)</a></p>
          )}
          {c.history.length > 0 && (
            <p className="note">Earlier versions are no longer valid: {c.history.map((h: any) => `v${h.version} (${h.reason})`).join("; ")}</p>
          )}
        </div>
      )}
    </>
  );
}
