import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "./config.js";

/**
 * Calls to the payment gateway. Every call has a timeout; a timeout means "we do not know", never "it failed".
 */
export class GatewayTimeout extends Error {
  override readonly name = "GatewayTimeout";
}

export interface GatewayOrderView {
  id: string;
  receipt: string;
  amountPaise: number;
  status: "created" | "captured" | "failed";
  paymentId: string | null;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${config.gatewayUrl}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(config.gatewayTimeoutMs),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new GatewayTimeout(`gateway did not answer ${method} ${path} within ${config.gatewayTimeoutMs} ms`);
    }
    throw err;
  }
  if (!res.ok) throw new Error(`gateway ${method} ${path} answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

/** Our order id is the receipt: asking again with the same receipt returns the same gateway order. */
export const gateway = {
  createOrder: (receipt: string, amountPaise: number) =>
    call<GatewayOrderView>("POST", "/orders", { receipt, amountPaise }),
  getOrder: (gatewayOrderId: string) => call<GatewayOrderView>("GET", `/orders/${gatewayOrderId}`),
  refund: (paymentId: string, amountPaise: number, idempotencyKey: string) =>
    call<{ refundId: string; status: string }>("POST", "/refunds", { paymentId, amountPaise, idempotencyKey }),
};

/**
 * Check a callback really came from the gateway: recompute the HMAC of the exact body bytes with our shared secret
 * and compare in constant time (so an attacker cannot learn the right signature byte by byte from response times).
 */
export function isValidGatewaySignature(rawBody: Buffer, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", config.gatewaySecret).update(rawBody).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
