import { crc32 } from "node:zlib";

/**
 * The simulated answer sheet scan format, shared by the scanning hub simulator (writer) and evaluation (reader).
 *
 * HONEST NOTE: a real system runs optical mark recognition on a scanned image. We simulate that step: the "image" is
 * this small binary file carrying the bubbles directly. Everything around it (uploads, hashes, queues, retries,
 * review, scoring) is real. A sheet the machine cannot read is marked illegible (a person must read it); a corrupt
 * file fails its checksum.
 *
 *   "PHSHEET1"            8 bytes   format marker
 *   header length         4 bytes   big-endian
 *   header                JSON      cycleId, candidateId, shift, hubId, scannedAt, legible
 *   responses           150 bytes   A-D, "-" blank, "*" more than one bubble
 *   CRC32                 4 bytes   of everything above
 */
export const SHEET_MAGIC = "PHSHEET1";
export const QUESTIONS = 150;

export interface SheetHeader {
  cycleId: string;
  candidateId: string;
  shift: number;
  hubId: string;
  scannedAt: string;
  /** False: the bubbles are too faint or smudged for the machine; a person must read the sheet. */
  legible: boolean;
}

export type DecodedSheet =
  | { ok: true; header: SheetHeader; responses: string }
  | { ok: false; problem: string };

export function encodeSheet(header: SheetHeader, responses: string): Buffer {
  if (responses.length !== QUESTIONS || !/^[ABCD*-]+$/.test(responses)) throw new Error("responses must be 150 of A-D, -, *");
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(json.length);
  const body = Buffer.concat([Buffer.from(SHEET_MAGIC, "ascii"), len, json, Buffer.from(responses, "ascii")]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([body, crc]);
}

/** Never throws: anything wrong with the bytes is reported as a problem (the sheet is then quarantined). */
export function decodeSheet(bytes: Buffer): DecodedSheet {
  try {
    if (bytes.length < 8 + 4 + 2 + QUESTIONS + 4) return { ok: false, problem: "file too short" };
    if (bytes.subarray(0, 8).toString("ascii") !== SHEET_MAGIC) return { ok: false, problem: "not a sheet scan (bad marker)" };
    const body = bytes.subarray(0, bytes.length - 4);
    if ((crc32(body) >>> 0) !== bytes.readUInt32BE(bytes.length - 4)) return { ok: false, problem: "checksum mismatch (corrupt file)" };
    const len = bytes.readUInt32BE(8);
    if (12 + len + QUESTIONS !== body.length) return { ok: false, problem: "inconsistent lengths" };
    const header = JSON.parse(bytes.subarray(12, 12 + len).toString("utf8")) as SheetHeader;
    const responses = bytes.subarray(12 + len, 12 + len + QUESTIONS).toString("ascii");
    if (!/^[ABCD*-]{150}$/.test(responses)) return { ok: false, problem: "invalid response characters" };
    if (!header.candidateId || ![1, 2, 3].includes(header.shift)) return { ok: false, problem: "header missing candidate or shift" };
    return { ok: true, header, responses };
  } catch (err) {
    return { ok: false, problem: `unreadable file: ${(err as Error).message}` };
  }
}
