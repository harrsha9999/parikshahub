import { Help } from "../help.js";
import { useCallback, useEffect, useState } from "react";

import { StaffLogin, staffFetch as authed } from "../staff.js";

interface Check { invariant: number; name: string; ok: boolean; detail: string; service: string }
interface Queue { name: string; ready: number; inFlight: number; consumers: number; deadLetter: boolean }

/**
 * Operations console: the ten invariants across every service (live, from /api/ops/invariants), queue depths and
 * dead letters, and one cycle's publication state. Behind the operator login (the browser asks for it).
 */
export function Operations() {
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [queues, setQueues] = useState<{ deadLettered: number; queues: Queue[] } | null>(null);
  const [error, setError] = useState("");
  const [cycle, setCycle] = useState("");
  const [cycleView, setCycleView] = useState<any>(null);
  const [needLogin, setNeedLogin] = useState(false);

  const refresh = useCallback(async () => {
    setError("");
    try {
      const [inv, q] = await Promise.all([authed("/api/ops/invariants"), authed("/api/ops/queues")]);
      if (inv.status === 401 || q.status === 401) {
        setNeedLogin(true);
        return;
      }
      setNeedLogin(false);
      if (!inv.ok || !q.ok) throw new Error(`HTTP ${inv.status}/${q.status}`);
      setChecks((await inv.json()).checks);
      setQueues(await q.json());
    } catch (e) {
      setError(`Could not load: ${(e as Error).message}. Try Refresh in a minute.`);
    }
  }, []);
  useEffect(() => {
    void refresh();
    // One check at a time: the next starts 30 s after the previous one finished, never on top of it.
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const loop = async () => {
      await refresh();
      if (!stop) timer = setTimeout(() => void loop(), 30_000);
    };
    timer = setTimeout(() => void loop(), 30_000);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [refresh]);

  async function loadCycle(e: React.FormEvent) {
    e.preventDefault();
    const c = encodeURIComponent(cycle.trim());
    const [rev, ready, evalRev] = await Promise.all([
      authed(`/api/results/cycles/${c}/revisions`).then((r) => r.json()),
      authed(`/api/evaluation/internal/cycles/${c}/publication-readiness`).then((r) => r.json()),
      authed(`/api/evaluation/cycles/${c}/revisions`).then((r) => r.json()),
    ]);
    setCycleView({ rev, ready, evalRev });
  }

  const passing = checks?.filter((c) => c.ok).length ?? 0;
  const activeQueues = queues?.queues.filter((q) => !q.name.includes(".retry.")) ?? [];
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Operations console</h1>
          <p>The ten invariants, checked live in every service. Queues and dead letters. A cycle's publication state.</p>
        </div>
        <button className="secondary" onClick={() => void refresh()}>Refresh</button>
      </div>
      <Help steps={[<>Sign in as <strong>admin</strong>. The page refreshes every 30 seconds, or press <strong>Refresh</strong>.</>, <><strong>Invariants</strong>: the ten rules the platform must never break, checked live in every service. Every row should say <strong>holds</strong>.</>, <><strong>Queues</strong>: work waiting and being handled per worker. <strong>Dead-lettered</strong> messages failed repeatedly and need a person.</>, <><strong>A cycle's publication state</strong>: type an exam id (for example demo-2027) to see why results can or cannot be published yet.</>]} />
      {error && <p className="error">{error}</p>}
      {needLogin && <StaffLogin roles={["admin"]} probe="/api/ops/queues" onDone={() => void refresh()} />}

      <div className="grid tiles" style={{ marginBottom: 18 }}>
        <div className="tile"><div className="label">Invariant checks passing</div><div className="value">{checks ? `${passing} / ${checks.length}` : "-"}</div></div>
        <div className="tile"><div className="label">Messages waiting</div><div className="value">{queues ? activeQueues.filter((q) => !q.deadLetter).reduce((n, q) => n + q.ready, 0) : "-"}</div></div>
        <div className="tile"><div className="label">Dead-lettered (need a person)</div><div className="value">{queues?.deadLettered ?? "-"}</div></div>
        <div className="tile"><div className="label">Queues</div><div className="value">{queues ? activeQueues.length : "-"}</div></div>
      </div>

      <div className="card">
        <h2>Invariants</h2>
        <table>
          <thead><tr><th>#</th><th>Rule</th><th>Service</th><th>Status</th><th>Detail</th></tr></thead>
          <tbody>
            {checks?.map((c, i) => (
              <tr key={i}>
                <td>{c.invariant}</td>
                <td>{c.name}</td>
                <td className="mono">{c.service}</td>
                <td><span className={`badge ${c.ok ? "ok" : "bad"}`}>{c.ok ? "holds" : "BROKEN"}</span></td>
                <td className="note">{c.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h2>Queues</h2>
        <table>
          <thead><tr><th>Queue</th><th>Waiting</th><th>Being handled</th><th>Workers</th></tr></thead>
          <tbody>
            {activeQueues.map((q) => (
              <tr key={q.name}>
                <td className="mono">{q.name} {q.deadLetter && <span className="badge warn">dead letters</span>}</td>
                <td>{q.ready}</td>
                <td>{q.inFlight}</td>
                <td>{q.deadLetter ? "-" : q.consumers}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h2>A cycle's publication state</h2>
        <form className="inline" onSubmit={loadCycle}>
          <label className="field">Cycle id<input value={cycle} onChange={(e) => setCycle(e.target.value)} placeholder="e.g. demo-2027" /></label>
          <button type="submit">Show</button>
        </form>
        {cycleView && (
          <div style={{ marginTop: 14 }}>
            <p>
              Publication gate:{" "}
              <span className={`badge ${cycleView.ready.ready ? "ok" : "warn"}`}>{cycleView.ready.ready ? "clear" : "blocked"}</span>{" "}
              <span className="note">key v{cycleView.ready.keyVersion ?? "-"} ({cycleView.ready.keyKind ?? "-"}), normalisation v{cycleView.ready.normVersion ?? "-"}</span>
            </p>
            {cycleView.ready.blockers?.length > 0 && <ul>{cycleView.ready.blockers.map((b: string) => <li key={b} className="note">{b}</li>)}</ul>}
            <table>
              <thead><tr><th>Revision</th><th>Status</th><th>Goes live</th><th>Rows</th><th>Changed</th><th>Reason</th></tr></thead>
              <tbody>
                {(cycleView.rev as any[]).map((r) => (
                  <tr key={r.revision}>
                    <td>{r.revision}</td>
                    <td><span className={`badge ${r.status === "published" ? "ok" : r.status === "scheduled" ? "info" : "warn"}`}>{r.status}</span></td>
                    <td>{new Date(r.publish_at).toLocaleString()}</td>
                    <td>{r.rows}</td>
                    <td>{r.changed}</td>
                    <td className="note">{r.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
