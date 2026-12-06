import { useState } from "react";

/**
 * Staff sign-in for this browser tab only (sessionStorage), sent as HTTP basic auth with each staff request.
 * Candidates never sign in. Which areas a login can reach is decided by the gateway, not by this page.
 */
const KEY = "ph-staff-auth";

export function staffFetch(url: string, init: RequestInit = {}) {
  const auth = sessionStorage.getItem(KEY);
  const headers = new Headers(init.headers);
  if (auth) headers.set("authorization", `Basic ${auth}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return fetch(url, { ...init, headers });
}

export const staffUser = () => {
  const auth = sessionStorage.getItem(KEY);
  return auth ? atob(auth).split(":")[0] ?? null : null;
};

export function signOut() {
  sessionStorage.removeItem(KEY);
}

/**
 * The staff sign-in. It checks the login against `probe` (a page this role may read) before going on, so a wrong
 * password says so instead of silently doing nothing. The user name is picked from the roles this page accepts.
 */
export function StaffLogin({ onDone, roles, probe }: { onDone: () => void; roles: string[]; probe: string }) {
  const [user, setUser] = useState(roles[0]!);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div className="card">
      <h2>Staff sign-in</h2>
      <p className="note">
        This page is for board staff. Choose your user name ({roles.join(" or ")}) and enter its password. Candidates do not need to sign in anywhere.
      </p>
      <form
        className="inline"
        onSubmit={async (e) => {
          e.preventDefault();
          setError("");
          setBusy(true);
          sessionStorage.setItem(KEY, btoa(`${user}:${password}`));
          const res = await staffFetch(probe).catch(() => null);
          setBusy(false);
          if (res && res.ok) {
            setPassword("");
            onDone();
            return;
          }
          sessionStorage.removeItem(KEY);
          setError(
            !res ? "Could not reach the server. Try again in a moment."
              : res.status === 401 || res.status === 403 ? "That user name and password were not accepted for this page. Check the password for this user name."
              : `The server answered HTTP ${res.status}. Try again in a moment.`,
          );
        }}
      >
        <label className="field">User name
          <select value={user} onChange={(e) => setUser(e.target.value)} autoComplete="username">
            {roles.map((r) => <option key={r}>{r}</option>)}
          </select>
        </label>
        <label className="field">Password<input type="password" required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" /></label>
        <button type="submit" disabled={busy}>{busy ? "Checking..." : "Sign in"}</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
