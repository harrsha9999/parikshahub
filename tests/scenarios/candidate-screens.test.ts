/**
 * The candidate's own pages and the experts' review page, through the public gateway exactly as the browser calls
 * them: apply, add a photo, pay the fee at the (simulated) hosted checkout, file and pay objections, see the
 * decisions; and an expert reading an unreadable sheet. Someone with the wrong date of birth sees nothing.
 */
import { random, randomUUID } from "../support/seed.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, serviceDbUrl, waitFor } from "../support/http.js";

const GATEWAY = process.env.GATEWAY_URL ?? "http://127.0.0.1:8080";
const REG = process.env.REGISTRATION_URL ?? "http://127.0.0.1:3001";
const E = process.env.EVALUATION_URL ?? "http://127.0.0.1:3003";
const SIM = process.env.SIMULATORS_URL ?? "http://127.0.0.1:4000";
const EXPERT = `Basic ${Buffer.from("expert:ph-expert-demo").toString("base64")}`;
// A real 1x1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const isBytes = Buffer.isBuffer(body);
  const res = await fetch(`${GATEWAY}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": isBytes ? "image/png" : "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: isBytes ? (body as Buffer) : JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const json = (res.headers.get("content-type") ?? "").includes("application/json");
  return { status: res.status, json, type: res.headers.get("content-type") ?? "", body: (json ? await res.json().catch(() => ({})) : {}) as any };
}

let registration: pg.Pool;
const cycleId = `screens-${randomUUID().slice(0, 8)}`;
beforeAll(async () => {
  registration = new pg.Pool({ connectionString: serviceDbUrl("registration"), max: 1 });
  await api("PUT", `${SIM}/gateway/_faults`, {});
  await api("POST", `${REG}/cycles`, { id: cycleId, name: "Screens test", feePaise: 50_000 });
  await api("PUT", `${REG}/cycles/${cycleId}/schedule`, {
    examName: "Screens test exam",
    shifts: [1, 2, 3].map((shift) => ({ shift, date: "2027-03-01", starts: "10:00", ends: "12:30" })),
    reportingMinutesBefore: 60,
    gateClosesMinutesBefore: 30,
    instructions: ["Bring this card."],
  });
});
afterAll(async () => {
  // Keep the public exam list as it was: this test exam is not a real one.
  await registration.query(`update cycles set schedule = null where id = $1`, [cycleId]);
  await registration.end();
});

/** Pay an order the way the page does: ask registration for the order, then pay it at the gateway's checkout. */
async function payAtCheckout(id: string, dob: string, purpose: string, referenceId = "") {
  const order = await waitFor(
    () => call("POST", `/public/applicants/${id}/payments?dob=${dob}`, { purpose, referenceId }),
    (r) => r.status === 200 && Boolean(r.body.order?.gatewayOrderId),
    "a gateway order",
  );
  const paid = await call("POST", `/checkout/orders/${order.body.order.gatewayOrderId}/pay`);
  expect(paid.status).toBe(200);
  return order.body.order;
}

describe("candidate screens through the public gateway", () => {
  it("apply, photo, fee, objections and decisions, with the date of birth checked every time", async () => {
    const applied = await call("POST", `/public/exams/${cycleId}/apply`, {
      fullName: "Meera Iyer", dateOfBirth: "2001-07-14", phone: "9876543210", districtPrefs: ["D01", "D04", "D07"],
    });
    expect(applied.status).toBe(201);
    const id = applied.body.applicantId as string;
    const me = `/public/applicants/${id}?dob=2001-07-14`;

    // A wrong date of birth, or none, sees nothing (and cannot tell the applicant exists).
    expect((await call("GET", `/public/applicants/${id}?dob=2001-07-15`)).status).toBe(404);
    expect((await call("GET", `/public/applicants/${id}`)).status).toBe(404);
    expect((await call("POST", `/public/applicants/${id}/photo?dob=1999-01-01`, PNG)).status).toBe(404);
    // Applying needs a valid form; an exam that was never announced takes no applications.
    expect((await call("POST", `/public/exams/${cycleId}/apply`, { fullName: "X" })).status).toBe(400);
    expect((await call("POST", `/public/exams/no-such-exam/apply`, applied.body)).status).toBe(404);

    let view = await call("GET", me);
    expect(view.body).toMatchObject({ applicantId: id, feeStatus: "pending", photoVersion: 0, feePaise: 50_000 });

    expect((await call("POST", `/public/applicants/${id}/photo?dob=2001-07-14`, PNG)).status).toBe(201);
    expect((await call("GET", me)).body.photoVersion).toBe(1);

    // The fee, paid at the gateway's checkout; pressing Pay again returns the same order.
    const order = await payAtCheckout(id, "2001-07-14", "exam_fee");
    view = await waitFor(() => call("GET", me), (r) => r.body.feeStatus === "paid", "the fee to be confirmed by the gateway");
    expect(view.body.orders).toHaveLength(1);
    expect(view.body.orders[0].orderId).toBe(order.orderId);
    expect((await call("POST", `/public/applicants/${id}/payments?dob=2001-07-14`, { purpose: "exam_fee" })).status).toBe(409);
    // Documents to keep: the application, and (now that the fee is paid) the receipt. Both only for the right date of birth.
    const pdfOf = async (path: string, dob = "2001-07-14") => {
      const res = await fetch(`${GATEWAY}/public/applicants/${id}/${path}?dob=${dob}`);
      return { status: res.status, type: res.headers.get("content-type") ?? "", head: Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString() };
    };
    expect(await pdfOf("application.pdf")).toMatchObject({ status: 200, type: "application/pdf", head: "%PDF-" });
    expect(await pdfOf("receipt.pdf")).toMatchObject({ status: 200, type: "application/pdf", head: "%PDF-" });
    expect((await pdfOf("application.pdf", "2001-07-15")).status).toBe(404);
    expect((await pdfOf("receipt.pdf", "2001-07-15")).status).toBe(404);
    // The checkout exposes nothing but seeing and paying an order.
    // (Anything else falls through to the website itself: an HTML page, never the gateway's data.)
    for (const r of [await call("GET", `/checkout/_ledger`), await call("GET", `/checkout/_faults`), await call("PUT", `/checkout/orders/${order.gatewayOrderId}`, {})]) {
      expect(r.json && r.status < 400).toBe(false);
    }
    expect((await call("GET", `/checkout/orders/${order.gatewayOrderId}`)).body.status).toBe("captured");

    // Objections: none before a provisional key; then two questions, Rs 200, paid; experts decide.
    expect((await call("POST", `/public/applicants/${id}/objections?dob=2001-07-14`, { items: [{ shift: 1, questionNo: 3, claimedAnswer: "B" }] })).status).toBe(409);
    const shifts: Record<string, { key: string }> = {};
    for (const s of [1, 2, 3]) shifts[String(s)] = { key: (await api("GET", `${SIM}/hub/answer-key?cycleId=${cycleId}&shift=${s}`)).body.key };
    expect((await api("POST", `${E}/cycles/${cycleId}/key-sets`, { kind: "provisional", reason: "provisional key", shifts })).status).toBe(201);

    const filed = await call("POST", `/public/applicants/${id}/objections?dob=2001-07-14`, {
      items: [{ shift: 1, questionNo: 3, claimedAnswer: "B" }, { shift: 1, questionNo: 9, claimedAnswer: "DROP" }],
    });
    expect(filed.status).toBe(201);
    expect(filed.body.amountPaise).toBe(20_000);
    const batchId = filed.body.batchId as string;
    expect((await call("GET", `/public/applicants/${id}/objections/${batchId}?dob=2000-01-01`)).status).toBe(404);

    await payAtCheckout(id, "2001-07-14", "objection", batchId);
    const paid = await waitFor(
      () => call("GET", `/public/applicants/${id}/objections/${batchId}?dob=2001-07-14`),
      (r) => r.body.status === "paid",
      "the objection batch to be paid",
    );
    expect(paid.body.items.map((i: any) => i.status)).toEqual(["pending", "pending"]);

    const items = (await api("GET", `${E}/objection-batches/${batchId}`)).body.items as Array<{ id: string; question_no: number }>;
    for (const i of items) await api("POST", `${E}/objection-items/${i.id}/decision`, { decision: i.question_no === 3 ? "upheld" : "rejected", decidedBy: "expert-1" });
    const decided = await call("GET", `/public/applicants/${id}/objections/${batchId}?dob=2001-07-14`);
    expect(decided.body.items.map((i: any) => [i.questionNo, i.status])).toEqual([[3, "upheld"], [9, "rejected"]]);

    // Paying the fee and an objection is two payments, not a double charge: invariant 1 holds for this exam.
    const fee = await waitFor(
      () => api("GET", `${REG}/internal/invariants?cycle=${cycleId}`).then((r) => r.body as Array<{ ok: boolean; name: string; detail: string }>),
      (checks) => checks.every((c) => c.ok),
      "registration's invariants to hold",
      30_000,
    );
    expect(fee.map((c) => c.ok)).toEqual(fee.map(() => true));
  }, 180_000);

  it("a fee waiver is only a claim until staff decide it: approved settles at Rs 0, rejected must pay", async () => {
    const apply = (name: string) => call("POST", `/public/exams/${cycleId}/apply`, {
      fullName: name, dateOfBirth: "1999-02-02", phone: "9811122233", districtPrefs: ["D01", "D02", "D03"], feeWaiver: true,
    });
    const yes = (await apply("Waiver Approved")).body.applicantId as string;
    const no = (await apply("Waiver Rejected")).body.applicantId as string;
    const view = (id: string) => call("GET", `/public/applicants/${id}?dob=1999-02-02`).then((r) => r.body);
    expect(await view(yes)).toMatchObject({ feeStatus: "pending", waiverStatus: "claimed" });
    const open = (await api("GET", `${REG}/cycles/${cycleId}/waiver-claims`)).body;
    expect(open.claims.map((c: any) => c.applicantId)).toEqual(expect.arrayContaining([yes, no]));
    const decide = (decision: string, id: string) =>
      api("POST", `${REG}/cycles/${cycleId}/waiver-claims/decide`, { decision, decidedBy: "finance", note: "certificate checked", applicantIds: [id] });
    expect((await decide("approved", yes)).body.decided).toBe(1);
    expect((await decide("rejected", no)).body.decided).toBe(1);
    expect((await decide("approved", yes)).body.decided).toBe(0); // deciding again changes nothing
    expect(await view(yes)).toMatchObject({ feeStatus: "waived", waiverStatus: "approved" });
    expect(await view(no)).toMatchObject({ feeStatus: "pending", waiverStatus: "rejected" });
    // Staff APIs need a login; candidates cannot approve their own claim.
    expect((await call("POST", `/api/registration/cycles/${cycleId}/waiver-claims/decide`, { decision: "approved", decidedBy: "me", all: true })).status).toBe(401);
  });

  it("an expert reads an unreadable sheet from its scan and submits the reading", async () => {
    const candidateId = randomUUID();
    await api("POST", `${SIM}/hub/batches`, { cycleId, hubId: "HUB-07", batchId: `${cycleId}-R`, candidates: [{ candidateId, shift: 2 }], illegible: 1 });
    await api("POST", `${SIM}/hub/batches/${cycleId}-R/upload`, {});

    // Candidates and anonymous visitors cannot take sheets.
    expect((await call("POST", `/api/evaluation/cycles/${cycleId}/review/claim`, { reviewer: "x" })).status).toBe(401);

    const claim = await waitFor(
      () => call("POST", `/api/evaluation/cycles/${cycleId}/review/claim`, { reviewer: "expert" }, { authorization: EXPERT }),
      (r) => r.status === 200,
      "a sheet in review",
    );
    const scan = await call("GET", `/api/evaluation/review/${claim.body.id}/scan`, undefined, { authorization: EXPERT });
    expect(scan.status).toBe(200);
    expect(scan.body.header).toMatchObject({ candidateId, shift: 2, legible: false });
    expect(scan.body.marks).toMatch(/^[ABCD*-]{150}$/);

    const done = await call("POST", `/api/evaluation/review/${claim.body.id}`, { reviewer: "expert", responses: scan.body.marks }, { authorization: EXPERT });
    expect(done.status).toBe(200);
    // Out of review: its scan is no longer offered, and the queue is empty.
    expect((await call("GET", `/api/evaluation/review/${claim.body.id}/scan`, undefined, { authorization: EXPERT })).status).toBe(404);
    expect((await call("POST", `/api/evaluation/cycles/${cycleId}/review/claim`, { reviewer: "expert" }, { authorization: EXPERT })).status).toBe(204);

    // Once the board closes applications (before allocating seats), nobody can apply late.
    expect((await api("POST", `${REG}/cycles/${cycleId}/close-applications`)).status).toBe(200);
    const late = await call("POST", `/public/exams/${cycleId}/apply`, {
      fullName: "Too Late", dateOfBirth: "2000-01-01", phone: "9811100000", districtPrefs: ["D01", "D02", "D03"],
    });
    expect(late.status).toBe(409);
    expect(late.body.error).toContain("applications for this exam closed");
  }, 120_000);
});
