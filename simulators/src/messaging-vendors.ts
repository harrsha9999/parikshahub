import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import express, { type Router } from "express";
import { log } from "@ph/messaging";

/**
 * SMS vendor simulator (from the IT cell): accepts at most 100 messages a second, and silently drops about 2% of the
 * messages it accepts: no delivery receipt ever comes for those. Receipts for the rest are sent to our receipt URL.
 * It keeps its own record of every message per phone, so tests can prove nobody got the same SMS twice.
 */
export interface SmsFaults {
  ratePerSecond: number;
  dropRate: number;
  receiptDelayMs: number;
}
const SMS_DEFAULTS: SmsFaults = { ratePerSecond: 100, dropRate: 0.02, receiptDelayMs: 200 };

/** WhatsApp simulator: reliable, but its delivery receipts arrive late. */
export interface WhatsAppFaults {
  receiptDelayMs: number;
  down: boolean;
}
const WA_DEFAULTS: WhatsAppFaults = { receiptDelayMs: 3000, down: false };

const unit = (s: string) => createHash("sha256").update(s).digest().readUInt32BE(0) / 2 ** 32;

async function postReceipt(url: string, body: object) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, attempt * 500));
  }
}

export function smsRouter(receiptUrl: string): Router {
  const router = express.Router();
  let faults = { ...SMS_DEFAULTS };
  let windowSecond = 0;
  let windowCount = 0;
  let maxPerSecondSeen = 0;
  let rejectedOverLimit = 0;
  const sent: Array<{ to: string; ref: string; messageId: string; dropped: boolean; at: number }> = [];

  router.post("/send", (req, res) => {
    const { to, text, ref } = req.body as { to?: string; text?: string; ref?: string };
    if (!to || !text || !ref) {
      res.status(400).json({ error: "to, text and ref are required" });
      return;
    }
    const second = Math.floor(Date.now() / 1000);
    if (second !== windowSecond) {
      windowSecond = second;
      windowCount = 0;
    }
    if (windowCount >= faults.ratePerSecond) {
      rejectedOverLimit++;
      res.status(429).json({ error: "rate limit exceeded" });
      return;
    }
    windowCount++;
    maxPerSecondSeen = Math.max(maxPerSecondSeen, windowCount);
    const messageId = `sms_${createHash("sha256").update(`${ref}|${sent.length}`).digest("hex").slice(0, 12)}`;
    const dropped = unit(`drop|${ref}`) < faults.dropRate;
    sent.push({ to, ref, messageId, dropped, at: Date.now() });
    if (!dropped) setTimeout(() => void postReceipt(receiptUrl, { messageId, ref, status: "delivered" }), faults.receiptDelayMs);
    res.json({ messageId, status: "accepted" });
  });

  router.put("/_faults", (req, res) => {
    faults = { ...SMS_DEFAULTS, ...(req.body as Partial<SmsFaults>) };
    res.json(faults);
  });
  // GET counts everything (or a ref prefix); POST { refs } counts exactly one campaign's messages, so traffic from
  // other cycles at the same time (late fallbacks, say) cannot leak into a test's numbers.
  router.get("/_stats", (req, res) => {
    const prefix = (req.query.refPrefix as string | undefined) ?? "";
    res.json(smsStats(sent.filter((s) => s.ref.startsWith(prefix))));
  });
  router.post("/_stats", (req, res) => {
    const refs = new Set((req.body as { refs?: string[] }).refs ?? []);
    res.json(smsStats(sent.filter((s) => refs.has(s.ref))));
  });
  function smsStats(mine: typeof sent) {
    const perPhone = new Map<string, number>();
    const perRef = new Map<string, number>();
    for (const s of mine) {
      perPhone.set(s.to, (perPhone.get(s.to) ?? 0) + 1);
      perRef.set(s.ref, (perRef.get(s.ref) ?? 0) + 1);
    }
    return {
      accepted: mine.length,
      droppedSilently: mine.filter((s) => s.dropped).length,
      duplicateRefs: [...perRef.values()].filter((n) => n > 1).length,
      maxPerSecondSeen,
      rejectedOverLimit,
      phones: perPhone.size,
    };
  }
  router.post("/_reset-stats", (_req, res) => {
    maxPerSecondSeen = 0;
    rejectedOverLimit = 0;
    res.json({ ok: true });
  });
  return router;
}

