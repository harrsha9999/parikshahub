import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify, type KeyObject } from "node:crypto";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import type { PoolClient } from "pg";
import type { Clock } from "@ph/clock";
import { sendJob, type Cause } from "@ph/messaging";
import type { Storage } from "@ph/storage";
import { config, QUEUES } from "./config.js";

/**
 * Admit cards.
 *
 * Generating a card is safe to repeat: the PDF is byte-identical every time (fixed creation date), it is stored at
 * a fixed key (cards/<cycle>/<candidate>/v<version>.pdf, so a redo overwrites the same file), and the card is only
 * marked generated in the same transaction as the worker's inbox record. A worker killed mid-batch leaves its cards
 * queued; the batch is redelivered and only cards not yet generated are made. No gaps, no duplicates.
 */

// ---- QR signing (Ed25519) ----------------------------------------------------------------------------------------

// An Ed25519 private key in PKCS#8 DER form is this fixed 16-byte prefix followed by the 32-byte seed.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const privateKey: KeyObject = createPrivateKey({
  key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(config.cardSigningSeed, "hex")]),
  format: "der",
  type: "pkcs8",
});
const publicKey: KeyObject = createPublicKey(privateKey);

/** The public half, published so anyone (a centre's staff app, a reviewer) can check a QR code offline. */
export const cardPublicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

/** token = <cardId>.<version>.<signature>, all URL-safe. */
export function signCardToken(cardId: string, version: number): string {
  const payload = `${cardId}.${version}`;
  return `${payload}.${sign(null, Buffer.from(payload), privateKey).toString("base64url")}`;
}

export function verifyCardToken(token: string): { cardId: string; version: number } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [cardId, version, signature] = parts as [string, string, string];
  try {
    const ok = verify(null, Buffer.from(`${cardId}.${version}`), publicKey, Buffer.from(signature, "base64url"));
    return ok && /^\d+$/.test(version) ? { cardId, version: Number(version) } : null;
  } catch {
    return null;
  }
}

export const cardVerifyUrl = (cardId: string, version: number) =>
  `${config.publicBaseUrl}/verify/${signCardToken(cardId, version)}`;

// ---- PDF -------------------------------------------------------------------------------------------------------

/** Exam timetable for the three shifts (demo values). */
export const SHIFT_TIMES: Record<number, string> = {
  1: "Day 1, 10:00 - 12:30",
  2: "Day 1, 15:00 - 17:30",
  3: "Day 2, 10:00 - 12:30",
};

export interface CardContent {
  cardId: string;
  version: number;
  applicationNo: string;
  fullName: string;
  centreName: string;
  districtCode: string;
  shift: number;
  seatNo: number;
  groundFloor: boolean;
  scribeRoom: boolean;
  issuedAt: Date;
  photo: Buffer | null;
}

/** Draw the card. Same content in, same bytes out (fixed creation date, no random ids). */
export async function renderCardPdf(c: CardContent): Promise<Buffer> {
  const qr = await QRCode.toBuffer(cardVerifyUrl(c.cardId, c.version), { type: "png", margin: 1, width: 220 });
  const doc = new PDFDocument({
    size: "A4",
    margin: 50,
    info: { Title: `Admit card ${c.applicationNo} v${c.version}`, Author: "ParikshaHub", CreationDate: c.issuedAt },
  });
  const chunks: Buffer[] = [];
  doc.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));

  doc.fontSize(16).text("Saptagiri State Recruitment Board", { align: "center" });
  doc.fontSize(12).text("Combined Recruitment Examination - Admit Card", { align: "center" }).moveDown(1.5);

  const top = doc.y;
  if (c.photo) doc.image(c.photo, 420, top, { fit: [120, 150] });
  else doc.rect(420, top, 120, 150).stroke().fontSize(9).text("Photo not provided", 432, top + 70);

  doc.fontSize(11).text("", 50, top);
  const line = (label: string, value: string) => doc.font("Helvetica-Bold").text(`${label}: `, { continued: true }).font("Helvetica").text(value);
  line("Name", c.fullName);
  line("Application no", c.applicationNo);
  line("Centre", `${c.centreName} (${c.districtCode})`);
  line("Shift", `${c.shift} - ${SHIFT_TIMES[c.shift] ?? ""}`);
  line("Seat", String(c.seatNo));
  if (c.scribeRoom) line("Arrangement", "Scribe room, ground floor");
  else if (c.groundFloor) line("Arrangement", "Ground floor");
  line("Card", `version ${c.version}`);

  doc.image(qr, 50, top + 190, { width: 150 });
  doc
    .fontSize(9)
    .text(
      "Scan to verify. This card is valid only if the verification page shows VALID for this version. " +
        "A card that has been replaced shows INVALID.",
      220,
      top + 210,
      { width: 320 },
    );
  doc.end();
  return done;
}

// ---- generation ------------------------------------------------------------------------------------------------

interface CardRow {
  id: string;
  cycle_id: string;
  candidate_id: string;
  version: number;
  status: string;
  shift: number;
  seat_no: number;
  object_key: string;
  photo_version: number;
  issued_at: Date;
  application_no: string | null;
  full_name: string | null;
  photo_key: string | null;
  centre_name: string;
  district_code: string;
  ground_floor: boolean;
  scribe_room: boolean;
}

/**
 * Generate one card inside the caller's transaction. Returns what happened. Skips cards already generated or
 * superseded, which is what makes a redelivered batch harmless.
 */
