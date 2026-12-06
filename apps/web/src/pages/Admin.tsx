import { Help } from "../help.js";
import { useCallback, useEffect, useState } from "react";
import type { PageProps } from "../main.js";
import { dataChanged, dateTime, type Schedule } from "../data.js";
import { StaffLogin, signOut, staffFetch, staffUser } from "../staff.js";

interface Settings { platformName: string; boardName: string; tagline: string; helpdesk: string }
interface Announcement { id: string; title: string; body: string; linkLabel: string | null; linkHref: string | null; publishedAt: string; removedAt: string | null }

const emptySchedule = (): Schedule => ({
  examName: "",
  shifts: [{ shift: 1, date: "", starts: "10:00", ends: "12:30" }],
  reportingMinutesBefore: 60,
  gateClosesMinutesBefore: 30,
  instructions: [],
  helpdesk: "",
});

/** Reads an API answer: the body, or a readable error (the services explain what was wrong). */
async function send(url: string, method: string, body?: unknown): Promise<{ ok: boolean; data: any; message: string }> {
  const res = await staffFetch(url, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  const issues = Array.isArray(data?.issues) ? data.issues.map((i: any) => `${(i.path ?? []).join(".")}: ${i.message}`).join("; ") : "";
  return { ok: res.ok, data, message: res.ok ? "Saved." : res.status === 401 ? "Your login cannot do this." : `${data?.error ?? `HTTP ${res.status}`}${issues ? ` (${issues})` : ""}` };
}

/**
 * The board's admin page: everything the public site shows is edited here (site names, each exam's schedule,
 * announcements), and admit cards can be re-issued after a change. Nothing on the public site is hard-coded.
 */
export function Admin({ exam }: PageProps) {
  const [signedIn, setSignedIn] = useState(staffUser() !== null);
  const [denied, setDenied] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [settingsMsg, setSettingsMsg] = useState("");
  const [examId, setExamId] = useState(exam?.id ?? "");
  const [schedule, setSchedule] = useState<Schedule | null>(null);
  const [scheduleMsg, setScheduleMsg] = useState("");
  const [news, setNews] = useState<Announcement[]>([]);
  const [draft, setDraft] = useState({ title: "", body: "", linkLabel: "", linkHref: "" });
  const [newsMsg, setNewsMsg] = useState("");
  const [newExam, setNewExam] = useState({ id: "", name: "", feeRupees: "500" });
  const [examMsg, setExamMsg] = useState("");

  const loadSettings = useCallback(async () => {
    const res = await staffFetch("/api/registration/settings");
    if (res.status === 401) {
      setDenied(true);
      return;
    }
    setDenied(false);
    setSettings(await res.json());
  }, []);

  const loadExam = useCallback(async (id: string) => {
    if (!id) return;
    setScheduleMsg("");
    const res = await staffFetch(`/api/registration/cycles/${encodeURIComponent(id)}`);
    if (!res.ok) {
      setSchedule(null);
      setScheduleMsg(res.status === 404 ? "No exam with this id." : `HTTP ${res.status}`);
      return;
    }
    const cycle = await res.json();
    setSchedule(cycle.schedule ?? { ...emptySchedule(), examName: cycle.name });
    const n = await staffFetch(`/api/registration/cycles/${encodeURIComponent(id)}/announcements`);
    setNews(n.ok ? await n.json() : []);
  }, []);

  useEffect(() => {
    if (signedIn) void loadSettings();
  }, [signedIn, loadSettings]);
  useEffect(() => {
    if (signedIn && !denied && exam && !examId) setExamId(exam.id);
  }, [exam, signedIn, denied, examId]);
  useEffect(() => {
    if (signedIn && !denied && examId) void loadExam(examId);
  }, [signedIn, denied, examId, loadExam]);

  if (!signedIn || denied) {
    return (
      <>
        <div className="page-head"><div><h1>Admin</h1><p>Site settings, exam schedules and announcements.</p></div></div>
        {denied && <div className="card"><p className="error">This login cannot open the admin page. Sign in as admin.</p></div>}
        <StaffLogin roles={["admin"]} probe="/api/registration/settings" onDone={() => { setSignedIn(true); setDenied(false); void loadSettings(); }} />
      </>
    );
  }

  const setShift = (i: number, patch: Partial<Schedule["shifts"][number]>) =>
    setSchedule((s) => (s ? { ...s, shifts: s.shifts.map((x, j) => (j === i ? { ...x, ...patch } : x)) } : s));

  return (
    <>
      <div className="page-head">
        <div><h1>Admin</h1><p>Signed in as {staffUser()}. Everything on the public site is edited here.</p></div>
        <button className="secondary" onClick={() => { signOut(); setSignedIn(false); }}>Sign out</button>
      </div>
      <Help title="Running an exam, in order" steps={[
        <><strong>Site settings</strong>: the platform and board names, tagline and helpdesk shown on every page and admit card.</>,
        <><strong>Exam</strong>: create the exam (id, name, fee), or open an existing one by its id.</>,
        <><strong>Schedule</strong>: dates and times of the 3 shifts. The exam appears on the public site once it has a schedule, and applications open.</>,
        <><strong>Fee-waiver claims</strong>: approve or reject applicants who claimed a waiver. Only paid or waived applicants get a seat.</>,
        <><strong>Seats and admit cards</strong>: when applications should end, 1. close applications, 2. allocate seats, 3. release admit cards.</>,
        <><strong>Announcements</strong>: notices shown on the Home page under Latest updates.</>,
      ]} />

      <div className="card">
        <h2>Site settings</h2>
        {settings && (
          <form
            className="stack"
            onSubmit={async (e) => {
              e.preventDefault();
              const r = await send("/api/registration/settings", "PUT", settings);
              setSettingsMsg(r.message);
              if (r.ok) dataChanged();
            }}
          >
            <label className="field">Platform name<input required value={settings.platformName} onChange={(e) => setSettings({ ...settings, platformName: e.target.value })} /></label>
            <label className="field">Board name<input required value={settings.boardName} onChange={(e) => setSettings({ ...settings, boardName: e.target.value })} /></label>
            <label className="field">Tagline<input value={settings.tagline} onChange={(e) => setSettings({ ...settings, tagline: e.target.value })} /></label>
            <label className="field">Helpdesk<input value={settings.helpdesk} onChange={(e) => setSettings({ ...settings, helpdesk: e.target.value })} /></label>
            <div><button type="submit">Save settings</button> <span className="note">{settingsMsg}</span></div>
            <p className="note">Admit cards printed from now on carry the new board name; use "Re-issue admit cards" below to update existing ones.</p>
          </form>
        )}
      </div>

      <div className="card">
        <h2>Exam</h2>
        <div className="inline">
          <label className="field">Exam id<input value={examId} onChange={(e) => setExamId(e.target.value.trim())} placeholder="e.g. demo-2027" /></label>
          <button type="button" className="secondary" onClick={() => void loadExam(examId)}>Open</button>
        </div>
        <details style={{ marginTop: 12 }}>
          <summary>Create a new exam</summary>
          <form
            className="inline"
            style={{ marginTop: 10 }}
            onSubmit={async (e) => {
              e.preventDefault();
              const r = await send("/api/registration/cycles", "POST", { id: newExam.id, name: newExam.name, feePaise: Math.round(Number(newExam.feeRupees) * 100) });
              setExamMsg(r.ok ? `Created ${newExam.id}. Now publish its schedule below; it appears on the public site once it has one.` : r.message);
              if (r.ok) setExamId(newExam.id);
            }}
          >
            <label className="field">Id (used in web addresses)<input required minLength={3} maxLength={40} pattern="[a-z0-9-]{3,40}" title="3 to 40 lowercase letters, digits or hyphens" value={newExam.id}
              onChange={(e) => setNewExam({ ...newExam, id: e.target.value.toLowerCase().replace(/[^a-z0-9-]+/g, "-") })} placeholder="for example my-test-2027" /></label>
            <label className="field">Name<input required value={newExam.name} onChange={(e) => setNewExam({ ...newExam, name: e.target.value })} /></label>
            <label className="field">Fee (Rs)<input required type="number" min="1" value={newExam.feeRupees} onChange={(e) => setNewExam({ ...newExam, feeRupees: e.target.value })} /></label>
            <button type="submit">Create exam</button>
          </form>
          <p className="note">
            <strong>Exam id rules:</strong> 3 to 40 characters, only lowercase letters (a-z), digits (0-9) and hyphens (-). It
            appears in web addresses, so capitals and spaces are changed as you type: "Harsha 70MM" becomes "harsha-70mm".
          </p>
          {examMsg && <p className="note">{examMsg}</p>}
        </details>
        {scheduleMsg && !schedule && <p className="error">{scheduleMsg}</p>}
      </div>

      {schedule && (
        <div className="card">
          <h2>Schedule of {examId}</h2>
          <form
            className="stack"
            onSubmit={async (e) => {
              e.preventDefault();
              const body = { ...schedule, instructions: schedule.instructions.filter((x) => x.trim().length > 0) };
              const r = await send(`/api/registration/cycles/${encodeURIComponent(examId)}/schedule`, "PUT", body);
              setScheduleMsg(r.message);
              if (r.ok) dataChanged();
            }}
          >
            <label className="field">Exam name<input required value={schedule.examName} onChange={(e) => setSchedule({ ...schedule, examName: e.target.value })} /></label>
            <table>
              <thead><tr><th>Shift</th><th>Date</th><th>Starts</th><th>Ends</th><th /></tr></thead>
              <tbody>
                {schedule.shifts.map((x, i) => (
                  <tr key={i}>
                    <td><select value={x.shift} onChange={(e) => setShift(i, { shift: Number(e.target.value) })}>{[1, 2, 3].map((n) => <option key={n} value={n}>{n}</option>)}</select></td>
                    <td><input required type="date" value={x.date} onChange={(e) => setShift(i, { date: e.target.value })} /></td>
                    <td><input required type="time" value={x.starts} onChange={(e) => setShift(i, { starts: e.target.value })} /></td>
                    <td><input required type="time" value={x.ends} onChange={(e) => setShift(i, { ends: e.target.value })} /></td>
                    <td>{schedule.shifts.length > 1 && <button type="button" className="secondary" onClick={() => setSchedule({ ...schedule, shifts: schedule.shifts.filter((_, j) => j !== i) })}>Remove</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {schedule.shifts.length < 3 && (
              <div><button type="button" className="secondary" onClick={() => setSchedule({ ...schedule, shifts: [...schedule.shifts, { shift: schedule.shifts.length + 1, date: "", starts: "10:00", ends: "12:30" }] })}>Add a shift</button></div>
            )}
            <div className="inline">
              <label className="field">Report (minutes before start)<input type="number" min="0" max="240" value={schedule.reportingMinutesBefore} onChange={(e) => setSchedule({ ...schedule, reportingMinutesBefore: Number(e.target.value) })} /></label>
              <label className="field">Gate closes (minutes before start)<input type="number" min="0" max="240" value={schedule.gateClosesMinutesBefore} onChange={(e) => setSchedule({ ...schedule, gateClosesMinutesBefore: Number(e.target.value) })} /></label>
            </div>
            <label className="field">Instructions printed on the admit card (one per line)
              <textarea rows={7} value={schedule.instructions.join("\n")} onChange={(e) => setSchedule({ ...schedule, instructions: e.target.value.split("\n") })} />
            </label>
            <label className="field">Helpdesk for this exam<input value={schedule.helpdesk ?? ""} onChange={(e) => setSchedule({ ...schedule, helpdesk: e.target.value })} /></label>
            <div>
              <button type="submit">Publish schedule</button>{" "}
              <button
                type="button"
                className="secondary"
                onClick={async () => {
                  if (!confirm("Re-issue every current admit card of this exam? Old cards will show INVALID.")) return;
                  const r = await send(`/api/allocation/cycles/${encodeURIComponent(examId)}/admit-cards/reissue`, "POST", { reason: "exam details changed by the board" });
                  setScheduleMsg(r.ok ? `Re-issuing ${r.data.reissued.toLocaleString("en-IN")} admit cards in the background.` : r.message);
                }}
              >
                Re-issue admit cards
              </button>{" "}
              <span className="note">{scheduleMsg}</span>
            </div>
          </form>
        </div>
      )}

      {schedule && <Applications cycleId={examId} />}
      {schedule && <SeatsAndCards cycleId={examId} />}
      {schedule && <WaiverClaims cycleId={examId} />}

      {schedule && (
        <div className="card">
          <h2>Announcements for {examId}</h2>
          <form
            className="stack"
            onSubmit={async (e) => {
              e.preventDefault();
              const body = { title: draft.title, body: draft.body, ...(draft.linkLabel && draft.linkHref ? { linkLabel: draft.linkLabel, linkHref: draft.linkHref } : {}) };
              const r = await send(`/api/registration/cycles/${encodeURIComponent(examId)}/announcements`, "POST", body);
              setNewsMsg(r.ok ? "Published." : r.message);
              if (r.ok) {
                setDraft({ title: "", body: "", linkLabel: "", linkHref: "" });
                void loadExam(examId);
                dataChanged();
              }
            }}
          >
            <label className="field">Title<input required value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} /></label>
            <label className="field">Details<textarea rows={3} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} /></label>
            <div className="inline">
              <label className="field">Link text (optional)<input value={draft.linkLabel} onChange={(e) => setDraft({ ...draft, linkLabel: e.target.value })} /></label>
              <label className="field">Link (#/page or https://)<input value={draft.linkHref} onChange={(e) => setDraft({ ...draft, linkHref: e.target.value })} /></label>
            </div>
            <div><button type="submit">Publish announcement</button> <span className="note">{newsMsg}</span></div>
          </form>
          <table style={{ marginTop: 12 }}>
            <thead><tr><th>Published</th><th>Title</th><th>Status</th><th /></tr></thead>
            <tbody>
              {news.map((a) => (
                <tr key={a.id}>
                  <td>{dateTime(a.publishedAt)}</td>
                  <td>{a.title}<div className="note">{a.body}</div></td>
                  <td>{a.removedAt ? <span className="badge warn">removed</span> : <span className="badge ok">shown</span>}</td>
                  <td>
                    {!a.removedAt && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={async () => {
                          const r = await send(`/api/registration/announcements/${a.id}`, "DELETE");
                          setNewsMsg(r.ok ? "Removed." : r.message);
                          void loadExam(examId);
                          dataChanged();
                        }}
                      >
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {news.length === 0 && <tr><td colSpan={4} className="note">No announcements yet.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/** Fee-waiver claims waiting for a decision: staff check eligibility, then approve (fee settled) or reject (must pay). */
function WaiverClaims({ cycleId }: { cycleId: string }) {
  const [data, setData] = useState<{ open: number; claims: Array<{ applicantId: string; applicationNo: string; fullName: string; dateOfBirth: string; appliedAt: string }> } | null>(null);
  const [msg, setMsg] = useState("");
  const load = useCallback(async () => {
    const res = await staffFetch(`/api/registration/cycles/${encodeURIComponent(cycleId)}/waiver-claims`);
    if (res.ok) setData(await res.json());
  }, [cycleId]);
  useEffect(() => void load(), [load]);
  async function decide(decision: "approved" | "rejected", applicantIds: string[]) {
    const res = await staffFetch(`/api/registration/cycles/${encodeURIComponent(cycleId)}/waiver-claims/decide`, {
      method: "POST",
      body: JSON.stringify({ decision, decidedBy: staffUser() ?? "staff", applicantIds }),
    });
    const body = await res.json().catch(() => ({}));
    setMsg(res.ok ? `${body.decided} claim(s) ${decision}.` : `Not saved (HTTP ${res.status}).`);
    await load();
  }
  if (!data) return null;
  return (
    <div className="card">
      <h2>Fee-waiver claims for {cycleId} <span className={`badge ${data.open ? "warn" : "ok"}`}>{data.open} open</span></h2>
      <p className="note">An applicant who claims a waiver owes the fee until eligibility is checked here. Approved: fee settled at Rs 0. Rejected: the applicant pays as usual.</p>
      {data.claims.length > 0 && (
        <table className="facts">
          <thead><tr><th>Application</th><th>Name</th><th>Date of birth</th><th /></tr></thead>
          <tbody>
            {data.claims.map((c) => (
              <tr key={c.applicantId}>
                <td>{c.applicationNo}</td><td>{c.fullName}</td><td>{c.dateOfBirth}</td>
                <td>
                  <button onClick={() => void decide("approved", [c.applicantId])}>Approve</button>{" "}
                  <button className="secondary" onClick={() => void decide("rejected", [c.applicantId])}>Reject</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {msg && <p className="note">{msg}</p>}
    </div>
  );
}

/**
 * The board's three steps from applications to admit cards, in order: close applications, allocate seats (district
 * preference, then application time; accessibility first), release admit cards. Each step shows its state.
 */
function SeatsAndCards({ cycleId }: { cycleId: string }) {
  const [state, setState] = useState<{ closedAt: string | null; run: any | null; cards: { released: boolean; ready: number; current: number } | null } | null>(null);
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const c = encodeURIComponent(cycleId);
  const load = useCallback(async () => {
    const [cycle, runs, cards] = await Promise.all([
      staffFetch(`/api/registration/cycles/${c}`).then((r) => (r.ok ? r.json() : null)),
      staffFetch(`/api/allocation/cycles/${c}/allocation-runs`).then((r) => (r.ok ? r.json() : [])),
      fetch(`/public/admit-card-status/${c}`).then((r) => (r.ok ? r.json() : null)),
    ]);
    const run = (runs as any[]).find((x) => x.active) ?? (runs as any[]).at(-1) ?? null;
    setState({ closedAt: cycle?.applications_closed_at ?? null, run, cards });
  }, [c]);
  useEffect(() => void load(), [load]);
  // While seats are being allocated or cards made, keep the numbers moving.
  useEffect(() => {
    const working = state?.run && ["queued", "running"].includes(state.run.status);
    const making = state?.cards && state.cards.released && state.cards.ready < state.cards.current;
    if (!working && !making) return;
    const t = setTimeout(() => void load(), 3000);
    return () => clearTimeout(t);
  }, [state, load]);

  async function step(name: string, fn: () => Promise<string>) {
    setBusy(name);
    setMsg("");
    try {
      setMsg(await fn());
    } catch (e) {
      setMsg((e as Error).message);
    }
    setBusy("");
    await load();
  }
  const post = async (url: string, body: unknown = {}) => {
    const r = await staffFetch(url, { method: "POST", body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
    return j;
  };

  if (!state) return null;
  const allocated = state.run?.active && state.run.status === "completed";
  return (
    <div className="card">
      <h2>Seats and admit cards for {cycleId}</h2>
      <p className="note">Do these in order. Applications must close first, so that the allocation includes everyone who applied.</p>
      <table className="facts">
        <tbody>
          <tr>
            <th>1. Close applications</th>
            <td>
              {state.closedAt ? <span className="badge ok">closed {new Date(state.closedAt).toLocaleString("en-IN")}</span> : (
                <button disabled={Boolean(busy)} onClick={() => void step("close", async () => {
                  await post(`/api/registration/cycles/${c}/close-applications`);
                  return "Applications closed. The Apply page now says so.";
                })}>Close applications</button>
              )}
            </td>
          </tr>
          <tr>
            <th>2. Allocate seats</th>
            <td>
              {allocated ? (
                <span className="badge ok">allocated: {state.run.candidates ?? "all"} candidate(s)</span>
              ) : state.run && ["queued", "running"].includes(state.run.status) ? (
                <span className="badge warn">allocating...</span>
              ) : (
                <>
                  <button disabled={Boolean(busy) || !state.closedAt} onClick={() => void step("allocate", async () => {
                    // A new exam has no centres yet: add the demo centres (30 districts, so every preference exists).
                    if (!state.run) await post(`/api/allocation/cycles/${c}/centres/generate`, { seed: 7, centres: 30, districts: 30 }).catch(() => undefined);
                    await post(`/api/allocation/cycles/${c}/allocation-runs`);
                    return "Allocation started. Only applicants whose fee is paid or waived get a seat.";
                  })}>Allocate seats</button>
                  {state.run?.status === "failed" && <span className="error"> The last run failed; see the operations console.</span>}
                  {!state.closedAt && <span className="note"> (close applications first)</span>}
                </>
              )}
            </td>
          </tr>
          <tr>
            <th>3. Release admit cards</th>
            <td>
              {state.cards?.released ? (
                <span className="badge ok">released: {state.cards.ready} of {state.cards.current} ready to download</span>
              ) : (
                <>
                  <button disabled={Boolean(busy) || !allocated} onClick={() => void step("release", async () => {
                    const j = await post(`/api/allocation/cycles/${c}/admit-cards/release`);
                    return `Admit cards released (${j.issued ?? j.cards ?? "all"} queued). Candidates can download them from the Admit card page as they are made.`;
                  })}>Release admit cards</button>
                  {!allocated && <span className="note"> (allocate seats first)</span>}
                </>
              )}
            </td>
          </tr>
        </tbody>
      </table>
      {msg && <p className="note">{msg}</p>}
    </div>
  );
}

/** Who applied for this exam: totals by fee state, and the latest 200 applications. */
function Applications({ cycleId }: { cycleId: string }) {
  const [data, setData] = useState<any>(null);
  const load = useCallback(async () => {
    const r = await staffFetch(`/api/registration/cycles/${encodeURIComponent(cycleId)}/applicants`);
    if (r.ok) setData(await r.json());
  }, [cycleId]);
  useEffect(() => void load(), [load]);
  if (!data) return null;
  return (
    <div className="card">
      <h2>Applications for {cycleId} <span className="badge info">{data.total} in total</span></h2>
      <p className="note">
        Fee paid: <strong>{data.paid}</strong> · waived: <strong>{data.waived}</strong> · fee due: <strong>{data.pending}</strong>
        {data.waiverClaims > 0 && <> · waiver claims to check: <strong>{data.waiverClaims}</strong> (see below)</>}.
        Only applicants whose fee is paid or waived are given a seat.{" "}
        <button className="secondary" onClick={() => void load()}>Refresh</button>
      </p>
      {data.applicants.length === 0 ? <p className="note">Nobody has applied yet. Applications open once the exam has a published schedule.</p> : (
        <div style={{ maxHeight: 360, overflow: "auto" }}>
          <table className="facts">
            <thead><tr><th>Application</th><th>Name</th><th>Date of birth</th><th>Districts</th><th>Fee</th><th>Photo</th><th>Applied</th></tr></thead>
            <tbody>
              {data.applicants.map((a: any) => (
                <tr key={a.applicantId}>
                  <td>{a.applicationNo}</td><td>{a.fullName}</td><td>{a.dateOfBirth}</td><td>{a.districtPrefs.join(", ")}</td>
                  <td><span className={`badge ${a.feeStatus === "pending" ? "warn" : "ok"}`}>{a.feeStatus === "pending" ? (a.waiverStatus === "claimed" ? "waiver claimed" : "due") : a.feeStatus}</span></td>
                  <td>{a.photoVersion > 0 ? "yes" : "no"}</td><td>{new Date(a.appliedAt).toLocaleString("en-IN")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
