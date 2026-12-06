import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { log } from "@ph/messaging";
import { config } from "./config.js";

/**
 * The admit card read model: card status, queue position, the PDF and QR checks are answered from this service's
 * own copy (fed by admit_card.changed), so they keep working when allocation and its workers are down.
 */
export const cardChanged = z.object({
  cardId: z.uuid(),
  cycleId: z.string(),
  candidateId: z.uuid(),
  version: z.int(),
  status: z.enum(["queued", "generated", "superseded"]),
  priority: z.string(),
  seq: z.number(),
  centreId: z.string(),
  centreName: z.string(),
  centreAddress: z.string().nullable(),
  districtCode: z.string(),
  shift: z.int(),
  seatNo: z.int(),
  issuedAt: z.string(),
  generatedAt: z.string().nullable(),
  supersededAt: z.string().nullable(),
  supersededReason: z.string().nullable(),
  objectKey: z.string(),
  verifyUrl: z.string(),
  initials: z.string(),
  applicationNoEnding: z.string(),
  dateOfBirth: z.string().nullable(),
  // What the scanned page shows about the exam (absent on cards announced before these were added).
  examName: z.string().nullable().optional(),
  examDate: z.string().nullable().optional(),
  examStarts: z.string().nullable().optional(),
  examEnds: z.string().nullable().optional(),
  reportBy: z.string().nullable().optional(),
  gateCloses: z.string().nullable().optional(),
});
export type CardChanged = z.infer<typeof cardChanged>;

const RANK = { queued: 1, generated: 2, superseded: 3 } as const;

/** Apply card states. A card only moves forward (queued, generated, superseded): a late, older message changes nothing. */
export async function upsertCards(tx: PoolClient | Pool, cards: CardChanged[]) {
  if (cards.length === 0) return;
  await tx.query(
    `insert into cards (card_id, cycle_id, candidate_id, version, status, rank, priority, seq, centre_id, centre_name,
                        centre_address, district_code, shift, seat_no, issued_at, generated_at, superseded_at,
                        superseded_reason, object_key, verify_url, initials, application_no_ending, date_of_birth,
                        exam_name, exam_date, exam_starts, exam_ends, report_by, gate_closes)
     select * from jsonb_to_recordset($1::jsonb) as t(card_id uuid, cycle_id text, candidate_id uuid, version int, status text,
            rank smallint, priority text, seq bigint, centre_id text, centre_name text, centre_address text, district_code text,
            shift smallint, seat_no int, issued_at timestamptz, generated_at timestamptz, superseded_at timestamptz,
            superseded_reason text, object_key text, verify_url text, initials text, application_no_ending text, date_of_birth text,
            exam_name text, exam_date text, exam_starts text, exam_ends text, report_by text, gate_closes text)
     on conflict (card_id) do update set
       status = excluded.status, rank = excluded.rank, generated_at = coalesce(excluded.generated_at, cards.generated_at),
       superseded_at = excluded.superseded_at, superseded_reason = excluded.superseded_reason,
       centre_name = excluded.centre_name, centre_address = excluded.centre_address, date_of_birth = excluded.date_of_birth,
       initials = excluded.initials, application_no_ending = excluded.application_no_ending,
       exam_name = coalesce(excluded.exam_name, cards.exam_name), exam_date = coalesce(excluded.exam_date, cards.exam_date),
       exam_starts = coalesce(excluded.exam_starts, cards.exam_starts), exam_ends = coalesce(excluded.exam_ends, cards.exam_ends),
       report_by = coalesce(excluded.report_by, cards.report_by), gate_closes = coalesce(excluded.gate_closes, cards.gate_closes)
     where excluded.rank >= cards.rank`,
    [
      JSON.stringify(
        cards.map((c) => ({
          card_id: c.cardId, cycle_id: c.cycleId, candidate_id: c.candidateId, version: c.version, status: c.status,
          rank: RANK[c.status], priority: c.priority, seq: c.seq, centre_id: c.centreId, centre_name: c.centreName,
          centre_address: c.centreAddress, district_code: c.districtCode, shift: c.shift, seat_no: c.seatNo,
          issued_at: c.issuedAt, generated_at: c.generatedAt, superseded_at: c.supersededAt,
          superseded_reason: c.supersededReason, object_key: c.objectKey, verify_url: c.verifyUrl, initials: c.initials,
          application_no_ending: c.applicationNoEnding, date_of_birth: c.dateOfBirth,
          exam_name: c.examName ?? null, exam_date: c.examDate ?? null, exam_starts: c.examStarts ?? null,
          exam_ends: c.examEnds ?? null, report_by: c.reportBy ?? null, gate_closes: c.gateCloses ?? null,
        })),
      ),
    ],
  );
}

/** Wipe and rebuild the whole card read model from allocation's history (every card, in issue order). */
export async function rebuildCards(pool: Pool) {
  await pool.query(`truncate cards`);
  let after = 0;
  let total = 0;
  for (;;) {
    const res = await fetch(`${config.allocationUrl}/internal/cards?afterSeq=${after}&limit=5000`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`allocation answered ${res.status}`);
    const page = z.array(cardChanged).parse(await res.json());
    if (page.length === 0) break;
    await upsertCards(pool, page);
    total += page.length;
    after = page[page.length - 1]!.seq;
  }
  log.info({ cards: total }, "admit card read model rebuilt");
  return { cards: total };
}

// ---- QR signature check, with the board's PUBLIC key only ------------------------------------------------------

let key: KeyObject | null = null;

/** The card signing public key: fetched from allocation once, then kept in this service's database. */
export async function cardKey(pool: Pool): Promise<KeyObject | null> {
  if (key) return key;
  const stored = await pool.query<{ pem: string }>(`select pem from signing_keys where name = 'admit-cards'`);
  let pem = stored.rows[0]?.pem ?? null;
  if (!pem) {
    try {
      const res = await fetch(`${config.allocationUrl}/admit-cards/public-key`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        pem = await res.text();
        await pool.query(
          `insert into signing_keys (name, pem, fetched_at) values ('admit-cards', $1, now()) on conflict (name) do update set pem = excluded.pem, fetched_at = now()`,
          [pem],
        );
      }
    } catch (err) {
      log.warn({ err }, "cannot reach allocation for the card public key yet");
    }
  }
  key = pem ? createPublicKey(pem) : null;
  return key;
}

export function checkToken(token: string, publicKey: KeyObject): { cardId: string; version: number } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [cardId, version, signature] = parts as [string, string, string];
  try {
    const ok = verify(null, Buffer.from(`${cardId}.${version}`), publicKey, Buffer.from(signature, "base64url"));
    return ok && /^\d+$/.test(version) && /^[0-9a-f-]{36}$/i.test(cardId) ? { cardId, version: Number(version) } : null;
  } catch {
    return null;
  }
}
