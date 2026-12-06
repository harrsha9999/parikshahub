import { Help } from "../help.js";
import { useCallback, useEffect, useState } from "react";
import type { PageProps } from "../main.js";
import { CandidateSignIn, Checkout, downloadPdf, mine, problem, rupees, useCandidate, type Who } from "../candidate.js";

const DISTRICTS = Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, "0")}`);

/**
 * Apply for the exam, add a photo and pay the fee. No account: the applicant id shown after applying, with the date of
 * birth, opens the application again from any device.
 */
export function Apply({ exam }: PageProps) {
  const { who, remember } = useCandidate();
  const [mode, setMode] = useState<"new" | "mine">(who ? "mine" : "new");
  if (!exam) return null;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Apply</h1>
          <p>{exam.schedule.examName}. Fee {rupees(exam.feePaise)} (waived for eligible categories).</p>
        </div>
      </div>
      <Help steps={[<><strong>New application</strong>: fill in the form and submit. Copy the <strong>applicant id</strong> you are given. You need it, with your date of birth, everywhere on this site.</>, <>Upload a recent photo (JPEG or PNG, under 400 KB).</>, <>Press <strong>Pay</strong> and complete the payment at the gateway. If you are eligible for a fee waiver, tick it instead; the board checks it.</>, <>Download your application and payment receipt from <strong>My application</strong>.</>, <>Your admit card appears on the Admit card page after the board closes applications and allocates seats.</>]} />
      <div className="segmented" role="tablist">
        <button className={mode === "new" ? "on" : ""} onClick={() => setMode("new")}>New application</button>
        <button className={mode === "mine" ? "on" : ""} onClick={() => setMode("mine")}>My application</button>
      </div>
      {mode === "new" && exam.applicationsClosedAt && (
        <div className="card">
          <h2>Applications are closed</h2>
          <p>Applications for this exam closed on {new Date(exam.applicationsClosedAt).toLocaleString("en-IN")}, before seats were allocated. If you already applied, open <strong>My application</strong>.</p>
        </div>
      )}
      {mode === "new" && !exam.applicationsClosedAt && <ApplicationForm cycleId={exam.id} onApplied={(w) => (remember(w), setMode("mine"))} />}
      {mode === "mine" && (who ? <MyApplication who={who} onSignOut={() => remember(null)} /> : <CandidateSignIn why="Add your photo, pay the fee or see your status." onDone={remember} />)}
    </>
  );
}

function ApplicationForm({ cycleId, onApplied }: { cycleId: string; onApplied: (w: Who) => void }) {
  const [f, setF] = useState({ fullName: "", dateOfBirth: "", phone: "", d1: "D01", d2: "D02", d3: "D03", needsGroundFloor: false, needsScribe: false, feeWaiver: false });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setF({ ...f, [k]: e.target.type === "checkbox" ? (e.target as HTMLInputElement).checked : e.target.value });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    const res = await fetch(`/public/exams/${encodeURIComponent(cycleId)}/apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fullName: f.fullName, dateOfBirth: f.dateOfBirth, phone: f.phone, districtPrefs: [f.d1, f.d2, f.d3],
        needsGroundFloor: f.needsGroundFloor, needsScribe: f.needsScribe, feeWaiver: f.feeWaiver,
      }),
    }).catch(() => null);
    const body = await res?.json().catch(() => ({}));
    setBusy(false);
    if (res?.status === 201) onApplied({ id: body.applicantId, dob: f.dateOfBirth });
    else setError(problem(body, res?.status ?? 0));
  }

  return (
    <div className="card">
      <h2>Application form</h2>
      <form className="stack" onSubmit={submit}>
        <label className="field">Full name (as on your ID)<input required minLength={2} maxLength={120} value={f.fullName} onChange={set("fullName")} /></label>
        <label className="field">Date of birth<input required type="date" value={f.dateOfBirth} onChange={set("dateOfBirth")} /></label>
        <label className="field">Mobile number (results and admit card news come here)<input required pattern="[6-9][0-9]{9}" inputMode="numeric" maxLength={10} value={f.phone} onChange={set("phone")} placeholder="10 digits" /></label>
        <fieldset className="inline">
          <legend>Preferred exam districts (three different ones)</legend>
          {(["d1", "d2", "d3"] as const).map((k, i) => (
            <label key={k} className="field">Choice {i + 1}
              <select value={f[k]} onChange={set(k)}>{DISTRICTS.map((d) => <option key={d}>{d}</option>)}</select>
            </label>
          ))}
        </fieldset>
        <label className="check"><input type="checkbox" checked={f.needsGroundFloor} onChange={set("needsGroundFloor")} /> I need a ground-floor room</label>
        <label className="check"><input type="checkbox" checked={f.needsScribe} onChange={set("needsScribe")} /> I need a scribe</label>
        <label className="check"><input type="checkbox" checked={f.feeWaiver} onChange={set("feeWaiver")} /> I am eligible for a fee waiver</label>
        <button type="submit" disabled={busy}>{busy ? "Submitting..." : "Submit application"}</button>
      </form>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function MyApplication({ who, onSignOut }: { who: Who; onSignOut: () => void }) {
  const [a, setA] = useState<any>(null);
  const [error, setError] = useState("");
  const [photoMsg, setPhotoMsg] = useState("");
  const [fileMsg, setFileMsg] = useState("");
  const save = async (path: string, name: string) => setFileMsg((await downloadPdf(who, path, name)) ?? "Saved to your downloads.");
  const load = useCallback(async () => {
    const r = await mine(who);
    if (r.status === 200) setA(r.body);
    else setError(r.status === 404 ? "No application with these details." : problem(r.body, r.status));
  }, [who]);
  useEffect(() => void load(), [load]);

  async function upload(file: File | undefined) {
    if (!file) return;
    setPhotoMsg("Uploading...");
    const r = await mine(who, "/photo", { method: "POST", headers: { "content-type": file.type }, body: file });
    setPhotoMsg(r.status === 201 ? "Photo saved. Your admit card will use it." : problem(r.body, r.status));
    await load();
  }

  if (error) return <div className="card"><p className="error">{error}</p><button onClick={onSignOut}>Use other details</button></div>;
  if (!a) return <div className="card"><p>Loading...</p></div>;
  return (
    <div className="card">
      <h2>
        {a.fullName}{" "}
        <span className={`badge ${a.feeStatus === "pending" ? "warn" : "ok"}`}>{a.feeStatus === "pending" ? "fee due" : a.feeStatus === "waived" ? "fee waived" : "fee paid"}</span>
      </h2>
      <p className="note"><strong>Keep your applicant id:</strong> you need it, with your date of birth, for your admit card, objections and result.</p>
      <table className="facts">
        <tbody>
          <tr><th>Applicant id</th><td><code>{a.applicantId}</code></td></tr>
          <tr><th>Application no.</th><td>{a.applicationNo}</td></tr>
          <tr><th>Exam</th><td>{a.examName}</td></tr>
          <tr><th>Applied</th><td>{new Date(a.appliedAt).toLocaleString("en-IN")}</td></tr>
          <tr><th>Photo</th><td>{a.photoVersion > 0 ? `uploaded (version ${a.photoVersion})` : "not yet uploaded"}</td></tr>
        </tbody>
      </table>
      <h2>Photo</h2>
      <p className="note">A recent passport-style photo, JPEG or PNG, up to 400 KB. Replacing it later re-issues your admit card.</p>
      <input type="file" accept="image/jpeg,image/png" onChange={(e) => void upload(e.target.files?.[0])} aria-label="Photo file" />
      {photoMsg && <p className="note">{photoMsg}</p>}
      <h2>Exam fee</h2>
      {a.waiverStatus === "claimed" && a.feeStatus === "pending" && <p className="note">You claimed a fee waiver. The board is checking your eligibility; if it is not approved, pay the fee here.</p>}
      {a.waiverStatus === "rejected" && a.feeStatus === "pending" && <p className="error">Your fee-waiver claim was not approved{a.waiverNote ? `: ${a.waiverNote}` : ""}. Please pay the fee.</p>}
      {a.feeStatus === "pending" ? (
        <Checkout who={who} purpose="exam_fee" onPaid={load} settled={false} />
      ) : (
        <p><span className="badge ok">{a.feeStatus === "waived" ? "waived" : `paid ${rupees(a.feePaise)}`}</span></p>
      )}
      <h2>Your documents</h2>
      <p className="note">Keep these. The receipt appears once the fee is paid or waived.</p>
      <p>
        <button onClick={() => void save("/application.pdf", `application-${a.applicationNo}.pdf`)}>Download application (PDF)</button>{" "}
        {(a.feeStatus === "paid" || a.feeStatus === "waived") && (
          <button onClick={() => void save("/receipt.pdf", `receipt-${a.applicationNo}.pdf`)}>Download payment receipt (PDF)</button>
        )}
      </p>
      {fileMsg && <p className="note">{fileMsg}</p>}
      <p><button className="secondary" onClick={onSignOut}>Sign out of this application</button></p>
    </div>
  );
}
