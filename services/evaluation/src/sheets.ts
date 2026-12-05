import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Clock } from "@ph/clock";
import { decodeSheet } from "@ph/contracts";
import { inTransaction, log, publishEvent, sendJob, type Cause } from "@ph/messaging";
import type { Storage } from "@ph/storage";
import { QUEUES } from "./config.js";
import { requireRenormalisation } from "./normalisation.js";
import { queueScoring } from "./scoring.js";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface ManifestLine {
  sheetRef: string;
  sha256: string;
  sizeBytes: number;
}

/**
 * A hub announces a batch: the list of sheets it will send, each with its SHA-256. Safe to repeat (a hub that
 * reconnects sends it again). Returns the sheets still missing. Sheets whose bytes we already hold (the same batch
 * sent by another hub, or earlier) are marked received at once: no need to send them again.
 */
export async function announceBatch(pool: Pool, hubId: string, batchId: string, cycleId: string, lines: ManifestLine[], clock: Clock) {
  return inTransaction(pool, async (tx) => {
    const now = clock.now();
    await tx.query(
      `insert into upload_batches (hub_id, batch_id, cycle_id, sheets_expected, status, created_at)
       values ($1, $2, $3, $4, 'open', $5) on conflict do nothing`,
      [hubId, batchId, cycleId, lines.length, now],
    );
    const batch = await tx.query<{ cycle_id: string; sheets_expected: number }>(
      `select cycle_id, sheets_expected from upload_batches where hub_id = $1 and batch_id = $2 for update`,
      [hubId, batchId],
    );
    if (batch.rows[0]!.cycle_id !== cycleId || batch.rows[0]!.sheets_expected !== lines.length) {
      throw new HttpError(409, "this batch id was already announced with a different manifest");
    }
    await tx.query(
      `insert into batch_items (hub_id, batch_id, sheet_ref, sha256, size_bytes)
       select $1, $2, r, s, z from unnest($3::text[], $4::text[], $5::int[]) as t(r, s, z)
       on conflict do nothing`,
      [hubId, batchId, lines.map((l) => l.sheetRef), lines.map((l) => l.sha256.toLowerCase()), lines.map((l) => l.sizeBytes)],
    );
    const changed = await tx.query(
      `select i.sheet_ref from batch_items i
         join unnest($3::text[], $4::text[]) as t(r, s) on t.r = i.sheet_ref
        where i.hub_id = $1 and i.batch_id = $2 and i.sha256 <> lower(t.s)`,
      [hubId, batchId, lines.map((l) => l.sheetRef), lines.map((l) => l.sha256)],
    );
    if (changed.rowCount) throw new HttpError(409, "a sheet in this batch was announced with a different hash");

    // Content we already have needs no upload: record this as another receipt of the same sheet.
    const dup = await tx.query(
      `update batch_items i set received_at = $3, outcome = 'duplicate'
        where i.hub_id = $1 and i.batch_id = $2 and i.received_at is null
          and exists (select 1 from sheets s where s.sha256 = i.sha256)`,
      [hubId, batchId, now],
    );
    if (dup.rowCount) {
      await tx.query(
        `insert into cycle_counters (cycle_id, duplicate_receipts) values ($1, $2)
         on conflict (cycle_id) do update set duplicate_receipts = cycle_counters.duplicate_receipts + $2`,
        [cycleId, dup.rowCount],
      );
    }
    const missing = await tx.query<{ sheet_ref: string }>(
      `select sheet_ref from batch_items where hub_id = $1 and batch_id = $2 and received_at is null order by sheet_ref`,
      [hubId, batchId],
    );
    return { missing: missing.rows.map((r) => r.sheet_ref), alreadyHeld: dup.rowCount ?? 0 };
  });
}

/**
 * Receive one sheet's bytes. The SHA-256 must match the manifest (else the transfer was damaged: 422, send again).
 * The file is stored under its hash, then the sheet row is created only if those bytes are new. However many times
 * the same sheet arrives, there is one sheet, ingested once.
 */
