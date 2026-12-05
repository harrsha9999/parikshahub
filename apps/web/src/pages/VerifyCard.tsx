import { useEffect, useState } from "react";

/** Anyone can check an admit card: paste the token from its QR code (the QR links straight to /verify/<token>). */
export function VerifyCard() {
  const params = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  const [token, setToken] = useState(params.get("token") ?? "");
  const [result, setResult] = useState<any>(null);

  async function check(t: string) {
    const res = await fetch(`/verify/${encodeURIComponent(t.trim())}`);
    setResult(await res.json());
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
      <div className="card">
        <form className="inline" onSubmit={(e) => { e.preventDefault(); void check(token); }}>
          <label className="field">Token from the QR code<input required value={token} onChange={(e) => setToken(e.target.value)} style={{ minWidth: 420 }} /></label>
          <button type="submit">Verify</button>
        </form>
      </div>
      {result && (
        <div className="card">
          <div className="verdict" style={{ color: result.valid ? "var(--ok)" : "var(--bad)" }}>{result.valid ? "VALID" : "INVALID"}</div>
          <p>{result.reason}</p>
          {result.centre && (
            <p className="note">
              Version {result.version} · {result.centre} · shift {result.shift} · candidate {result.candidate?.initials} (application ending {result.candidate?.applicationNoEnding})
            </p>
          )}
        </div>
      )}
    </>
  );
}
