import { random, randomUUID } from "../support/seed.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerName, killContainer, startContainer } from "../support/docker.js";
import { api, serviceDbUrl, URLS, waitFor, approveWaivers } from "../support/http.js";

/**
 * Scenario 13: SMS through a vendor limited to 100/s that silently drops about 2%; those not reached are found and
 *              reached another way; nobody gets a duplicate. (9 lakh at 100/s takes 2.5 hours: vendor-bound, see
 *              operations.md; this runs 3,000 with a 20 s window so the SMS/WhatsApp split happens.)
 * Scenario 14 (second half): every affected department is notified, including one whose endpoint is down.
 */
const R = URLS.registration;
const E = process.env.EVALUATION_URL ?? "http://127.0.0.1:3003";
const RES = process.env.RESULTS_URL ?? "http://127.0.0.1:3004";
const N = process.env.NOTIFICATION_URL ?? "http://127.0.0.1:3006";
const SIM = URLS.simulators;
let notif: pg.Pool;

async function inParallel<T, R>(items: T[], width: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += width) out.push(...(await Promise.all(items.slice(i, i + width).map(fn))));
  return out;
}

async function registerManyRaw(cycleId: string, count: number, phoneBase: number) {
  await api("POST", `${R}/cycles`, { id: cycleId, name: cycleId });
  return await inParallel(Array.from({ length: count }, (_, i) => i), 50, async (i) => {
    const r = await api("POST", `${R}/cycles/${cycleId}/applicants`, {
      fullName: `Notify Candidate ${i}`, dateOfBirth: "1999-05-05", phone: `${phoneBase + i}`,
      districtPrefs: ["D01", "D02", "D03"], feeWaiver: true,
    });
    return { id: r.body.applicantId as string, shift: (i % 3) + 1 };
  });
}

async function registerMany(cycleId: string, count: number, phoneBase: number) {
  const people = await registerManyRaw(cycleId, count, phoneBase);
  await approveWaivers(cycleId);
  return people;
}

beforeAll(() => {
  notif = new pg.Pool({ connectionString: serviceDbUrl("notification"), max: 3 });
});
afterAll(async () => {
  for (const i of [1, 2]) await startContainer(containerName("sms-sender", i)).catch(() => undefined);
  await api("PUT", `${SIM}/department/_faults`, { down: [] });
  await notif?.end();
});