export async function receiveSheet(
  pool: Pool,
  storage: Storage,
  hubId: string,
  batchId: string,
  sheetRef: string,
  bytes: Buffer,
  cause: Cause,
  clock: Clock,
) {
  const item = await pool.query<{ sha256: string; received_at: Date | null; cycle_id: string }>(
    `select i.sha256, i.received_at, b.cycle_id from batch_items i
       join upload_batches b on b.hub_id = i.hub_id and b.batch_id = i.batch_id
      where i.hub_id = $1 and i.batch_id = $2 and i.sheet_ref = $3`,
    [hubId, batchId, sheetRef],
  );
  const line = item.rows[0];
  if (!line) throw new HttpError(404, "this sheet is not in the batch's manifest");
  if (line.received_at) return { outcome: "already received" as const };

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== line.sha256) {
    throw new HttpError(422, "the bytes do not match the manifest hash; the transfer was damaged, send it again");
  }
  const objectKey = `sheets/${line.cycle_id}/${sha256}`;
  await storage.put(objectKey, bytes, "application/x-ph-sheet");

  return inTransaction(pool, async (tx) => {
    const now = clock.now();
    const created = await tx.query<{ id: string }>(
      `insert into sheets (id, cycle_id, sha256, object_key, size_bytes, first_hub_id, received_at, status)
       values ($1, $2, $3, $4, $5, $6, $7, 'received')
       on conflict (sha256) do nothing
       returning id`,
      [randomUUID(), line.cycle_id, sha256, objectKey, bytes.length, hubId, now],
    );
    const isNew = Boolean(created.rows[0]);
    if (isNew) {
      await sendJob(
        tx,
        QUEUES.ingest,
        { type: "evaluation.ingest_sheet", cycleId: line.cycle_id, aggregateId: created.rows[0]!.id, data: { sheetId: created.rows[0]!.id } },
        cause,
        clock,
      );
    }
    await tx.query(
      `update batch_items set received_at = $4, outcome = $5 where hub_id = $1 and batch_id = $2 and sheet_ref = $3 and received_at is null`,
      [hubId, batchId, sheetRef, now, isNew ? "new" : "duplicate"],
    );
    await tx.query(
      `insert into cycle_counters (cycle_id, sheets_received, duplicate_receipts) values ($1, $2, $3)
       on conflict (cycle_id) do update set sheets_received = cycle_counters.sheets_received + $2,
                                            duplicate_receipts = cycle_counters.duplicate_receipts + $3`,
      [line.cycle_id, isNew ? 1 : 0, isNew ? 0 : 1],
    );
    return { outcome: isNew ? ("new sheet" as const) : ("duplicate of a sheet already held" as const) };
  });
}

export async function completeBatch(pool: Pool, hubId: string, batchId: string, clock: Clock) {
  const missing = await pool.query<{ sheet_ref: string }>(
    `select sheet_ref from batch_items where hub_id = $1 and batch_id = $2 and received_at is null`,
    [hubId, batchId],
  );
  if (missing.rowCount) {
    throw new HttpError(409, "the batch still has missing sheets", { missing: missing.rows.map((r) => r.sheet_ref) });
  }
  const { rowCount } = await pool.query(
    `update upload_batches set status = 'complete', completed_at = $3 where hub_id = $1 and batch_id = $2 and status = 'open'`,
    [hubId, batchId, clock.now()],
  );
  return { complete: true, justCompleted: Boolean(rowCount) };
}

/**
 * Ingest worker: read one received sheet. Inside the worker's transaction.
 *   corrupt or foreign file  -> quarantined, an error is logged and a sheet.quarantined alert event is announced
 *   machine cannot read it   -> needs_review: goes to the people's review queue
 *   readable                 -> read, then attendance and duplicate checks, then queued for scoring
 */
