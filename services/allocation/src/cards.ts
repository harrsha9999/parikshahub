import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify, type KeyObject } from "node:crypto";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import type { PoolClient } from "pg";
import type { Clock } from "@ph/clock";
import { cycleClock, newCause, publishEvents, sendJob, type Cause } from "@ph/messaging";
import type { Storage } from "@ph/storage";
import { minutesBefore, type ExamSchedule } from "@ph/contracts";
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

export interface CardContent {
  cardId: string;
  version: number;
  boardName: string;
  platformName: string;
  /** The schedule the board published (cycle.scheduled); null if none yet: the card says the date is to be announced. */
  schedule: ExamSchedule | null;
  rollNo: string;
  applicationNo: string;
  fullName: string;
  dateOfBirth: string | null;
  centreName: string;
  centreAddress: string | null;
  districtCode: string;
  shift: number;
  seatNo: number;
  groundFloor: boolean;
  scribeRoom: boolean;
  issuedAt: Date;
  photo: Buffer | null;
}

/** "2027-02-20" -> "20 February 2027 (Saturday)", the same on every machine. */
const longDate = (iso: string) =>
  new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "long", year: "numeric", weekday: "long", timeZone: "UTC" })
    .format(new Date(`${iso}T00:00:00Z`))
    .replace(/^(\w+), (.*)$/, "$2 ($1)");

/** Roll number: centre number, shift and seat, so it is unique within an exam and readable at the gate. */
export const rollNumber = (centreId: string, shift: number, seatNo: number) =>
  `${(centreId.match(/C0*(\d+)$/)?.[1] ?? "0").padStart(3, "0")}${shift}${String(seatNo).padStart(4, "0")}`;

