import { random, randomUUID } from "../support/seed.js";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * Scenario 1: "An applicant pays. The gateway times out, then sends the success callback twice, one of them an hour
 * late." Plus the failure cases around it. Runs against the running system over HTTP, as a reviewer would:
 *   docker compose run --rm tests        (inside Docker)
 *   npx vitest run tests/scenarios       (from the host, with the stack up)
 */
const REG = process.env.REGISTRATION_URL ?? "http://127.0.0.1:3001";
const SIM = process.env.SIMULATORS_URL ?? "http://127.0.0.1:4000";
const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? "postgres://admin:local-admin-pw@127.0.0.1:55432/postgres";

const HOUR_MS = 60 * 60 * 1000;
const cycleId = `s01-${randomUUID().slice(0, 8)}`;
let registrationDb: pg.Pool;

async function api<T = any>(method: string, url: string, body?: unknown, timeoutMs = 10_000): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function waitFor<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ok(last)) return last;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for: ${what} (last value: ${JSON.stringify(last)})`);
}

async function newApplicant(): Promise<string> {
  const { status, body } = await api("POST", `${REG}/cycles/${cycleId}/applicants`, {
    fullName: "Test Applicant",
    dateOfBirth: "2000-01-15",
    phone: "9000000001",
    districtPrefs: ["D01", "D02", "D03"],
  });
  expect(status).toBe(201);
  return body.applicantId;
}

const setFaults = (faults: object) => api("PUT", `${SIM}/gateway/_faults`, faults);
const applicant = (id: string) => api(`GET`, `${REG}/applicants/${id}`).then((r) => r.body);
const gatewayLedger = (orderId: string) =>
  api<Array<{ kind: string }>>("GET", `${SIM}/gateway/_ledger?receipt=${orderId}`).then((r) => r.body);

async function feeSettledEvents(applicantId: string): Promise<number> {
  const { rows } = await registrationDb.query(
    `select count(*)::int as n from outbox where routing_key = 'applicant.fee_settled' and envelope->>'aggregateId' = $1`,
    [applicantId],
  );
  return rows[0].n;
}

async function invariantOk(): Promise<boolean> {
  const { body } = await api<Array<{ ok: boolean }>>("GET", `${REG}/internal/invariants?cycle=${cycleId}`);
  return body.every((r) => r.ok);
}

beforeAll(async () => {
  registrationDb = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, "/registration") });
  const { status } = await api("POST", `${REG}/cycles`, { id: cycleId, name: "Scenario 1 test cycle" });
  expect([200, 201]).toContain(status);
});

afterEach(async () => {
  await setFaults({});
});

afterAll(async () => {
  await setFaults({});
  await registrationDb?.end();
});

describe("scenario 1: gateway times out, then sends the success callback twice, one an hour late", () => {
  it("charges once, records one payment, announces it once", async () => {
    const applicantId = await newApplicant();
    const { body: first } = await api("POST", `${REG}/applicants/${applicantId}/payments`);
    expect(first.result).toBe("order");
    const orderId: string = first.order.orderId;
    const gatewayOrderId: string = first.order.gatewayOrderId;

    // The payment goes through at the gateway, but the applicant's page times out waiting for the answer.
    // One callback now, one held back to be delivered "an hour later".
    await setFaults({ payResponseDelayMs: 5_000, callbackPlan: ["now", "held"] });
    await expect(api("POST", `${SIM}/gateway/orders/${gatewayOrderId}/pay`, undefined, 1_500)).rejects.toThrow();

    // Not knowing whether it worked, the applicant presses Pay again. No new order, no new charge.
    const { body: again } = await api("POST", `${REG}/applicants/${applicantId}/payments`);
    if (again.result === "order") expect(again.order.orderId).toBe(orderId);
    else expect(again.feeStatus).toBe("paid");

    await waitFor(() => applicant(applicantId), (a) => a.fee_status === "paid", "first callback applied");

    // An hour passes, then the held duplicate callback arrives.
    await api("POST", `${REG}/cycles/${cycleId}/clock`, { advanceMs: HOUR_MS });
    const { body: released } = await api("POST", `${SIM}/gateway/_callbacks/release`);
    expect(released.released).toBe(1);
    await new Promise((r) => setTimeout(r, 500));

    const after = await applicant(applicantId);
    expect(after.fee_status).toBe("paid");
    expect(after.orders).toHaveLength(1);
    expect(after.orders[0].status).toBe("paid");

    const ledger = await gatewayLedger(orderId);
    expect(ledger.filter((l) => l.kind === "capture")).toHaveLength(1);
    expect(ledger.filter((l) => l.kind === "refund")).toHaveLength(0);

    const charges = await registrationDb.query(
      `select count(*)::int as n from ledger_entries where applicant_id = $1 and kind = 'fee_charge'`,
      [applicantId],
    );
    expect(charges.rows[0].n).toBe(1);
    expect(await feeSettledEvents(applicantId)).toBe(1);
    expect(await invariantOk()).toBe(true);
  });
});

describe("around scenario 1", () => {
  it("a lost callback is found by the reconciler's status query, and the fee is recorded once", async () => {
    const applicantId = await newApplicant();
    const { body } = await api("POST", `${REG}/applicants/${applicantId}/payments`);
    await setFaults({ dropCallbacks: true });
    await api("POST", `${SIM}/gateway/orders/${body.order.gatewayOrderId}/pay`);

    await waitFor(() => applicant(applicantId), (a) => a.fee_status === "paid", "reconciler found the payment", 45_000);
    expect(await feeSettledEvents(applicantId)).toBe(1);
    expect(await gatewayLedger(body.order.orderId)).toHaveLength(1);
    expect(await invariantOk()).toBe(true);
  });

  it("when the callback says paid but the status query says pending, the verified payment stands", async () => {
    const applicantId = await newApplicant();
    const { body } = await api("POST", `${REG}/applicants/${applicantId}/payments`);
    await setFaults({ statusLies: true });
    await api("POST", `${SIM}/gateway/orders/${body.order.gatewayOrderId}/pay`);
    await waitFor(() => applicant(applicantId), (a) => a.fee_status === "paid", "callback applied");

    // Give the reconciler time to ask the lying status query; nothing may move backwards.
    await new Promise((r) => setTimeout(r, 13_000));
    const after = await applicant(applicantId);
    expect(after.fee_status).toBe("paid");
    expect(after.orders[0].status).toBe("paid");
    expect(await feeSettledEvents(applicantId)).toBe(1);
  });

  it("rejects a callback with a forged signature and changes nothing", async () => {
    const applicantId = await newApplicant();
    const { body } = await api("POST", `${REG}/applicants/${applicantId}/payments`);
    const res = await fetch(`${REG}/payments/gateway-callback`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-gateway-signature": "forged" },
      body: JSON.stringify({ event: "payment.captured", orderId: body.order.gatewayOrderId, paymentId: "p", status: "captured" }),
    });
    expect(res.status).toBe(401);
    expect((await applicant(applicantId)).fee_status).toBe("pending");
  });

  it("twenty Pay presses at the same moment all get the same single order", async () => {
    const applicantId = await newApplicant();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => api("POST", `${REG}/applicants/${applicantId}/payments`)),
    );
    const orderIds = new Set(results.map((r) => r.body.order?.orderId));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(orderIds.size).toBe(1);
    expect((await applicant(applicantId)).orders).toHaveLength(1);
  });
});
