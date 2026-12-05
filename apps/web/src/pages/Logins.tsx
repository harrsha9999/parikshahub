/** The demo logins (published on purpose: this is a demo site with generated data). */
const ROLES: Array<[string, string, string]> = [
  ["operator", "Controller of examinations: everything, including the operations console", "/api/*"],
  ["finance", "Payments, ledger and refunds", "/api/registration/*"],
  ["expert", "Answer keys, objections, normalisation", "/api/evaluation/* (keys, objections)"],
  ["hub", "Scanning hub uploads", "/api/evaluation/hubs/*"],
  ["reviewer", "Human review of unreadable sheets", "/api/evaluation/* (review)"],
  ["helpdesk", "Read-only lookups: admit card status, why marks changed", "GET only"],
  ["department", "The Public Works (PWD) department's selections feed", "/api/notification/departments/PWD/*"],
];

export function Logins() {
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Demo logins</h1>
          <p>Each role has its own login; the browser asks for it when you open a staff page or API.</p>
        </div>
      </div>
      <div className="card">
        <table>
          <thead><tr><th>Role</th><th>Can</th><th>Reaches</th><th>Password</th></tr></thead>
          <tbody>
            {ROLES.map(([role, can, reaches]) => (
              <tr key={role}>
                <td className="mono">{role}</td>
                <td>{can}</td>
                <td className="mono note">{reaches}</td>
                <td className="mono">ph-{role}-demo</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="note" style={{ marginTop: 12 }}>
          Candidates do not log in: results need the candidate id and date of birth; admit cards are verified by their QR code.
        </p>
      </div>
    </>
  );
}