/** Draw the card. Same content in, same bytes out (fixed creation date, no random ids). */
export async function renderCardPdf(c: CardContent): Promise<Buffer> {
  const verifyUrl = cardVerifyUrl(c.cardId, c.version);
  const qr = await QRCode.toBuffer(verifyUrl, { type: "png", margin: 1, width: 220 });
  const doc = new PDFDocument({
    size: "A4",
    margin: 40,
    info: { Title: `Admit card ${c.applicationNo} v${c.version}`, Author: c.boardName, CreationDate: c.issuedAt },
  });
  const chunks: Buffer[] = [];
  doc.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
  const L = 40;
  const W = 515;
  const slot = c.schedule?.shifts.find((s) => s.shift === c.shift) ?? null;

  // Header
  doc.rect(L, 40, W, 58).fill("#1e3a8a");
  doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(15).text(c.boardName, L, 50, { width: W, align: "center" });
  doc.font("Helvetica").fontSize(10).text(c.schedule?.examName ?? "Recruitment Examination", L, 70, { width: W, align: "center" });
  doc.font("Helvetica-Bold").fontSize(9).text("ADMIT CARD (e-HALL TICKET)", L, 84, { width: W, align: "center" });
  doc.fillColor("#000000");

  // Candidate details (left) and photo (right)
  const top = 112;
  const field = (y: number, label: string, value: string) => {
    doc.font("Helvetica").fontSize(8).fillColor("#555555").text(label.toUpperCase(), L + 8, y);
    doc.font("Helvetica-Bold").fontSize(11).fillColor("#000000").text(value, L + 8, y + 10, { width: 360 });
  };
  doc.rect(L, top, W, 168).stroke("#9ca3af");
  field(top + 8, "Roll number", c.rollNo);
  field(top + 40, "Application number", c.applicationNo);
  field(top + 72, "Candidate name", c.fullName);
  field(top + 104, "Date of birth", c.dateOfBirth ? longDate(c.dateOfBirth).replace(/ \(.*\)$/, "") : "-");
  field(top + 136, "Card", `Version ${c.version}, issued ${c.issuedAt.toISOString().slice(0, 10)}`);
  const px = L + W - 128;
  if (c.photo) doc.image(c.photo, px, top + 8, { fit: [116, 116] });
  else doc.rect(px, top + 8, 116, 116).stroke("#9ca3af").font("Helvetica").fontSize(8).text("Photo not provided", px + 22, top + 62);
  doc.rect(px, top + 130, 116, 30).stroke("#9ca3af");
  doc.font("Helvetica").fontSize(7).fillColor("#555555").text("Candidate's signature", px + 4, top + 150).fillColor("#000000");

  // Schedule
  let y = top + 182;
  doc.font("Helvetica-Bold").fontSize(10).text("EXAMINATION SCHEDULE", L, y);
  y += 14;
  const cols = [
    ["Date", slot ? longDate(slot.date) : "To be announced"],
    ["Shift", String(c.shift)],
    ["Reporting time", slot && c.schedule ? minutesBefore(slot.starts, c.schedule.reportingMinutesBefore) : "-"],
    ["Gate closes", slot && c.schedule ? minutesBefore(slot.starts, c.schedule.gateClosesMinutesBefore) : "-"],
    ["Exam time", slot ? `${slot.starts} - ${slot.ends}` : "-"],
  ] as const;
  const widths = [175, 45, 95, 95, 105];
  let x = L;
  cols.forEach(([h, v], i) => {
    doc.rect(x, y, widths[i]!, 36).stroke("#9ca3af");
    doc.font("Helvetica").fontSize(7).fillColor("#555555").text(h.toUpperCase(), x + 5, y + 5, { width: widths[i]! - 10 });
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#000000").text(v, x + 5, y + 17, { width: widths[i]! - 10 });
    x += widths[i]!;
  });

  // Venue
  y += 50;
  doc.font("Helvetica-Bold").fontSize(10).text("EXAMINATION CENTRE", L, y);
  y += 14;
  doc.rect(L, y, W, 62).stroke("#9ca3af");
  doc.font("Helvetica-Bold").fontSize(11).text(`${c.centreName} (District ${c.districtCode})`, L + 8, y + 8, { width: W - 120 });
  doc.font("Helvetica").fontSize(9).text(c.centreAddress ?? "", L + 8, y + 24, { width: W - 120 });
  const arrangement = c.scribeRoom ? "Scribe room, ground floor" : c.groundFloor ? "Ground floor" : "Regular";
  doc.font("Helvetica").fontSize(9).text(`Seat ${c.seatNo}  |  Seating: ${arrangement}`, L + 8, y + 42);

  // QR
  y += 76;
  doc.image(qr, L, y, { width: 110 });
  doc.font("Helvetica-Bold").fontSize(9).text("Verify this card", L + 122, y + 6);
  doc
    .font("Helvetica")
    .fontSize(8)
    .text(
      "Scan the QR code. The card is valid only if the page shows VALID for this version; a replaced card shows INVALID. " +
        "Centre staff check every card at the gate.",
      L + 122,
      y + 20,
      { width: W - 122 },
    );

  // Instructions
  y += 124;
  if (c.schedule && c.schedule.instructions.length > 0) {
    doc.font("Helvetica-Bold").fontSize(10).text("INSTRUCTIONS TO CANDIDATES", L, y);
    doc.font("Helvetica").fontSize(8.5).text("", L, y + 14);
    c.schedule.instructions.forEach((line, i) => doc.text(`${i + 1}. ${line}`, L, undefined, { width: W, paragraphGap: 2 }));
  }
  if (c.schedule?.helpdesk) doc.moveDown(0.5).font("Helvetica-Oblique").fontSize(8).text(`Helpdesk: ${c.schedule.helpdesk}`, L);

  // Signature line at the foot of the page
  doc.font("Helvetica").fontSize(8).fillColor("#555555");
  doc.text("Invigilator's signature: ____________________", L, 780);
  doc.text("Candidate's signature (at the centre): ____________________", L + 260, 780);
  doc.text(`Issued by the ${c.boardName} through ${c.platformName}.`, L, 800, { width: W, align: "center" });
  doc.end();
  return done;
}

// ---- generation ------------------------------------------------------------------------------------------------

