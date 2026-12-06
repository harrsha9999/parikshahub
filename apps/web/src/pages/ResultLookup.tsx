import { Help } from "../help.js";
import { useEffect, useState } from "react";
import type { PageProps } from "../main.js";
import { dateTime, useExamNotices } from "../data.js";

/** A candidate checks their result: application id + date of birth (public; served by the read model). */
export function ResultLookup({ exam }: PageProps) {
  const [lookups, setLookups] = useState(0);
  // Department names, so "RDPR" can say what it is on hover (a nicety: the code alone still shows if this fails).
  const [departments, setDepartments] = useState<Record<string, { name: string; posts: number }>>({});
  useEffect(() => {
    if (!exam) return;
    void fetch(`/public/departments/${encodeURIComponent(exam.id)}`)
      .then((r) => (r.ok ? r.json() : []))
      .then((rows: Array<{ code: string; name: string; posts: number }>) =>
        setDepartments(Object.fromEntries(rows.map((d) => [d.code, { name: d.name, posts: d.posts }]))))
      .catch(() => undefined);
  }, [exam?.id]);
  const notices = useExamNotices(exam?.id ?? null, lookups);
  const params = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  const [candidate, setCandidate] = useState(params.get("candidate") ?? "");
  const [dob, setDob] = useState("");
  const [state, setState] = useState<{ status: "idle" | "loading" | "done"; body?: any; code?: number }>({ status: "idle" });

  async function lookup(e: React.FormEvent) {
    e.preventDefault();
    setState({ status: "loading" });
    setLookups((n) => n + 1);
    try {
      const res = await fetch(`/results/${encodeURIComponent(exam?.id ?? "")}/${encodeURIComponent(candidate.trim())}?dob=${encodeURIComponent(dob)}`);
      const body = await res.json().catch(() => ({}));
      // A real applicant with no result row: say why, instead of "check your details".
      let applicant = null;
      if (res.status === 404 && body?.status !== "not_published") {
        const a = await fetch(`/public/applicants/${encodeURIComponent(candidate.trim())}?dob=${encodeURIComponent(dob)}`).catch(() => null);
        if (a?.ok) applicant = await a.json();
      }
      setState({ status: "done", code: res.status, body: { ...body, applicant } });
    } catch {
      setState({ status: "done", code: 0, body: {} });
    }
  }

  const r = state.body;
  if (!exam) return null;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Check your result</h1>
          <p>{exam.schedule.examName}. Results appear for everyone at the announced minute. Use your candidate id and date of birth.</p>
        </div>
      </div>
      <Help steps={[<>Enter your applicant id and date of birth, then press <strong>Check</strong>. Results open for everyone at the announced minute.</>, <>You see your rank, normalised marks (adjusted so all three shifts are comparable), raw marks and wrong answers.</>, <><strong>Selected for</strong> shows the department you were selected for. Hover over the code (or tap it) for its full name.</>, <>If a correction was published, <strong>Why your result changed</strong> shows each revision, its reason, and your result before and after.</>]} />
      <div className="card">
        <form className="inline" onSubmit={lookup}>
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
        state.body?.applicant ? (
          <div className="card">
            <h2>{state.body.applicant.fullName}: no result</h2>
            <p className="note">
              Your application ({state.body.applicant.applicationNo}) is on record, but you have no result in this exam: results
              cover only candidates who were given a seat and sat the exam, and no seat was allocated to you (your application came
              after seats were allocated). See the Admit card page for your status.
            </p>
          </div>
        ) : (
          <div className="card"><p className="error">No result for these details. Check the candidate id and date of birth.</p></div>
        )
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
              <div><div className="k">Selected for</div><div className="v">{r.selectedFor ? (
                <span className="tip" tabIndex={0} data-tip={departments[r.selectedFor] ? `${departments[r.selectedFor]!.name}: you are selected for one of its ${departments[r.selectedFor]!.posts} posts` : "The department you are selected for"}>{r.selectedFor}</span>
              ) : "-"}</div></div>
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
      {notices && (notices.revisions.length > 0 || notices.nextPublicationAt) && (
        <div className="card">
          <h2>Result notices</h2>
          <table>
            <thead><tr><th>Revision</th><th>Published</th><th>Reason</th><th>Candidates affected</th></tr></thead>
            <tbody>
              {notices.revisions.map((v) => (
                <tr key={v.revision}><td>{v.revision}</td><td>{dateTime(v.publishAt)}</td><td>{v.reason}</td><td>{v.revision === 1 ? "all" : v.changed.toLocaleString("en-IN")}</td></tr>
              ))}
              {notices.nextPublicationAt && <tr><td>next</td><td>{dateTime(notices.nextPublicationAt)}</td><td colSpan={2}>Goes live for everyone at this minute</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
