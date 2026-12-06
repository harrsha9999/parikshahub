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

export function StaffLogin({ onDone, role }: { onDone: () => void; role: string }) {
  const [user, setUser] = useState(role);
  const [password, setPassword] = useState("");
  return (
    <div className="card">
      <h2>Staff sign-in</h2>
      <p className="note">This page is for the board's {role} login. Candidates do not need to sign in anywhere.</p>
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          sessionStorage.setItem(KEY, btoa(`${user}:${password}`));
          setPassword("");
          onDone();
        }}
      >
        <label className="field">User<input value={user} onChange={(e) => setUser(e.target.value)} autoComplete="username" /></label>
        <label className="field">Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" /></label>
        <button type="submit">Sign in</button>
      </form>
    </div>
  );
}
