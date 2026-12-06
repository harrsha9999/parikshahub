/**
 * "Time is something your system can be told, so the publication minute and deadlines can be tested without waiting."
 *
 * One exam's clock is moved forward through registration (POST /cycles/:id/clock). Every service that keeps a
 * deadline for that exam follows it, so these deadlines pass at once instead of after minutes or days:
 *   - evaluation: a reviewer's 10-minute claim on an answer sheet expires; another reviewer gets the sheet
 *   - notification: an SMS with no receipt after 60 s is sent on WhatsApp instead
 *   - notification: a department webhook that keeps failing is given up after 48 hours
 *   - allocation: follows the same offset (timestamps on cards, runs and centre cancellations)
 * Other exams are untouched: each cycle has its own clock.
 */
import { random, randomUUID } from "../support/seed.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, serviceDbUrl, waitFor } from "../support/http.js";

const REG = process.env.REGISTRATION_URL ?? "http://127.0.0.1:3001";
const E = process.env.EVALUATION_URL ?? "http://127.0.0.1:3003";
const SIM = process.env.SIMULATORS_URL ?? "http://127.0.0.1:4000";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let evaluation: pg.Pool;
let notification: pg.Pool;
let allocation: pg.Pool;
beforeAll(() => {
  evaluation = new pg.Pool({ connectionString: serviceDbUrl("evaluation"), max: 2 });
  notification = new pg.Pool({ connectionString: serviceDbUrl("notification"), max: 2 });
  allocation = new pg.Pool({ connectionString: serviceDbUrl("allocation"), max: 1 });
});
afterAll(async () => {
  await evaluation.end();
  await notification.end();
  await allocation.end();
});

const offsetIn = (db: pg.Pool, cycleId: string) =>
  db.query<{ offset_ms: string }>(`select offset_ms from cycle_clocks where cycle_id = $1`, [cycleId]).then((r) => Number(r.rows[0]?.offset_ms ?? 0));

/** Move the exam's clock and wait until the given services have heard about it. */
async function advance(cycleId: string, ms: number, services: pg.Pool[]) {
  const { body } = await api("POST", `${REG}/cycles/${cycleId}/clock`, { advanceMs: ms });
  for (const db of services) await waitFor(() => offsetIn(db, cycleId), (o) => o === body.clockOffsetMs, "the new clock offset");
  return body.clockOffsetMs as number;
}