export function whatsappRouter(receiptUrl: string): Router {
  const router = express.Router();
  let faults = { ...WA_DEFAULTS };
  const sent: Array<{ to: string; ref: string; messageId: string }> = [];

  router.post("/send", (req, res) => {
    if (faults.down) {
      res.status(503).json({ error: "WhatsApp is unavailable" });
      return;
    }
    const { to, text, ref } = req.body as { to?: string; text?: string; ref?: string };
    if (!to || !text || !ref) {
      res.status(400).json({ error: "to, text and ref are required" });
      return;
    }
    const messageId = `wa_${createHash("sha256").update(`${ref}|${sent.length}`).digest("hex").slice(0, 12)}`;
    sent.push({ to, ref, messageId });
    setTimeout(() => void postReceipt(receiptUrl, { messageId, ref, status: "delivered" }), faults.receiptDelayMs);
    res.json({ messageId, status: "accepted" });
  });
  router.put("/_faults", (req, res) => {
    faults = { ...WA_DEFAULTS, ...(req.body as Partial<WhatsAppFaults>) };
    res.json(faults);
  });
  const waStats = (mine: typeof sent) => {
    const perRef = new Map<string, number>();
    for (const s of mine) perRef.set(s.ref, (perRef.get(s.ref) ?? 0) + 1);
    return { accepted: mine.length, duplicateRefs: [...perRef.values()].filter((n) => n > 1).length };
  };
  router.get("/_stats", (req, res) => {
    const prefix = (req.query.refPrefix as string | undefined) ?? "";
    res.json(waStats(sent.filter((s) => s.ref.startsWith(prefix))));
  });
  router.post("/_stats", (req, res) => {
    const refs = new Set((req.body as { refs?: string[] }).refs ?? []);
    res.json(waStats(sent.filter((s) => refs.has(s.ref))));
  });
  return router;
}

/**
 * Department endpoint simulator: one webhook per department code. It verifies every message's Ed25519 signature
 * with the board's public key (exactly what a real department must do), rejects bad ones, and can be switched
 * "down" per department.
 */
export function departmentRouter(publicKeyUrl: string): Router {
  const router = express.Router();
  const down = new Set<string>();
  // Keyed by department and cycle: sequence numbers are gap-free per department within one exam cycle.
  const received = new Map<string, Array<{ seq: number; revision: number; type: string; cycleId: string; at: number }>>();
  let rejectedBadSignature = 0;
  let key: KeyObject | null = null;

  async function publicKey(): Promise<KeyObject> {
    if (key) return key;
    const res = await fetch(publicKeyUrl, { signal: AbortSignal.timeout(5000) });
    key = createPublicKey(await res.text());
    return key;
  }

  router.post("/:code/webhook", express.text({ type: "*/*", limit: "5mb" }), async (req, res) => {
    const code = req.params.code;
    if (down.has(code)) {
      res.status(503).json({ error: `department ${code} endpoint is down` });
      return;
    }
    const ts = req.header("x-ph-timestamp") ?? "";
    const sig = req.header("x-ph-signature") ?? "";
    const body = typeof req.body === "string" ? req.body : "";
    let ok = false;
    try {
      ok = verify(null, Buffer.from(`${ts}.${body}`), await publicKey(), Buffer.from(sig, "base64url"));
    } catch {
      ok = false;
    }
    if (!ok) {
      rejectedBadSignature++;
      res.status(401).json({ error: "bad signature" });
      return;
    }
    const msg = JSON.parse(body) as { seq: number; revision: number; type: string; cycleId: string };
    const slot = `${code}|${msg.cycleId}`;
    const list = received.get(slot) ?? [];
    // A redelivered message (same seq in the same cycle) is acknowledged again but kept once.
    if (!list.some((m) => m.seq === msg.seq)) list.push({ seq: msg.seq, revision: msg.revision, type: msg.type, cycleId: msg.cycleId, at: Date.now() });
    received.set(slot, list);
    res.json({ ok: true });
  });

  router.put("/_faults", express.json(), (req, res) => {
    const { down: d } = req.body as { down?: string[] };
    down.clear();
    for (const c of d ?? []) down.add(c);
    log.info({ down: [...down] }, "department sim: endpoints down");
    res.json({ down: [...down] });
  });
  router.get("/_received", (req, res) => {
    const code = String(req.query.code);
    const cycleId = req.query.cycleId === undefined ? undefined : String(req.query.cycleId);
    const all = [...received.entries()].filter(([slot]) => slot.startsWith(`${code}|`) && (cycleId === undefined || slot === `${code}|${cycleId}`));
    res.json({ received: all.flatMap(([, list]) => list), rejectedBadSignature });
  });
  return router;
}
