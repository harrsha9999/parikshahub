import { Help } from "../help.js";
import { useEffect, useState } from "react";

/** Anyone can check an admit card: paste the token from its QR code (the QR links straight to /verify/<token>). */
export function VerifyCard() {
  const params = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  const [token, setToken] = useState(params.get("token") ?? "");
  const [result, setResult] = useState<any>(null);

  async function check(t: string) {
    // Accept the whole link from the QR code (https://.../verify/<code>) as well as the code alone.
    let code = t.trim();
    const at = code.indexOf("/verify/");
    if (at >= 0) code = code.slice(at + "/verify/".length);
    code = code.split(/[?#\s]/)[0] ?? "";
    const res = await fetch(`/verify/${encodeURIComponent(code)}`, { headers: { accept: "application/json" } });
    setResult(await res.json().catch(() => ({ valid: false, reason: "the check did not answer; try again" })));
  }
  useEffect(() => {
    if (token) void check(token);
    // run once for a token passed in the address
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Verify an admit card</h1>
          <p>Shows whether a card is the current, valid one. A replaced card shows INVALID, with the reason.</p>
        </div>
      </div>
      <Help steps={[<>Scan the QR code on the admit card with a phone camera, or paste the link (or just its code) here.</>, <><strong>VALID</strong> means this is the current version of the card. <strong>INVALID</strong> means it was replaced or was not issued by the board.</>, <>Compare the exam, shift and centre with the printed card, and the initials with the candidate's photo ID. Full names are never shown.</>]} />
      <div className="card">
        <form className="inline" onSubmit={(e) => { e.preventDefault(); void check(token); }}>
          <label className="field">The link or code from the QR code<input placeholder="https://.../verify/... or just the code" required value={token} onChange={(e) => setToken(e.target.value)} style={{ minWidth: 420 }} /></label>
          <button type="submit">Verify</button>
        </form>
      </div>
      {result && (
        <div className="card">
          <div className="verdict" style={{ color: result.valid ? "var(--ok)" : "var(--bad)" }}>{result.valid ? "VALID" : "INVALID"}</div>
          <p>{result.reason}</p>
          {result.centre && (
            <table className="facts">
              <tbody>
                {result.exam?.name && <tr><th>Exam</th><td>{result.exam.name}</td></tr>}
                {result.exam?.date && <tr><th>Exam date</th><td>{new Date(`${result.exam.date}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" })}</td></tr>}
                <tr><th>Shift</th><td>{result.shift}{result.exam?.starts ? `, ${result.exam.starts} to ${result.exam.ends}` : ""}</td></tr>
                {result.exam?.reportBy && <tr><th>Report by</th><td>{result.exam.reportBy} (gate closes {result.exam.gateCloses})</td></tr>}
                <tr><th>Exam centre</th><td>{result.centre}</td></tr>
                <tr><th>Candidate</th><td>{result.candidate?.initials} (application number ends {result.candidate?.applicationNoEnding})</td></tr>
                <tr><th>Card version</th><td>{result.version}{result.issuedAt ? `, issued ${result.issuedAt}` : ""}</td></tr>
              </tbody>
            </table>
          )}
        </div>
      )}
    </>
  );
}
