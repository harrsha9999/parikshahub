import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Clock } from "@ph/clock";
import { cycleClock, cycleNowSql, log } from "@ph/messaging";
import { config } from "./config.js";

/**
 * Department messages: signed webhooks plus a catch-up feed.
 *
 * Signing: Ed25519 over "<timestamp>.<body>". Departments verify with our public key (GET /departments/public-key),
 * so no shared secret can leak from their side; the timestamp lets them refuse old replays; the per-department seq
 * lets them see a gap and fetch what they missed from the feed.
 */
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const privateKey = createPrivateKey({
  key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(config.webhookSigningSeed, "hex")]),
  format: "der",
  type: "pkcs8",
});
export const webhookPublicKeyPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();

export function signBody(timestamp: string, body: string): string {
  return sign(null, Buffer.from(`${timestamp}.${body}`), privateKey).toString("base64url");
}

/** Queue one message per department, each with the next gap-free sequence number for that department. */
export async function queueDepartmentMessage(
  tx: PoolClient,
  cycleId: string,
  departmentCode: string,
  webhookUrl: string | null,
  revision: number,
  type: string,
  payload: object,
  clock: Clock,
) {
  await tx.query(`select pg_advisory_xact_lock(hashtext('dept:' || $1 || ':' || $2))`, [cycleId, departmentCode]);
  clock = await cycleClock(tx, cycleId, clock); // retries and the 48-hour give-up run on the exam's clock
  const { rows } = await tx.query<{ seq: number }>(
    `select coalesce(max(seq), 0) + 1 as seq from department_messages where cycle_id = $1 and department_code = $2`,
    [cycleId, departmentCode],
  );
  const seq = rows[0]!.seq;
  const ins = await tx.query(
    `insert into department_messages (cycle_id, department_code, seq, revision, type, payload, webhook_url, status, next_attempt_at, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $8)
     on conflict (cycle_id, department_code, revision, type) do nothing`,
    [cycleId, departmentCode, seq, revision, type, JSON.stringify({ ...payload, seq, cycleId, department: departmentCode, revision, type }), webhookUrl, clock.now()],
  );
  return ins.rowCount ? seq : null;
}

/**
 * One pass of the webhook dispatcher. Per department, messages go strictly in seq order: a later message waits
 * while an earlier one is still being retried. Failures back off (first retry delay, doubling, up to an hour
 * between attempts) for up to 48 hours; after that the message is marked expired and someone is told. The feed
 * always has every message, whatever happened to the webhook.
 */
/** "Now" on the clock of the exam a department message belongs to (rows aliased m, or the updated row itself). */
const NOW = cycleNowSql("department_messages.cycle_id");
const NOW_M = cycleNowSql("m.cycle_id");

export async function dispatchOnce(pool: Pool) {
  const { rows } = await pool.query<{
    cycle_id: string;
    department_code: string;
    seq: number;
    payload: object;
    webhook_url: string | null;
    attempts: number;
    age_ms: number;
  }>(
    `select m.cycle_id, m.department_code, m.seq, m.payload, m.webhook_url, m.attempts,
            (extract(epoch from (${NOW_M} - m.created_at)) * 1000)::float8 as age_ms
       from department_messages m
      where m.status = 'pending' and m.next_attempt_at <= ${NOW_M}
        and not exists (select 1 from department_messages e where e.cycle_id = m.cycle_id and e.department_code = m.department_code
                          and e.seq < m.seq and e.status = 'pending')
      order by m.created_at limit 100`,
  );
  let delivered = 0;
  for (const m of rows) {
    if (!m.webhook_url) {
      await pool.query(`update department_messages set status = 'delivered', delivered_at = ${NOW}, last_error = 'no webhook: feed only' where cycle_id = $1 and department_code = $2 and seq = $3`, [m.cycle_id, m.department_code, m.seq]);
      continue;
    }
    const body = JSON.stringify(m.payload);
    const timestamp = String(Date.now());
    let error: string | null = null;
    try {
      const res = await fetch(m.webhook_url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ph-timestamp": timestamp,
          "x-ph-signature": signBody(timestamp, body),
          "x-ph-seq": String(m.seq),
          "x-ph-department": m.department_code,
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = (err as Error).message;
    }
    if (!error) {
      await pool.query(`update department_messages set status = 'delivered', delivered_at = ${NOW}, attempts = attempts + 1, last_error = null where cycle_id = $1 and department_code = $2 and seq = $3`, [m.cycle_id, m.department_code, m.seq]);
      delivered++;
      continue;
    }
    const attempts = m.attempts + 1;
    const giveUp = m.age_ms > config.webhookGiveUpMs;
    const delay = Math.min(config.webhookFirstRetryMs * 2 ** (attempts - 1), 3_600_000);
    await pool.query(
      `update department_messages set attempts = $4, last_error = $5, status = $6,
              next_attempt_at = ${NOW} + make_interval(secs => $7::double precision / 1000)
        where cycle_id = $1 and department_code = $2 and seq = $3`,
      [m.cycle_id, m.department_code, m.seq, attempts, error, giveUp ? "expired" : "pending", delay],
    );
    if (giveUp) log.error({ ...m, error }, "ALERT: department webhook failed for 48 hours; the department must use the feed");
    else log.warn({ department: m.department_code, seq: m.seq, attempts, retryInMs: delay, error }, "department webhook failed; will retry");
  }
  return delivered;
}
