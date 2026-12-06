import type { Pool, PoolClient } from "pg";
import type { RedisClientType } from "redis";
import type { Clock } from "@ph/clock";
import { cycleClock, cycleNowSql, inTransaction, log, sendJob, type Cause } from "@ph/messaging";
import { config, QUEUES } from "./config.js";

type Channel = "sms" | "whatsapp";
const otherChannel = (c: Channel): Channel => (c === "sms" ? "whatsapp" : "sms");
const BATCH = 100;

/**
 * Queue one piece of news for many candidates. The channel plan follows the vendors' limits: SMS for as many as
 * the SMS vendor can carry within the window (100/s x 1,800 s = 1.8 lakh in 30 minutes), WhatsApp for the rest.
 * The same news for the same candidate is only ever queued once (unique key). Candidates without a contact are
 * reported, not silently skipped.
 */
export async function queueNews(
  tx: PoolClient,
  cycleId: string,
  key: string,
  text: string,
  candidateIds: string[],
  cause: Cause,
  clock: Clock,
  windowSeconds = config.windowSeconds,
) {
  clock = await cycleClock(tx, cycleId, clock); // stamped on the exam's clock, like the deadlines that read it
  const smsCapacity = Math.floor(config.smsPerSecond * 0.95) * windowSeconds;
  const inserted = await tx.query<{ id: string; primary_channel: Channel }>(
    `insert into notifications (id, cycle_id, candidate_id, key, text, primary_channel, status, created_at)
     select gen_random_uuid(), $1, c.candidate_id, $2, $3,
            case when row_number() over (order by c.candidate_id) <= $5 then 'sms' else 'whatsapp' end, 'queued', $6
       from contacts c where c.candidate_id = any($4::uuid[])
     on conflict (candidate_id, key) do nothing
     returning id, primary_channel`,
    [cycleId, key, text, candidateIds, smsCapacity, clock.now()],
  );
  for (const channel of ["sms", "whatsapp"] as const) {
    const ids = inserted.rows.filter((r) => r.primary_channel === channel).map((r) => r.id);
    for (let i = 0; i < ids.length; i += BATCH) {
      await sendJob(tx, QUEUES[channel], { type: "notify.send", cycleId, aggregateId: ids[i]!, data: { notificationIds: ids.slice(i, i + BATCH) } }, cause, clock);
    }
  }
  // Everyone who did not get a notification row (no phone number yet) is remembered. Deciding by "has no
  // notification" rather than "has no contact" leaves no gap if the number arrives between the two statements.
  const waiting = await tx.query(
    `insert into pending_news (candidate_id, key, cycle_id, text, created_at)
     select c, $2, $1, $3, $5 from unnest($4::uuid[]) as t(c)
      where not exists (select 1 from notifications n where n.candidate_id = c and n.key = $2)
     on conflict (candidate_id, key) do nothing`,
    [cycleId, key, text, candidateIds, clock.now()],
  );
  const noContact = waiting.rowCount ?? 0;
  if (noContact > 0) log.warn({ cycleId, key, noContact }, "no contact details yet: kept, and sent when they arrive");
  return {
    queued: inserted.rowCount ?? 0,
    bySms: inserted.rows.filter((r) => r.primary_channel === "sms").length,
    byWhatsapp: inserted.rows.filter((r) => r.primary_channel === "whatsapp").length,
    noContact,
  };
}

/**
 * The SMS vendor allows 100 messages a second across ALL our senders, so the count lives in Redis: one key per
 * second, incremented before each send. Over the limit: wait for the next second. If Redis is down we stop sending
 * (the job retries later) rather than risk flooding the vendor.
 */
async function waitForSmsSlot(redis: RedisClientType) {
  // 5% headroom: our second and the vendor's second do not start at exactly the same instant, so a message counted
  // at the very end of our second can land in the vendor's next one. Measured: at 100/s exactly, the vendor refused
  // 1 message in 3,000; at 95/s, none.
  const limit = Math.floor(config.smsPerSecond * 0.95);
  for (;;) {
    const second = Math.floor(Date.now() / 1000);
    const key = `ph:sms:rate:${second}`;
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, 3);
    if (n <= limit) return;
    await new Promise((r) => setTimeout(r, (second + 1) * 1000 - Date.now() + 5));
  }
}