describe("each exam's clock drives its deadlines in every service", () => {
  it("expires review claims, falls back from SMS and gives up on webhooks without waiting", async () => {
    const cycleId = `clock-${randomUUID().slice(0, 8)}`;
    expect((await api("POST", `${REG}/cycles`, { id: cycleId, name: "Clock test", feePaise: 50_000 })).status).toBe(201);

    // ---- evaluation: an unreadable sheet goes to human review; asha claims it for 10 minutes
    await api("POST", `${SIM}/hub/batches`, { cycleId, hubId: "HUB-09", batchId: `${cycleId}-B`, candidates: [{ candidateId: randomUUID(), shift: 1 }], illegible: 1 });
    await api("POST", `${SIM}/hub/batches/${cycleId}-B/upload`, {});
    const claim = await waitFor(
      () => api("POST", `${E}/cycles/${cycleId}/review/claim`, { reviewer: "asha" }),
      (r) => r.status === 200,
      "a sheet to review",
    );
    const sheetId = claim.body.id as string;
    // While asha holds it, nobody else is given the sheet.
    expect((await api("POST", `${E}/cycles/${cycleId}/review/claim`, { reviewer: "bala" })).status).not.toBe(200);

    // ---- notification: an SMS was sent just now and no receipt has come back
    const candidate = randomUUID();
    const notificationId = randomUUID();
    await notification.query(`insert into contacts (candidate_id, cycle_id, phone) values ($1, $2, '9000000002')`, [candidate, cycleId]);
    await notification.query(
      `insert into notifications (id, cycle_id, candidate_id, key, text, primary_channel, status, created_at)
       values ($1, $2, $3, $4, 'your result is out', 'sms', 'queued', now())`,
      [notificationId, cycleId, candidate, `clock:${cycleId}`],
    );
    await notification.query(
      `insert into deliveries (notification_id, channel, status, attempted_at) values ($1, 'sms', 'accepted', now())`,
      [notificationId],
    );

    // ---- notification: a department whose webhook is down (nothing listens on port 9)
    await notification.query(
      `insert into department_messages (cycle_id, department_code, seq, revision, type, payload, webhook_url, status, next_attempt_at, created_at)
       values ($1, 'PWD', 1, 1, 'clock.test', '{}', 'http://127.0.0.1:9/hook', 'pending', now(), now())`,
      [cycleId],
    );

    const channels = () =>
      notification.query<{ channel: string }>(`select channel from deliveries where notification_id = $1 order by channel`, [notificationId]).then((r) => r.rows.map((x) => x.channel));
    const department = () =>
      notification.query<{ status: string; attempts: number }>(`select status, attempts from department_messages where cycle_id = $1`, [cycleId]).then((r) => r.rows[0]!);

    // Real time alone changes nothing: the sweeper (every 5 s) and dispatcher (every 2 s) see deadlines not yet due.
    await waitFor(department, (d) => d.attempts >= 1, "the first failed webhook attempt");
    await new Promise((r) => setTimeout(r, 6_000));
    expect(await channels()).toEqual(["sms"]);
    expect((await department()).status).toBe("pending");

    // ---- 11 minutes later on this exam's clock
    await advance(cycleId, 11 * MINUTE, [evaluation, notification, allocation]);

    // asha's claim has expired: her late answer is refused, and bala now gets the sheet.
    const late = await api("POST", `${E}/review/${sheetId}`, { reviewer: "asha", responses: "A".repeat(150) });
    expect(late.status).toBe(409);
    const bala = await api("POST", `${E}/cycles/${cycleId}/review/claim`, { reviewer: "bala" });
    expect(bala.status).toBe(200);
    expect(bala.body.id).toBe(sheetId);
    expect((await api("POST", `${E}/review/${sheetId}`, { reviewer: "bala", responses: "A".repeat(150) })).body.result).toBeTruthy();

    // The SMS got no receipt within 60 s of exam time: the news goes out on WhatsApp, once.
    expect(await waitFor(channels, (c) => c.length === 2, "the WhatsApp fallback", 30_000)).toEqual(["sms", "whatsapp"]);

    // ---- two days later: the department webhook has failed for more than 48 hours and is given up (feed only)
    const offset = await advance(cycleId, 2 * 24 * HOUR, [notification, allocation]);
    expect((await waitFor(department, (d) => d.status !== "pending", "the webhook to be given up", 30_000)).status).toBe("expired");

    // Allocation keeps the same time for this exam; an exam nobody moved stays on real time.
    expect(await offsetIn(allocation, cycleId)).toBe(offset);
    expect(await offsetIn(allocation, `untouched-${randomUUID().slice(0, 8)}`)).toBe(0);
  }, 180_000);

  it("closes objections at the provisional key's deadline on the exam's clock", async () => {
    const cycleId = `objwin-${randomUUID().slice(0, 8)}`;
    await api("POST", `${REG}/cycles`, { id: cycleId, name: "Objection window", feePaise: 50_000 });
    const shifts: Record<string, { key: string }> = {};
    for (const s of [1, 2, 3]) shifts[String(s)] = { key: (await api("GET", `${SIM}/hub/answer-key?cycleId=${cycleId}&shift=${s}`)).body.key };
    expect((await api("POST", `${E}/cycles/${cycleId}/key-sets`, { kind: "provisional", reason: "provisional key", shifts })).status).toBe(201);
    const listed = (await api("GET", `${E}/public/answer-keys/${cycleId}`)).body[0];
    expect(new Date(listed.objectionsCloseAt).getTime() - new Date(listed.publishedAt).getTime()).toBe(7 * 24 * HOUR);
    const object = () => api("POST", `${E}/cycles/${cycleId}/objections`, { candidateId: randomUUID(), items: [{ shift: 1, questionNo: 5, claimedAnswer: "C" }] });
    expect((await object()).status).toBe(201);
    await advance(cycleId, 7 * 24 * HOUR + MINUTE, [evaluation]);
    const late = await object();
    expect(late.status).toBe(409);
    expect(late.body.error).toContain("objections closed");
  }, 120_000);
});