describe("scenario 13: SMS limited to 100/s, 2% silently dropped, the rest reached by WhatsApp, no duplicates", () => {
  const cycleId = `s13-${randomUUID().slice(0, 8)}`;
  const COUNT = Number(process.env.S13_CANDIDATES ?? 3000);

  it("reaches every candidate once per channel, never exceeding the vendor limit", async () => {
    const people = await registerMany(cycleId, COUNT, 7000000000 + Math.floor(random() * 900_000_000));
    await waitFor(
      () => notif.query(`select count(*)::int as n from contacts where cycle_id = $1`, [cycleId]).then((r) => r.rows[0].n),
      (n) => n === COUNT, "contacts known", 120_000,
    );
    await api("PUT", `${SIM}/sms/_faults`, { ratePerSecond: 100, dropRate: 0.02, receiptDelayMs: 200 });
    await api("POST", `${SIM}/sms/_reset-stats`);

    const key = `s13:${cycleId}`;
    const camp = await api("POST", `${N}/cycles/${cycleId}/campaigns`, { key, text: "ParikshaHub: your result is out.", windowSeconds: 20 });
    const smsPlanned = 95 * 20; // 95/s (5% headroom under the vendor's 100/s) for a 20 s window
    expect(camp.body).toMatchObject({ queued: COUNT, bySms: smsPlanned, byWhatsapp: COUNT - smsPlanned, noContact: 0 });

    // Kill one SMS sender mid-run, restart it a little later.
    await new Promise((r) => setTimeout(r, 4000));
    await killContainer(containerName("sms-sender", 1));
    await new Promise((r) => setTimeout(r, 4000));
    await startContainer(containerName("sms-sender", 1));

    const done = await waitFor(
      () => api("GET", `${N}/cycles/${cycleId}/notifications/summary?key=${key}`).then((r) => r.body),
      (s) => s.delivered === COUNT, "everyone reached", 240_000,
    );
    // Count exactly this campaign's messages at each vendor (by our references), not the vendors' global counters:
    // other cycles' late fallbacks can reach the vendor during this window.
    const ids = (await notif.query(`select id from notifications where cycle_id = $1 and key = $2`, [cycleId, key])).rows.map((r) => r.id as string);
    expect(ids).toHaveLength(COUNT);
    const sms = (await api("POST", `${SIM}/sms/_stats`, { refs: ids.map((id) => `${id}:sms`) })).body;
    const wa = (await api("POST", `${SIM}/whatsapp/_stats`, { refs: ids.map((id) => `${id}:whatsapp`) })).body;
    const smsSent = sms.accepted;
    const dropped = sms.droppedSilently;
    const waSent = wa.accepted;
    console.log(`scenario 13: ${smsSent} SMS (${dropped} silently dropped), ${waSent} WhatsApp; max ${sms.maxPerSecondSeen}/s; summary ${JSON.stringify(done)}`);

    expect(sms.maxPerSecondSeen).toBeLessThanOrEqual(100);
    expect(sms.rejectedOverLimit).toBe(0);
    expect(sms.duplicateRefs).toBe(0);
    expect(wa.duplicateRefs).toBe(0);
    expect(smsSent).toBeLessThanOrEqual(smsPlanned); // never more than one SMS per SMS-planned candidate
    expect(dropped).toBeGreaterThan(0);
    expect(done.sms_fell_back_to_whatsapp).toBeGreaterThanOrEqual(dropped);
    expect(waSent).toBe(COUNT - smsPlanned + done.sms_fell_back_to_whatsapp);
    expect(done.unreached).toBe(0);

    // One delivery row per channel per notification (database), and per candidate at most one of each.
    const per = await notif.query(
      `select max(c)::int as most from (select n.candidate_id, d.channel, count(*) as c from notifications n
         join deliveries d on d.notification_id = n.id where n.cycle_id = $1 group by n.candidate_id, d.channel) x`,
      [cycleId],
    );
    expect(per.rows[0].most).toBe(1);
    const { body: inv } = await api<any[]>("GET", `${N}/internal/invariants?cycle=${cycleId}`);
    for (const r of inv) expect(r.ok, `${r.name}: ${r.detail}`).toBe(true);
    expect(people).toHaveLength(COUNT);
  }, 600_000);
});