export async function generateCard(
  tx: PoolClient,
  cardId: string,
  storage: { cards: Storage; photos: Storage },
  clock: Clock,
): Promise<"generated" | "skipped"> {
  const { rows } = await tx.query<CardRow>(
    `select k.*, p.application_no, p.full_name, p.photo_key, c.name as centre_name, c.district_code,
            s.ground_floor, s.scribe_room
       from admit_cards k
       join candidates p on p.id = k.candidate_id
       join centres c on c.id = k.centre_id
       join seats s on s.centre_id = k.centre_id and s.shift = k.shift and s.seat_no = k.seat_no
      where k.id = $1
      for update of k`,
    [cardId],
  );
  const card = rows[0];
  if (!card || card.status !== "queued") return "skipped";

  const photo = card.photo_key && card.photo_version > 0 ? await storage.photos.get(card.photo_key).catch(() => null) : null;
  const pdf = await renderCardPdf({
    cardId: card.id,
    version: card.version,
    applicationNo: card.application_no ?? "-",
    fullName: card.full_name ?? "Candidate",
    centreName: card.centre_name,
    districtCode: card.district_code,
    shift: card.shift,
    seatNo: card.seat_no,
    groundFloor: card.ground_floor,
    scribeRoom: card.scribe_room,
    issuedAt: card.issued_at,
    photo,
  });
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  await storage.cards.put(card.object_key, pdf, "application/pdf", { "card-id": card.id, version: String(card.version) });
  await tx.query(
    `update admit_cards set status = 'generated', pdf_sha256 = $2, generated_at = $3 where id = $1`,
    [card.id, sha256, clock.now()],
  );
  return "generated";
}

const objectKeyFor = (cycleId: string, candidateId: string, version: number) =>
  `cards/${cycleId}/${candidateId}/v${version}.pdf`;

/**
 * Issue version 1 of the card for every seated candidate in the cycle's active allocation who has no current card,
 * and queue them in bulk batches. Safe to call twice: already-issued candidates are skipped.
 */
export async function releaseCards(tx: PoolClient, cycleId: string, cause: Cause, clock: Clock) {
  const now = clock.now();
  const inserted = await tx.query<{ id: string; seq: number }>(
    `insert into admit_cards (id, cycle_id, candidate_id, version, run_id, centre_id, shift, seat_no, photo_version,
                              status, priority, object_key, issued_at)
     select gen_random_uuid(), r.cycle_id, a.candidate_id, 1, r.id, a.centre_id, a.shift, a.seat_no, p.photo_version,
            'queued', 'bulk', 'cards/' || r.cycle_id || '/' || a.candidate_id || '/v1.pdf', $2
       from allocation_runs r
       join seat_assignments a on a.run_id = r.id
       join candidates p on p.id = a.candidate_id
      where r.cycle_id = $1 and r.active
        and not exists (select 1 from admit_cards k where k.candidate_id = a.candidate_id)
      order by a.centre_id, a.shift, a.seat_no
     returning id, seq`,
    [cycleId, now],
  );
  // Batch in issue order (seq), so queue positions shown to candidates match the order cards are made in.
  const orderedIds = inserted.rows.sort((a, b) => Number(a.seq) - Number(b.seq)).map((r) => r.id);
  for (let i = 0; i < orderedIds.length; i += config.bulkBatchSize) {
    const batch = orderedIds.slice(i, i + config.bulkBatchSize);
    await sendJob(
      tx,
      QUEUES.cardsBulk,
      { type: "cards.generate_batch", cycleId, aggregateId: batch[0]!, data: { cardIds: batch } },
      cause,
      clock,
    );
  }
  return { issued: orderedIds.length, batches: Math.ceil(orderedIds.length / config.bulkBatchSize) };
}

/**
 * Replace a candidate's current card with a new version (photo changed, centre moved) and queue it as urgent.
 * The old version becomes superseded at once, so it shows invalid everywhere, including its QR code.
 */
export async function reissueCard(
  tx: PoolClient,
  candidateId: string,
  reason: string,
  seat: { runId: string; centreId: string; shift: number; seatNo: number } | null,
  cause: Cause,
  clock: Clock,
): Promise<{ cardId: string; version: number } | null> {
  const { rows } = await tx.query<{
    id: string;
    cycle_id: string;
    version: number;
    run_id: string;
    centre_id: string;
    shift: number;
    seat_no: number;
  }>(
    `update admit_cards set status = 'superseded', superseded_at = $2, superseded_reason = $3
      where candidate_id = $1 and status in ('queued', 'generated')
      returning id, cycle_id, version, run_id, centre_id, shift, seat_no`,
    [candidateId, clock.now(), reason],
  );
  const old = rows[0];
  if (!old) return null; // no card issued yet: the release will build it with the latest data

  const version = old.version + 1;
  const id = randomUUID();
  const target = seat ?? { runId: old.run_id, centreId: old.centre_id, shift: old.shift, seatNo: old.seat_no };
  await tx.query(
    `insert into admit_cards (id, cycle_id, candidate_id, version, run_id, centre_id, shift, seat_no, photo_version,
                              status, priority, object_key, issued_at)
     select $1, $2, $3, $4, $5, $6, $7, $8, p.photo_version, 'queued', 'urgent', $9, $10
       from candidates p where p.id = $3`,
    [id, old.cycle_id, candidateId, version, target.runId, target.centreId, target.shift, target.seatNo,
      objectKeyFor(old.cycle_id, candidateId, version), clock.now()],
  );
  await sendJob(
    tx,
    QUEUES.cardsUrgent,
    { type: "cards.generate_one", cycleId: old.cycle_id, aggregateId: id, data: { cardId: id } },
    cause,
    clock,
  );
  return { cardId: id, version };
}
