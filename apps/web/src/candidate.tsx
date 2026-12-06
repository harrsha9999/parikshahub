import { useEffect, useState } from "react";

/**
 * The candidate's own pages never use a password: the applicant id (given when they applied) and their date of birth
 * prove who is asking, and registration checks both on every request. Kept for this browser tab only.
 */
export interface Who { id: string; dob: string }
const KEY = "ph-candidate";

export function useCandidate() {
  const [who, setWho] = useState<Who | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Who | null;
    } catch {
      return null;
    }
  });
  const remember = (w: Who | null) => {
    if (w) sessionStorage.setItem(KEY, JSON.stringify(w));
    else sessionStorage.removeItem(KEY);
    setWho(w);
  };
  return { who, remember };
}

/** A request to /public/applicants/<id><path>, with the date of birth that proves it is theirs. */
export async function mine(who: Who, path = "", init: RequestInit = {}) {
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`/public/applicants/${encodeURIComponent(who.id)}${path}${sep}dob=${encodeURIComponent(who.dob)}`, init);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

/** Fetch a PDF the candidate is allowed to have and save it as a file (the date of birth never sits in the page address). */
export async function downloadPdf(who: Who, path: string, filename: string): Promise<string | null> {
  const res = await fetch(`/public/applicants/${encodeURIComponent(who.id)}${path}?dob=${encodeURIComponent(who.dob)}`);
  if (!res.ok) return res.status === 404 ? "There is nothing to download yet." : `The download failed (HTTP ${res.status}).`;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  return null;
}

export const rupees = (paise: number) => `Rs ${(paise / 100).toLocaleString("en-IN")}`;

/** Read a validation error from the API ({error, issues}) as one sentence. */
export function problem(body: any, status: number): string {
  if (body?.issues?.length) return body.issues.map((i: any) => `${(i.path ?? []).join(".") || "input"}: ${i.message}`).join("; ");
  return body?.error ?? body?.message ?? `the request failed (HTTP ${status || "network error"})`;
}

export function CandidateSignIn({ onDone, why }: { onDone: (w: Who) => void; why: string }) {
  const [id, setId] = useState("");
  const [dob, setDob] = useState("");
  const [error, setError] = useState("");
  return (
    <div className="card">
      <h2>Your application</h2>
      <p className="note">{why} Use the applicant id you were given when you applied, and your date of birth.</p>
      <form
        className="inline"
        onSubmit={async (e) => {
          e.preventDefault();
          const who = { id: id.trim(), dob };
          const r = await mine(who);
          if (r.status === 200) onDone(who);
          else setError(r.status === 404 ? "No application with these details. Check the id and date of birth." : problem(r.body, r.status));
        }}
      >
        <label className="field">Applicant id<input required value={id} onChange={(e) => setId(e.target.value)} placeholder="xxxxxxxx-xxxx-..." /></label>
        <label className="field">Date of birth<input required type="date" value={dob} onChange={(e) => setDob(e.target.value)} /></label>
        <button type="submit">Continue</button>
      </form>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/**
 * Pay one order. In production this is the gateway's own hosted page; here the gateway simulator plays that part.
 * Pressing Pay again after a timeout returns the same order, so nobody is charged twice. The result is confirmed by
 * the gateway's signed callback to registration (or registration's status query), never by this page.
 */
export function Checkout({ who, purpose, referenceId = "", onPaid, settled }: { who: Who; purpose: "exam_fee" | "objection"; referenceId?: string; onPaid: () => void; settled: boolean }) {
  const [order, setOrder] = useState<{ orderId: string; gatewayOrderId: string | null; amountPaise: number; status: string } | null>(null);
  const [state, setState] = useState<"idle" | "starting" | "paying" | "confirming" | "done">(settled ? "done" : "idle");
  const [error, setError] = useState("");

  useEffect(() => {
    if (settled) setState("done");
  }, [settled]);
  // After paying, wait for registration to hear from the gateway.
  useEffect(() => {
    if (state !== "confirming") return;
    const t = setInterval(onPaid, 1500);
    return () => clearInterval(t);
  }, [state, onPaid]);

  async function start() {
    setError("");
    setState("starting");
    // An objection batch reaches registration a moment after it is filed: try again for a few seconds.
    for (let i = 0; i < 10; i++) {
      const r = await mine(who, "/payments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ purpose, referenceId }) });
      if (r.status === 200 && r.body.order?.gatewayOrderId) {
        setOrder(r.body.order);
        setState("idle");
        return;
      }
      if (r.status === 409) {
        setState("done");
        onPaid();
        return;
      }
      if (r.status !== 200 && r.status !== 404) {
        setError(problem(r.body, r.status));
        setState("idle");
        return;
      }
      await new Promise((res) => setTimeout(res, 1000));
    }
    setError("The payment gateway is slow to answer. Press Pay again: you will not be charged twice.");
    setState("idle");
  }

  async function pay() {
    if (!order?.gatewayOrderId) return;
    setState("paying");
    const res = await fetch(`/checkout/orders/${encodeURIComponent(order.gatewayOrderId)}/pay`, { method: "POST" }).catch(() => null);
    if (res && (res.ok || res.status === 409)) setState("confirming");
    else {
      setError("The gateway did not confirm. Press Pay again: the same order is used, so there is no second charge.");
      setState("idle");
    }
  }

  if (state === "done") return <p><span className="badge ok">paid</span></p>;
  if (!order)
    return (
      <>
        <button onClick={start} disabled={state === "starting"}>{state === "starting" ? "Contacting the gateway..." : "Pay"}</button>
        {error && <p className="error">{error}</p>}
      </>
    );
  return (
    <div className="card" style={{ borderStyle: "dashed" }}>
      <p className="eyebrow">Payment gateway (simulated checkout)</p>
      <p>Order {order.gatewayOrderId} for <strong>{rupees(order.amountPaise)}</strong></p>
      <button onClick={pay} disabled={state !== "idle"}>
        {state === "paying" ? "Paying..." : state === "confirming" ? "Waiting for the gateway's confirmation..." : `Pay ${rupees(order.amountPaise)}`}
      </button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