describe("scenario 14 (second half): departments notified, including one whose endpoint is down", () => {
  const cycleId = `s14-${randomUUID().slice(0, 8)}`;

  it("delivers signed messages in order once the endpoint is back, and the feed has everything", async () => {
    const people = await registerMany(cycleId, 60, 6000000000 + Math.floor(random() * 900_000_000));
    const shifts: Record<string, { key: string }> = {};
    for (const s of [1, 2, 3]) shifts[String(s)] = { key: (await api("GET", `${SIM}/hub/answer-key?cycleId=${cycleId}&shift=${s}`)).body.key };
    await api("POST", `${E}/cycles/${cycleId}/synthetic-sheets/for`, { candidates: people.map((p) => ({ candidateId: p.id, shift: p.shift })), seed: 14 });
    await api("POST", `${E}/cycles/${cycleId}/key-sets`, { kind: "revised", reason: "final key", shifts });
    const revisions = () => api<any>("GET", `${E}/cycles/${cycleId}/revisions`).then((r) => r.body);
    await waitFor(revisions, (r) => r.revisions[0]?.status === "normalised", "normalised", 120_000);
    const hook = (code: string) => `http://simulators:4000/department/${code}/webhook`;
    await api("PUT", `${RES}/cycles/${cycleId}/departments`, {
      departments: [
        { code: "REV", name: "Revenue", posts: 10, webhookUrl: hook("REV") },
        { code: "PWD", name: "Public Works", posts: 10, webhookUrl: hook("PWD") },
        { code: "EDU", name: "Education", posts: 10, webhookUrl: hook("EDU") },
      ],
    });

    // PWD's endpoint is down from the start.
    await api("PUT", `${SIM}/department/_faults`, { down: ["PWD"] });
    await api("POST", `${RES}/cycles/${cycleId}/publications`, { publishAt: new Date(Date.now() + 4000).toISOString(), reason: "first publication" });
    await waitFor(() => api("GET", `${SIM}/department/_received?code=REV&cycleId=${cycleId}`).then((r) => r.body.received), (m: any[]) => m.length === 1, "REV got revision 1", 120_000);

    // A correction: 5 shift-1 candidates were absent.
    const absent = people.filter((p) => p.shift === 1).slice(0, 5);
    await api("POST", `${E}/cycles/${cycleId}/attendance`, {
      centreId: "C-14", records: absent.map((p) => ({ candidateId: p.id, shift: 1, status: "absent", recordedAt: "2027-02-20T05:00:00Z" })),
    });
    await api("POST", `${E}/cycles/${cycleId}/centres/C-14/shifts/1/close`, { expectedRecords: 5 });
    await waitFor(revisions, (r) => r.normalisations.length === 2 && r.revisions[0].status === "normalised", "re-normalised", 120_000);
    // The merit list for the new normalisation may still be building in the background: retry while refused.
    const sched = await waitFor(
      () => api("POST", `${RES}/cycles/${cycleId}/publications`, {
        publishAt: new Date(Date.now() + 4000).toISOString(), reason: "Shift 1 normalisation corrected: 5 absent candidates removed",
      }),
      (r) => r.status === 201 || (console.log("publication refused for now:", r.status, JSON.stringify(r.body)), false),
      "revision 2 scheduled",
      60_000,
    );
    expect(sched.body.revision).toBe(2);

    // PWD has been failing all along; it is retried with back-off, and has received nothing.
    await waitFor(() => notif.query(`select max(attempts)::int as a from department_messages where cycle_id = $1 and department_code = 'PWD'`, [cycleId]).then((r) => r.rows[0].a ?? 0), (a) => a >= 2, "PWD retried", 60_000);
    expect((await api("GET", `${SIM}/department/_received?code=PWD&cycleId=${cycleId}`)).body.received).toHaveLength(0);

    // The endpoint comes back: everything arrives, in order, with valid signatures.
    await api("PUT", `${SIM}/department/_faults`, { down: [] });
    const pwd = await waitFor(() => api("GET", `${SIM}/department/_received?code=PWD&cycleId=${cycleId}`).then((r) => r.body), (b) => b.received.length === 2, "PWD caught up", 120_000);
    expect(pwd.received.map((m: any) => m.seq)).toEqual([1, 2]);
    expect(pwd.received.map((m: any) => m.revision)).toEqual([1, 2]);
    expect(pwd.rejectedBadSignature).toBe(0);

    // The feed has every message for a department, whatever happened to the webhook.
    const feed = (await api("GET", `${N}/departments/PWD/feed?cycleId=${cycleId}&after=0`)).body;
    expect(feed.messages.map((m: any) => m.seq)).toEqual([1, 2]);
    expect(feed.messages[1].payload.reason).toMatch(/corrected/);

    // Candidates: everyone told about revision 1; for revision 2, only those whose result changed.
    const counts = await notif.query(`select key, count(*)::int as n from notifications where cycle_id = $1 group by key order by key`, [cycleId]);
    expect(counts.rows.find((r) => r.key.endsWith(":r1"))?.n).toBe(60);
    expect(counts.rows.find((r) => r.key.endsWith(":r2"))?.n).toBe(sched.body.changed);
  }, 600_000);
});