interface CardRow {
  id: string;
  cycle_id: string;
  centre_id: string;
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
  date_of_birth: string | null;
  photo_key: string | null;
  centre_name: string;
  centre_address: string | null;
  schedule: ExamSchedule | null;
  district_code: string;
  ground_floor: boolean;
  scribe_room: boolean;
  board_name: string | null;
  platform_name: string | null;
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
  cause: Cause = newCause(),
): Promise<"generated" | "skipped"> {
  const { rows } = await tx.query<CardRow>(
    `select k.*, p.application_no, p.full_name, p.date_of_birth, p.photo_key, c.name as centre_name,
            c.address as centre_address, c.district_code, s.ground_floor, s.scribe_room, e.schedule,
            (select board_name from site_settings where key = 'site') as board_name,
            (select platform_name from site_settings where key = 'site') as platform_name
       from admit_cards k
       join candidates p on p.id = k.candidate_id
       join centres c on c.id = k.centre_id
       join seats s on s.centre_id = k.centre_id and s.shift = k.shift and s.seat_no = k.seat_no
       left join exam_schedules e on e.cycle_id = k.cycle_id
      where k.id = $1
      for update of k`,
    [cardId],
  );
  const card = rows[0];
  if (!card || card.status !== "queued") return "skipped";
  clock = await cycleClock(tx, card.cycle_id, clock); // times on the card follow the exam's clock

  const photo = card.photo_key && card.photo_version > 0 ? await storage.photos.get(card.photo_key).catch(() => null) : null;
  const pdf = await renderCardPdf({
    cardId: card.id,
    version: card.version,
    boardName: card.board_name ?? config.boardName,
    platformName: card.platform_name ?? config.platformName,
    schedule: card.schedule,
    rollNo: rollNumber(card.centre_id, card.shift, card.seat_no),
    applicationNo: card.application_no ?? "-",
    fullName: card.full_name ?? "Candidate",
    dateOfBirth: card.date_of_birth,
    centreName: card.centre_name,
    centreAddress: card.centre_address,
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
  await announceCards(tx, [card.id], cause, clock);
  return "generated";
}

const objectKeyFor = (cycleId: string, candidateId: string, version: number) =>
  `cards/${cycleId}/${candidateId}/v${version}.pdf`;

/**
 * Issue version 1 of the card for every seated candidate in the cycle's active allocation who has no current card,
 * and queue them in bulk batches. Safe to call twice: already-issued candidates are skipped.
 */
export async function releaseCards(tx: PoolClient, cycleId: string, cause: Cause, clock: Clock) {
  clock = await cycleClock(tx, cycleId, clock);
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
  await announceCards(tx, orderedIds, cause, clock);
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
  const owner = await tx.query<{ cycle_id: string }>(`select cycle_id from candidates where id = $1`, [candidateId]);
  if (owner.rows[0]) clock = await cycleClock(tx, owner.rows[0].cycle_id, clock);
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
  await announceCards(tx, [old.id, id], cause, clock);
  return { cardId: id, version };
}

/**
 * Replace every current card of a cycle with a new version in the bulk queue, for example after the exam schedule or
 * the card layout changed. Old versions become superseded at once (their QR codes show INVALID). Safe to repeat:
 * each call simply makes the next version.
 */
export async function reissueAllCards(tx: PoolClient, cycleId: string, reason: string, cause: Cause, clock: Clock) {
  clock = await cycleClock(tx, cycleId, clock);
  const now = clock.now();
  const old = await tx.query<{ id: string; candidate_id: string }>(
    `update admit_cards set status = 'superseded', superseded_at = $2, superseded_reason = $3
      where cycle_id = $1 and status in ('queued', 'generated') returning id, candidate_id`,
    [cycleId, now, reason],
  );
  const inserted = await tx.query<{ id: string; seq: number }>(
    `insert into admit_cards (id, cycle_id, candidate_id, version, run_id, centre_id, shift, seat_no, photo_version,
                              status, priority, object_key, issued_at)
     select gen_random_uuid(), k.cycle_id, k.candidate_id, k.version + 1, k.run_id, k.centre_id, k.shift, k.seat_no,
            p.photo_version, 'queued', 'bulk',
            'cards/' || k.cycle_id || '/' || k.candidate_id || '/v' || (k.version + 1) || '.pdf', $2
       from admit_cards k join candidates p on p.id = k.candidate_id
      where k.cycle_id = $1 and k.status = 'superseded' and k.superseded_at = $2 and k.candidate_id = any($3::uuid[])
      order by k.centre_id, k.shift, k.seat_no
     returning id, seq`,
    [cycleId, now, old.rows.map((r) => r.candidate_id)],
  );
  const ids = inserted.rows.sort((a, b) => Number(a.seq) - Number(b.seq)).map((r) => r.id);
  await announceCards(tx, [...old.rows.map((r) => r.id as string), ...ids], cause, clock);
  for (let i = 0; i < ids.length; i += config.bulkBatchSize) {
    const batch = ids.slice(i, i + config.bulkBatchSize);
    await sendJob(tx, QUEUES.cardsBulk, { type: "cards.generate_batch", cycleId, aggregateId: batch[0]!, data: { cardIds: batch } }, cause, clock);
  }
  return { reissued: ids.length, batches: Math.ceil(ids.length / config.bulkBatchSize) };
}

// ---- announcing card changes (for the public read model) ----------------------------------------------------------

/**
 * Everything the public read model needs about one card: status, seat and centre, the signed QR link, and only the
 * candidate details the public pages show (initials, application number ending, and the date of birth that proves
 * who is asking). Same shape in the event and in the rebuild snapshot.
 */
export async function cardSnapshots(db: { query: PoolClient["query"] }, where: string, params: unknown[]) {
  const { rows } = await db.query(
    `select k.id, k.cycle_id, k.candidate_id, k.version, k.status, k.priority, k.seq, k.centre_id, c.name as centre_name,
            c.address as centre_address, c.district_code, k.shift, k.seat_no, k.issued_at, k.generated_at,
            k.superseded_at, k.superseded_reason, k.object_key, p.full_name, p.application_no, p.date_of_birth, e.schedule
       from admit_cards k
       join centres c on c.id = k.centre_id
       left join candidates p on p.id = k.candidate_id
       left join exam_schedules e on e.cycle_id = k.cycle_id
      where ${where}`,
    params,
  );
  return rows.map((r: any) => {
    const sched = r.schedule as ExamSchedule | null;
    const slot = sched?.shifts.find((s) => s.shift === r.shift) ?? null;
    return {
    examName: sched?.examName ?? null,
    examDate: slot?.date ?? null,
    examStarts: slot?.starts ?? null,
    examEnds: slot?.ends ?? null,
    reportBy: slot && sched ? minutesBefore(slot.starts, sched.reportingMinutesBefore) : null,
    gateCloses: slot && sched ? minutesBefore(slot.starts, sched.gateClosesMinutesBefore) : null,
    cardId: r.id as string,
    cycleId: r.cycle_id as string,
    candidateId: r.candidate_id as string,
    version: r.version as number,
    status: r.status as string,
    priority: r.priority as string,
    seq: Number(r.seq),
    centreId: r.centre_id as string,
    centreName: r.centre_name as string,
    centreAddress: (r.centre_address as string | null) ?? null,
    districtCode: r.district_code as string,
    shift: r.shift as number,
    seatNo: r.seat_no as number,
    issuedAt: r.issued_at,
    generatedAt: r.generated_at ?? null,
    supersededAt: r.superseded_at ?? null,
    supersededReason: r.superseded_reason ?? null,
    objectKey: r.object_key as string,
    verifyUrl: cardVerifyUrl(r.id, r.version),
    initials: initialsOf(r.full_name),
    applicationNoEnding: String(r.application_no ?? "").slice(-4),
    dateOfBirth: (r.date_of_birth as string | null) ?? null,
    };
  });
}

export const initialsOf = (name: string | null) =>
  (name ?? "").split(/\s+/).filter(Boolean).map((w) => `${w[0]!.toUpperCase()}.`).join(" ");

/** Announce the current state of these cards (admit_card.changed), in the caller's transaction. */
export async function announceCards(tx: PoolClient, cardIds: string[], cause: Cause, clock: Clock) {
  if (cardIds.length === 0) return 0;
  const snaps = await cardSnapshots(tx, `k.id = any($1::uuid[])`, [cardIds]);
  return publishEvents(
    tx,
    snaps.map((s) => ({ type: "admit_card.changed", cycleId: s.cycleId, aggregateId: s.cardId, aggregateVersion: s.version, data: s })),
    cause,
    clock,
  );
}