/**
 * Send a batch on one channel. For each notification: CLAIM the channel first (insert the delivery row; the primary
 * key refuses a second claim), then call the vendor. If we crash after the vendor accepted but before recording it,
 * the claim stays "sending": the outcome is unknown, so this channel is never used again for this notification and
 * the sweeper moves it to the other one. Nobody gets the same notification twice on the same channel.
 */
export async function sendBatch(pool: Pool, redis: RedisClientType, channel: Channel, notificationIds: string[]) {
  let sent = 0;
  // WhatsApp: up to 20 at once per worker. One at a time gave a few dozen messages a second, and result day needs
  // ~400/s on WhatsApp. Safe: each message is claimed in the database before it is sent (never twice on a channel).
  const queue = [...notificationIds];
  const one = async (id: string) => {
    const claim = await pool.query<{ phone: string; text: string }>(
      `with c as (
         insert into deliveries (notification_id, channel, status, attempted_at)
         select n.id, $2, 'sending', ${cycleNowSql("n.cycle_id")} from notifications n where n.id = $1 and n.status = 'queued'
         on conflict do nothing returning notification_id)
       select ct.phone, n.text from c join notifications n on n.id = c.notification_id join contacts ct on ct.candidate_id = n.candidate_id`,
      [id, channel],
    );
    const target = claim.rows[0];
    if (!target) return; // already claimed on this channel (or already delivered elsewhere)
    if (channel === "sms") await waitForSmsSlot(redis);
    const url = channel === "sms" ? `${config.smsUrl}/send` : `${config.whatsappUrl}/send`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: target.phone, text: target.text, ref: `${id}:${channel}` }),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const body = (await res.json()) as { messageId: string };
        await pool.query(
          `update deliveries set status = case when status = 'delivered' then status else 'accepted' end, vendor_message_id = $3
            where notification_id = $1 and channel = $2`,
          [id, channel, body.messageId],
        );
        sent++;
      } else {
        // The vendor clearly said no: nothing was sent. Mark it, so the sweeper moves on to the other channel.
        await pool.query(`update deliveries set status = 'refused', last_error = $3 where notification_id = $1 and channel = $2`, [id, channel, `HTTP ${res.status}`]);
      }
    } catch (err) {
      // Timeout or network error: unknown whether it was sent. Leave it "sending"; never retry this channel.
      await pool.query(`update deliveries set last_error = $3 where notification_id = $1 and channel = $2`, [id, channel, (err as Error).message]);
    }
  };
  await Promise.all(
    // SMS stays one at a time per worker: it is capped at 95/s anyway, and many requests in flight can cross into the
    // vendor's next second together and be refused over its 100/s limit (seen: 14 of 1,900).
    Array.from({ length: Math.min(channel === "sms" ? 1 : 20, queue.length) }, async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) await one(id);
    }),
  );
  return sent;
}

/** "Now" on the clock of the exam a notification ($1) belongs to: receipt deadlines are the exam's, not the wall's. */
const CYCLE_NOW_OF_NOTIFICATION = cycleNowSql("(select cycle_id from notifications where id = $1)");

/** A vendor's delivery receipt: the notification is delivered (whichever channel got there). */
export async function recordReceipt(pool: Pool, channel: Channel, ref: string, messageId: string) {
  const [notificationId, refChannel] = ref.split(":");
  if (refChannel !== channel || !notificationId) return false;
  return inTransaction(pool, async (tx) => {
    const d = await tx.query(
      `update deliveries set status = 'delivered', receipt_at = ${CYCLE_NOW_OF_NOTIFICATION}, vendor_message_id = coalesce(vendor_message_id, $3)
        where notification_id = $1 and channel = $2 returning 1`,
      [notificationId, channel, messageId],
    );
    if (!d.rowCount) return false;
    await tx.query(`update notifications set status = 'delivered', delivered_at = ${CYCLE_NOW_OF_NOTIFICATION} where id = $1 and status <> 'delivered'`, [notificationId]);
    return true;
  });
}

