import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { inTransaction, publishEvent, type Cause } from "@ph/messaging";
import type { Storage } from "@ph/storage";
import { clockFor, Conflict, NotFound } from "./cycles.js";

const MAX_BYTES = 300 * 1024;

/** JPEG starts with FF D8 FF; PNG with 89 50 4E 47. Anything else is refused. */
export function photoType(bytes: Buffer): "image/jpeg" | "image/png" | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x89504e47) return "image/png";
  return null;
}

/**
 * Store a new photo version and announce it. The file goes to object storage first under a new key (never
 * overwriting the old photo), then the database row and the event commit together. If we crash in between, the
 * new file is simply unused; the old photo stays current. Admit cards built from an older photo are then reissued.
 */
export async function updatePhoto(pool: Pool, photos: Storage, applicantId: string, bytes: Buffer, cause: Cause) {
  if (bytes.length === 0 || bytes.length > MAX_BYTES) throw new Conflict(`photo must be 1 byte to ${MAX_BYTES} bytes`);
  const contentType = photoType(bytes);
  if (!contentType) throw new Conflict("photo must be a JPEG or PNG image");

  const current = await pool.query<{ photo_version: number; cycle_id: string }>(
    `select photo_version, cycle_id from applicants where id = $1`,
    [applicantId],
  );
  if (!current.rows[0]) throw new NotFound("no such applicant");
  const nextVersion = current.rows[0].photo_version + 1;
  const key = `photos/${applicantId}/v${nextVersion}`;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await photos.put(key, bytes, contentType, { sha256 });

  return inTransaction(pool, async (tx) => {
    const { rows } = await tx.query<{ version: number; cycle_id: string; photo_version: number }>(
      `update applicants set photo_version = $2, photo_key = $3, version = version + 1
        where id = $1 and photo_version = $2 - 1
        returning version, cycle_id, photo_version`,
      [applicantId, nextVersion, key],
    );
    // Someone else uploaded at the same moment: theirs won; ask the caller to try again.
    if (!rows[0]) throw new Conflict("photo changed concurrently; please retry");
    const clock = await clockFor(tx, rows[0].cycle_id);
    await publishEvent(
      tx,
      {
        type: "applicant.photo_updated",
        cycleId: rows[0].cycle_id,
        aggregateId: applicantId,
        aggregateVersion: rows[0].version,
        data: { applicantId, photoVersion: nextVersion, photoKey: key, sha256 },
      },
      cause,
      clock,
    );
    return { applicantId, photoVersion: nextVersion };
  });
}