export async function ingestSheet(tx: PoolClient, storage: Storage, sheetId: string, cause: Cause, clock: Clock) {
  const { rows } = await tx.query<{ id: string; cycle_id: string; status: string; object_key: string; sha256: string; first_hub_id: string }>(
    `select id, cycle_id, status, object_key, sha256, first_hub_id from sheets where id = $1 for update`,
    [sheetId],
  );
  const sheet = rows[0];
  if (!sheet || sheet.status !== "received") return "skipped";

  const bytes = await storage.get(sheet.object_key);
  const decoded = decodeSheet(bytes);
  const problem = !decoded.ok
    ? decoded.problem
    : decoded.header.cycleId !== sheet.cycle_id
      ? `sheet belongs to cycle ${decoded.header.cycleId}`
      : null;

  if (problem || !decoded.ok) {
    await tx.query(`update sheets set status = 'quarantined', problem = $2, read_at = $3 where id = $1`, [sheetId, problem, clock.now()]);
    await publishEvent(
      tx,
      {
        type: "sheet.quarantined",
        cycleId: sheet.cycle_id,
        aggregateId: sheetId,
        data: { sheetId, sha256: sheet.sha256, hubId: sheet.first_hub_id, problem },
      },
      cause,
      clock,
    );
    log.error({ sheetId, hubId: sheet.first_hub_id, problem }, "ALERT: answer sheet quarantined; it will not be scored until a person resolves it");
    return "quarantined";
  }

  const { header, responses } = decoded;
  // An illegible sheet tells us whose it is (the printed roll number is readable) but not the bubbles:
  // those come from the person who reviews it.
  await tx.query(
    `update sheets set candidate_id = $2, shift = $3, responses = $4, read_at = $5 where id = $1`,
    [sheetId, header.candidateId, header.shift, header.legible ? responses : null, clock.now()],
  );
  return settleSheet(tx, sheetId, header.legible ? "machine" : null, cause, clock);
}

/**
 * Decide a sheet's state once its answers are known (machine read), or route it to review (readBy = null).
 * Order of checks: another sheet already counted for this candidate and shift -> conflict; marked absent ->
 * flagged_absent; illegible -> needs_review; otherwise read and queued for scoring.
 */
export async function settleSheet(tx: PoolClient, sheetId: string, readBy: "machine" | "human" | null, cause: Cause, clock: Clock) {
  const { rows } = await tx.query<{ cycle_id: string; candidate_id: string; shift: number }>(
    `select cycle_id, candidate_id, shift from sheets where id = $1`,
    [sheetId],
  );
  const s = rows[0]!;
  const other = await tx.query(
    `select id from sheets where cycle_id = $1 and candidate_id = $2 and shift = $3 and id <> $4
        and status in ('read', 'needs_review', 'flagged_absent')
      for update`,
    [s.cycle_id, s.candidate_id, s.shift, sheetId],
  );
  if (other.rowCount) {
    await tx.query(`update sheets set status = 'conflict', problem = 'another sheet is already counted for this candidate and shift' where id = $1`, [sheetId]);
    log.warn({ sheetId, candidateId: s.candidate_id }, "second, different sheet for the same candidate and shift: marked conflict for review");
    return "conflict";
  }
  const att = await tx.query<{ status: string }>(
    `select status from attendance where cycle_id = $1 and candidate_id = $2 and shift = $3`,
    [s.cycle_id, s.candidate_id, s.shift],
  );
  if (att.rows[0]?.status === "absent") {
    await tx.query(`update sheets set status = 'flagged_absent', problem = 'candidate marked absent' where id = $1`, [sheetId]);
    log.warn({ sheetId, candidateId: s.candidate_id }, "sheet for a candidate marked absent: flagged, not scored");
    return "flagged_absent";
  }
  if (readBy === null) {
    await tx.query(`update sheets set status = 'needs_review' where id = $1`, [sheetId]);
    await tx.query(
      `insert into review_tasks (sheet_id, cycle_id, status, created_at) values ($1, $2, 'open', $3) on conflict do nothing`,
      [sheetId, s.cycle_id, clock.now()],
    );
    return "needs_review";
  }
  await tx.query(`update sheets set status = 'read', read_by = $2 where id = $1`, [sheetId, readBy]);
  await queueScoring(tx, s.cycle_id, sheetId, cause, clock);
  // A sheet counted after normalisation changes its shift's statistics: the revision must be normalised again.
  await requireRenormalisation(tx, s.cycle_id, clock);
  return "read";
}