/** Send what was waiting for a phone number that has now arrived. */
export async function releasePending(pool: Pool, cause: Cause, clock: Clock): Promise<number> {
  return inTransaction(pool, async (tx) => {
    const ready = await tx.query<{ candidate_id: string; key: string; cycle_id: string; text: string }>(
      `delete from pending_news p
        where (p.candidate_id, p.key) in (
              select q.candidate_id, q.key from pending_news q join contacts c on c.candidate_id = q.candidate_id
               limit 5000 for update of q skip locked)
        returning p.candidate_id, p.key, p.cycle_id, p.text`,
    );
    const groups = new Map<string, { cycleId: string; key: string; text: string; ids: string[] }>();
    for (const r of ready.rows) {
      const g = groups.get(`${r.cycle_id}|${r.key}`) ?? { cycleId: r.cycle_id, key: r.key, text: r.text, ids: [] };
      g.ids.push(r.candidate_id);
      groups.set(`${r.cycle_id}|${r.key}`, g);
    }
    for (const g of groups.values()) await queueNews(tx, g.cycleId, g.key, g.text, g.ids, cause, clock);
    return ready.rowCount ?? 0;
  });
}

/**
 * One pass of the sweeper: a notification whose channel gave no receipt in time (the SMS vendor drops about 2%
 * silently; WhatsApp receipts come late) is sent on the other channel, once. When both channels have been tried and
 * neither confirmed, it is marked unreached and someone is told.
 */
export async function sweepOnce(pool: Pool, cause: Cause, clock: Clock) {
  await releasePending(pool, cause, clock);
  return inTransaction(pool, async (tx) => {
    const due = await tx.query<{ id: string; cycle_id: string; channel: Channel }>(
      `select n.id, n.cycle_id, d.channel
         from notifications n join deliveries d on d.notification_id = n.id
        where n.status = 'queued' and d.status in ('sending', 'accepted', 'refused')
          and (d.status = 'refused'
               or (d.channel = 'sms' and d.attempted_at < ${cycleNowSql("n.cycle_id")} - make_interval(secs => $1::double precision / 1000))
               or (d.channel = 'whatsapp' and d.attempted_at < ${cycleNowSql("n.cycle_id")} - make_interval(secs => $2::double precision / 1000)))
          and not exists (select 1 from deliveries o where o.notification_id = n.id and o.channel <> d.channel)
        limit 5000`,
      [config.smsReceiptTimeoutMs, config.whatsappReceiptTimeoutMs],
    );
    const byChannel = new Map<Channel, Array<{ id: string; cycle_id: string }>>();
    for (const r of due.rows) {
      const target = otherChannel(r.channel);
      byChannel.set(target, [...(byChannel.get(target) ?? []), r]);
    }
    for (const [channel, rows] of byChannel) {
      for (let i = 0; i < rows.length; i += BATCH) {
        const slice = rows.slice(i, i + BATCH);
        await sendJob(tx, QUEUES[channel], { type: "notify.send", cycleId: slice[0]!.cycle_id, aggregateId: slice[0]!.id, data: { notificationIds: slice.map((r) => r.id) } }, cause, clock);
      }
    }
    // Both channels tried, neither confirmed, both past their wait: unreached. Someone must follow up.
    const unreached = await tx.query<{ id: string; candidate_id: string }>(
      `update notifications n set status = 'unreached'
        where n.status = 'queued'
          and (select count(*) from deliveries d where d.notification_id = n.id) = 2
          and not exists (select 1 from deliveries d where d.notification_id = n.id and (
                (d.channel = 'sms' and d.attempted_at >= ${cycleNowSql("n.cycle_id")} - make_interval(secs => $1::double precision / 1000))
             or (d.channel = 'whatsapp' and d.attempted_at >= ${cycleNowSql("n.cycle_id")} - make_interval(secs => $2::double precision / 1000))))
        returning n.id, n.candidate_id`,
      [config.smsReceiptTimeoutMs, config.whatsappReceiptTimeoutMs],
    );
    if (unreached.rowCount) log.error({ count: unreached.rowCount }, "ALERT: candidates unreached on both channels; follow up by other means");
    return { fallbacks: due.rowCount ?? 0, unreached: unreached.rowCount ?? 0 };
  });
}
