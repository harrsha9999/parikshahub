import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AdmitCard } from "./pages/AdmitCard.js";
import { Logins } from "./pages/Logins.js";
import { Operations } from "./pages/Operations.js";
import { ResultLookup } from "./pages/ResultLookup.js";
import { VerifyCard } from "./pages/VerifyCard.js";
import "./styles.css";

/** A four-page app does not need a routing library: the page is the part of the URL after "#". */
const PAGES: Record<string, { title: string; group: string; render: () => React.ReactElement }> = {
  "/results": { title: "Check your result", group: "Candidates", render: () => <ResultLookup /> },
  "/card": { title: "Your admit card", group: "Candidates", render: () => <AdmitCard /> },
  "/verify": { title: "Verify an admit card", group: "Candidates", render: () => <VerifyCard /> },
  "/ops": { title: "Operations console", group: "Board staff", render: () => <Operations /> },
  "/logins": { title: "Demo logins", group: "Board staff", render: () => <Logins /> },
};

function currentPath() {
  const p = window.location.hash.replace(/^#/, "").split("?")[0] || "/results";
  return PAGES[p] ? p : "/results";
}

function App() {
  const [path, setPath] = useState(currentPath());
  useEffect(() => {
    const onHash = () => setPath(currentPath());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const groups = [...new Set(Object.values(PAGES).map((p) => p.group))];
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">PH</span> ParikshaHub
        </div>
        <nav className="nav">
          {groups.map((g) => (
            <div key={g}>
              <div className="nav-group">{g}</div>
              {Object.entries(PAGES)
                .filter(([, p]) => p.group === g)
                .map(([to, p]) => (
                  <a key={to} href={`#${to}`} className={to === path ? "active" : ""}>
                    {p.title}
                  </a>
                ))}
            </div>
          ))}
        </nav>
      </aside>
      <main className="main">{PAGES[path]!.render()}</main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
