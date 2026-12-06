import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useExams, type Exam } from "./data.js";
import { Admin } from "./pages/Admin.js";
import { Apply } from "./pages/Apply.js";
import { AdmitCard } from "./pages/AdmitCard.js";
import { AnswerKeys } from "./pages/AnswerKeys.js";
import { Home } from "./pages/Home.js";
import { Objections } from "./pages/Objections.js";
import { Operations } from "./pages/Operations.js";
import { ResultLookup } from "./pages/ResultLookup.js";
import { Review } from "./pages/Review.js";
import { VerifyCard } from "./pages/VerifyCard.js";
import "./styles.css";

export interface PageProps { exam: Exam | null; helpdesk?: string }

/** A small app does not need a routing library: the page is the part of the address after "#". */
const PAGES: Record<string, { title: string; staff?: boolean; render: (p: PageProps) => React.ReactElement }> = {
  "/": { title: "Home", render: (p) => <Home {...p} /> },
  "/apply": { title: "Apply", render: (p) => <Apply {...p} /> },
  "/card": { title: "Admit card", render: (p) => <AdmitCard {...p} /> },
  "/keys": { title: "Answer key", render: (p) => <AnswerKeys {...p} /> },
  "/objections": { title: "Objections", render: (p) => <Objections {...p} /> },
  "/results": { title: "Result", render: (p) => <ResultLookup {...p} /> },
  "/verify": { title: "Verify a card", render: () => <VerifyCard /> },
  "/ops": { title: "Operations console", staff: true, render: () => <Operations /> },
  "/review": { title: "Sheet review", staff: true, render: (p) => <Review {...p} /> },
  "/admin": { title: "Admin", staff: true, render: (p) => <Admin {...p} /> },
};

function currentPath() {
  const p = window.location.hash.replace(/^#/, "").split("?")[0] || "/";
  return PAGES[p] ? p : "/";
}

function App() {
  const [path, setPath] = useState(currentPath());
  const { platform, board, tagline, helpdesk, exams, failed } = useExams();
  const [examId, setExamId] = useState<string | null>(localStorage.getItem("ph-exam"));
  useEffect(() => {
    const onHash = () => setPath(currentPath());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => {
    if (exams && exams.length > 0 && !exams.some((e) => e.id === examId)) setExamId(exams[0]!.id);
  }, [exams, examId]);
  const exam = exams?.find((e) => e.id === examId) ?? null;
  const choose = (id: string) => {
    setExamId(id);
    localStorage.setItem("ph-exam", id);
  };

  return (
    <div className="app">
      <header className="masthead">
        <div className="masthead-inner">
          <a className="brand" href="#/">
            <span className="brand-mark">{(platform.match(/[A-Z]/g)?.join("") || platform.slice(0, 1)).slice(0, 2)}</span>
            <span>
              <span className="brand-name">{platform}</span>
              <span className="brand-sub">{[board, tagline].filter(Boolean).join(" · ")}</span>
            </span>
          </a>
          {exams && exams.length > 0 && (
            <label className="exam-pick">
              <span>Exam</span>
              <select value={exam?.id ?? ""} onChange={(e) => choose(e.target.value)}>
                {exams.map((e) => (
                  <option key={e.id} value={e.id}>{e.schedule.examName}</option>
                ))}
              </select>
            </label>
          )}
        </div>
        <nav className="topnav">
          <div className="topnav-inner">
            {Object.entries(PAGES)
              .filter(([, p]) => !p.staff)
              .map(([to, p]) => (
                <a key={to} href={`#${to}`} className={to === path ? "active" : ""}>{p.title}</a>
              ))}
            <span className="spacer" />
            <span className="staff-label">Board staff</span>
            {Object.entries(PAGES)
              .filter(([, p]) => p.staff)
              .map(([to, p]) => (
                <a key={to} href={`#${to}`} className={to === path ? "active" : ""}>{p.title}</a>
              ))}
          </div>
        </nav>
      </header>
      <main className="main">
        {failed && <div className="card"><p className="error">The exam list could not be loaded. Please try again in a minute.</p></div>}
        {exams && exams.length === 0 && !PAGES[path]!.staff && path !== "/verify" && (
          <div className="card"><p>No examination has been announced yet.</p></div>
        )}
        {PAGES[path]!.render({ exam, helpdesk })}
      </main>
      <footer className="footer">
        {platform}{board ? ` for the ${board}` : ""} · Candidates never need to log in: use your candidate id and date of birth. ·
        Admit cards can be checked by anyone through their QR code.
      </footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
