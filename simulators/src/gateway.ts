import { createHmac, randomUUID } from "node:crypto";
import express, { type Router } from "express";
import { log } from "@ph/messaging";

/**
 * A payment gateway simulator, shaped like a real one (Razorpay-style):
 *
 *   POST /orders            create an order for a receipt (our order id); the same receipt returns the same order
 *   POST /orders/:id/pay    the applicant pays on the gateway's page; money is captured, then callbacks are sent
 *   GET  /orders/:id        status query
 *   POST /refunds           refund a payment; the same idempotency key never refunds twice
 *
 * Fault switches (PUT /_faults) reproduce what Finance told us: the gateway times out, sends the same callback twice,
 * sends one late, or its status query disagrees with its callback. GET /_ledger is the gateway's own record of money
 * taken and returned, which the tests use to prove nobody was charged twice.
 */
export interface GatewayFaults {
  /** Delay before answering "create order" (the order is created first, as a real gateway would). */
  createOrderDelayMs: number;
  /** Delay before answering "pay" (the money is captured first): the applicant's page times out. */
  payResponseDelayMs: number;
  /** One entry per callback to send after a capture: "now", a delay in ms, or "held" (sent on /_callbacks/release). */
  callbackPlan: Array<"now" | "held" | number>;
  /** Send no callbacks at all. */
  dropCallbacks: boolean;
  /** The status query reports "pending" even after capture. */
  statusLies: boolean;
  /** Delay before answering a refund (the refund is recorded first): the caller times out not knowing it worked. */
  refundResponseDelayMs: number;
}

const DEFAULT_FAULTS: GatewayFaults = {
  createOrderDelayMs: 0,
  payResponseDelayMs: 0,
  callbackPlan: ["now"],
  dropCallbacks: false,
  statusLies: false,
  refundResponseDelayMs: 0,
};

interface GatewayOrder {
  id: string;
  receipt: string;
  amountPaise: number;
  status: "created" | "captured";
  paymentId: string | null;
}

interface LedgerLine {
  kind: "capture" | "refund";
  receipt: string;
  orderId: string;
  paymentId: string;
  amountPaise: number;
  at: string;
}

export interface GatewayOptions {
  callbackUrl: string;
  secret: string;
}

