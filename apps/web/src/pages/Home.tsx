import type { PageProps } from "../main.js";
import { dateTime, longDate, minutesBefore, rupees, useExamNotices } from "../data.js";

interface Notice { at: string; title: string; detail?: string; link?: { href: string; label: string }; board?: boolean }

/**
 * The exam's home: every notice is built from what the services have published (answer keys, admit card release,
 * result revisions, the schedule), newest first. Nothing on this page is typed in by hand.
 */
export function Home({ exam, helpdesk }: PageProps) {
  const n = useExamNotices(exam?.id ?? null);
  if (!exam) return null;
  const s = exam.schedule;

  const notices: Notice[] = [{ at: exam.openedAt, title: "Applications opened", detail: `Exam fee ${rupees(exam.feePaise)} (full waiver for eligible applicants)` }];
  if (n?.cards?.released && n.cards.releasedAt) {
    notices.push({ at: n.cards.releasedAt, title: "Admit cards released", detail: `${n.cards.ready.toLocaleString("en-IN")} of ${n.cards.current.toLocaleString("en-IN")} ready to download`, link: { href: "#/card", label: "Download your admit card" } });
  }
  for (const k of n?.keys ?? []) {
    notices.push({
      at: k.publishedAt,
      title: k.kind === "provisional" ? "Provisional answer key published" : `Final answer key published (version ${k.version})`,
      detail: k.kind === "provisional" ? "Objections may be filed per question; an upheld objection is refunded" : k.reason,
      link: { href: `#/keys`, label: "View the answer key" },
    });
  }
  for (const r of n?.revisions ?? []) {
    notices.push({
      at: r.publishAt,
      title: r.revision === 1 ? "Result published" : `Result corrected (revision ${r.revision})`,
      detail: r.revision === 1 ? `${r.rows.toLocaleString("en-IN")} candidates` : `${r.reason}. ${r.changed.toLocaleString("en-IN")} candidates affected.`,
      link: { href: "#/results", label: "Check your result" },
    });
  }
  for (const a of exam.announcements) {
    notices.push({ at: a.publishedAt, title: a.title, detail: a.body || undefined, link: a.linkLabel && a.linkHref ? { href: a.linkHref, label: a.linkLabel } : undefined, board: true });
  }
  if (n?.nextPublicationAt) {
    notices.push({ at: n.nextPublicationAt, title: "Result to be published", detail: `At ${dateTime(n.nextPublicationAt)}, for everyone at once` });
  }
  notices.sort((a, b) => b.at.localeCompare(a.at));

  return (
    <>
      <section className="hero">
        <div>
          <div className="eyebrow">{exam.id}</div>
          <h1>{s.examName}</h1>
          <p>
            Fee {rupees(exam.feePaise)} · {s.shifts.length} shift{s.shifts.length > 1 ? "s" : ""} ·{" "}
            {longDate(s.shifts[0]!.date)}
            {s.shifts.length > 1 && s.shifts.at(-1)!.date !== s.shifts[0]!.date ? ` to ${longDate(s.shifts.at(-1)!.date)}` : ""}
          </p>
        </div>
        <div className="quick">
          <a className="quick-link" href="#/card"><strong>Admit card</strong><span>Where it is, and the PDF</span></a>
          <a className="quick-link" href="#/keys"><strong>Answer key</strong><span>Provisional and final keys</span></a>
          <a className="quick-link" href="#/results"><strong>Result</strong><span>Rank, marks and any changes</span></a>
          <a className="quick-link" href="#/verify"><strong>Verify a card</strong><span>For centre staff</span></a>
        </div>
      </section>

      <div className="two-col">
        <div className="card">
          <h2>Latest updates</h2>
          {!n && <p className="note">Loading...</p>}
          <ul className="timeline">
            {notices.map((x) => (
              <li key={`${x.at}-${x.title}`}>
                <div className="when">{dateTime(x.at)}</div>
                <div className="what">
                  <strong>{x.title}</strong>{x.board && <> <span className="badge info">notice</span></>}
                  {x.detail && <div className="note">{x.detail}</div>}
                  {x.link && <a href={x.link.href}>{x.link.label} →</a>}
                </div>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <div className="card">
            <h2>Examination schedule</h2>
            <table>
              <thead><tr><th>Shift</th><th>Date</th><th>Report by</th><th>Gate closes</th><th>Exam</th></tr></thead>
              <tbody>
                {s.shifts.map((x) => (
                  <tr key={x.shift}>
                    <td>{x.shift}</td>
                    <td>{longDate(x.date)}</td>
                    <td>{minutesBefore(x.starts, s.reportingMinutesBefore)}</td>
                    <td>{minutesBefore(x.starts, s.gateClosesMinutesBefore)}</td>
                    <td>{x.starts}-{x.ends}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card">
            <h2>Candidates often ask</h2>
            <p className="qa"><strong>Where is my admit card?</strong> Open <a href="#/card">Admit card</a> with your candidate id and date of birth. While cards are being made it shows your place in the queue.</p>
            <p className="qa"><strong>Why did my marks change?</strong> Every correction is a numbered revision with a reason. <a href="#/results">Result</a> shows yours, before and after.</p>
            <p className="qa"><strong>Is my old admit card still valid?</strong> Scan its QR code or use <a href="#/verify">Verify a card</a>. A replaced card shows INVALID.</p>
            {(s.helpdesk || helpdesk) && <p className="note">Helpdesk: {s.helpdesk || helpdesk}</p>}
          </div>
        </div>
      </div>
    </>
  );
}