/** HMAC-SHA256 of the exact body bytes with the shared secret. The receiver recomputes it to prove who sent it. */
export function signGatewayBody(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

export function gatewayRouter(options: GatewayOptions): Router {
  const router = express.Router();
  let faults: GatewayFaults = { ...DEFAULT_FAULTS };
  const orders = new Map<string, GatewayOrder>();
  const orderByReceipt = new Map<string, string>();
  const refundsByKey = new Map<string, LedgerLine>();
  const ledger: LedgerLine[] = [];
  const held: string[] = [];

  async function deliver(body: string): Promise<void> {
    const signature = signGatewayBody(body, options.secret);
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const res = await fetch(options.callbackUrl, {
          method: "POST",
          headers: { "content-type": "application/json", "x-gateway-signature": signature },
          body,
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) return;
        log.warn({ status: res.status, attempt }, "gateway sim: callback rejected, will retry");
      } catch (err) {
        log.warn({ err, attempt }, "gateway sim: callback failed, will retry");
      }
      await sleep(attempt * 500);
    }
  }

  function scheduleCallbacks(order: GatewayOrder): void {
    if (faults.dropCallbacks) return;
    const body = JSON.stringify({
      event: "payment.captured",
      orderId: order.id,
      receipt: order.receipt,
      paymentId: order.paymentId,
      amountPaise: order.amountPaise,
      status: "captured",
    });
    for (const when of faults.callbackPlan) {
      if (when === "held") held.push(body);
      else setTimeout(() => void deliver(body), when === "now" ? 0 : when);
    }
  }

  router.post("/orders", async (req, res) => {
    const { receipt, amountPaise } = req.body as { receipt?: string; amountPaise?: number };
    if (!receipt || !Number.isInteger(amountPaise) || amountPaise! <= 0) {
      res.status(400).json({ error: "receipt and a positive integer amountPaise are required" });
      return;
    }
    let id = orderByReceipt.get(receipt);
    if (!id) {
      id = `order_${randomUUID().slice(0, 12)}`;
      orders.set(id, { id, receipt, amountPaise: amountPaise!, status: "created", paymentId: null });
      orderByReceipt.set(receipt, id);
    }
    await sleep(faults.createOrderDelayMs);
    res.status(201).json(publicOrder(orders.get(id)!));
  });

  router.post("/orders/:id/pay", async (req, res) => {
    const order = orders.get(req.params.id);
    if (!order) {
      res.status(404).json({ error: "no such order" });
      return;
    }
    if (order.status === "captured") {
      res.status(409).json({ error: "this order is already paid", order: publicOrder(order) });
      return;
    }
    order.status = "captured";
    order.paymentId = `pay_${randomUUID().slice(0, 12)}`;
    ledger.push(line("capture", order, order.paymentId, order.amountPaise));
    scheduleCallbacks(order);
    await sleep(faults.payResponseDelayMs);
    res.json(publicOrder(order));
  });

  router.get("/orders/:id", (req, res) => {
    const order = orders.get(req.params.id);
    if (!order) {
      res.status(404).json({ error: "no such order" });
      return;
    }
    const shown = faults.statusLies ? { ...order, status: "created" as const, paymentId: null } : order;
    res.json(publicOrder(shown));
  });

  router.post("/refunds", async (req, res) => {
    const { paymentId, amountPaise, idempotencyKey } = req.body as {
      paymentId?: string;
      amountPaise?: number;
      idempotencyKey?: string;
    };
    if (!paymentId || !idempotencyKey || !Number.isInteger(amountPaise)) {
      res.status(400).json({ error: "paymentId, amountPaise and idempotencyKey are required" });
      return;
    }
    const existing = refundsByKey.get(idempotencyKey);
    if (existing) {
      res.json({ refundId: `rfnd_${idempotencyKey}`, status: "processed", repeated: true });
      return;
    }
    const order = [...orders.values()].find((o) => o.paymentId === paymentId);
    if (!order) {
      res.status(404).json({ error: "no such payment" });
      return;
    }
    const refund = line("refund", order, paymentId, amountPaise!);
    refundsByKey.set(idempotencyKey, refund);
    ledger.push(refund);
    await sleep(faults.refundResponseDelayMs);
    res.json({ refundId: `rfnd_${idempotencyKey}`, status: "processed", repeated: false });
  });

  // ---- simulator controls ----
  router.get("/_faults", (_req, res) => {
    res.json(faults);
  });
  router.put("/_faults", (req, res) => {
    faults = { ...DEFAULT_FAULTS, ...(req.body as Partial<GatewayFaults>) };
    log.info({ faults }, "gateway sim: faults set");
    res.json(faults);
  });
  router.post("/_callbacks/release", async (_req, res) => {
    const bodies = held.splice(0);
    await Promise.all(bodies.map(deliver));
    res.json({ released: bodies.length });
  });
  router.get("/_ledger", (req, res) => {
    const receipt = req.query.receipt as string | undefined;
    res.json(receipt ? ledger.filter((l) => l.receipt === receipt) : ledger);
  });

  return router;
}

function publicOrder(o: GatewayOrder) {
  return { id: o.id, receipt: o.receipt, amountPaise: o.amountPaise, status: o.status, paymentId: o.paymentId };
}

function line(kind: LedgerLine["kind"], o: GatewayOrder, paymentId: string, amountPaise: number): LedgerLine {
  return { kind, receipt: o.receipt, orderId: o.id, paymentId, amountPaise, at: new Date().toISOString() };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
