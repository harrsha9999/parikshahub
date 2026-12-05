import { createHash } from "node:crypto";
import express, { type Router } from "express";
import { encodeSheet, QUESTIONS } from "@ph/contracts";
import { log } from "@ph/messaging";

/**
 * A district scanning hub simulator. It "scans" answer sheets (generates them from a seed) and uploads them to
 * evaluation exactly like a hub on a poor network would: announce a manifest, ask what is missing, send only that,
 * then mark the batch complete. Fault switches: break the upload after N sheets, upload the same batch again as a
 * different hub, make some sheets illegible (a person must read them) or corrupt (the file is damaged).
 */

/** mulberry32: seeded random numbers, same seed same sequence. */
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const seedOf = (...parts: Array<string | number>) => createHash("sha256").update(parts.join("|")).digest().readUInt32BE(0);
const OPTIONS = ["A", "B", "C", "D"] as const;

/** The question setters' answer key for one shift's paper (what the board publishes as the provisional key). */
export function trueAnswerKey(cycleId: string, shift: number): string {
  const rnd = seeded(seedOf("key", cycleId, shift));
  return Array.from({ length: QUESTIONS }, () => OPTIONS[Math.floor(rnd() * 4)]).join("");
}

/** A candidate's answers: each has an ability; questions are right, wrong, blank, or (rarely) double-marked. */
function candidateResponses(cycleId: string, candidateId: string, shift: number): string {
  const key = trueAnswerKey(cycleId, shift);
  const rnd = seeded(seedOf("answers", cycleId, candidateId, shift));
  const ability = 0.3 + rnd() * 0.55;
  let out = "";
  for (let q = 0; q < QUESTIONS; q++) {
    const r = rnd();
    if (r < 0.004) out += "*";
    else if (r < ability) out += key[q];
    else if (r < ability + (1 - ability) * 0.6) out += OPTIONS.filter((o) => o !== key[q])[Math.floor(rnd() * 3)];
    else out += "-";
  }
  return out;
}

interface ScannedSheet {
  sheetRef: string;
  candidateId: string;
  shift: number;
  bytes: Buffer;
  sha256: string;
  kind: "normal" | "illegible" | "corrupt";
}

interface Batch {
  cycleId: string;
  hubId: string;
  batchId: string;
  sheets: ScannedSheet[];
}

export function hubRouter(evaluationUrl: string): Router {
  const router = express.Router();
  const batches = new Map<string, Batch>();

  router.post("/batches", (req, res) => {
    const body = req.body as {
      cycleId: string;
      hubId: string;
      batchId: string;
      candidates: Array<{ candidateId: string; shift: number }>;
      illegible?: number;
      corrupt?: number;
    };
    const rnd = seeded(seedOf("batch", body.cycleId, body.batchId));
    const n = body.candidates.length;
    // Which sheets are illegible or corrupt: chosen deterministically from the batch id.
    const order = body.candidates.map((_, i) => i).sort((a, b) => seedOf(body.batchId, a) - seedOf(body.batchId, b));
    const illegible = new Set(order.slice(0, body.illegible ?? 0));
    const corrupt = new Set(order.slice(body.illegible ?? 0, (body.illegible ?? 0) + (body.corrupt ?? 0)));
    const scannedAt = new Date(Date.UTC(2027, 1, 20, 12, 0)).toISOString();

    const sheets: ScannedSheet[] = body.candidates.map((c, i) => {
      let bytes = encodeSheet(
        { cycleId: body.cycleId, candidateId: c.candidateId, shift: c.shift, hubId: body.hubId, scannedAt, legible: !illegible.has(i) },
        candidateResponses(body.cycleId, c.candidateId, c.shift),
      );
      if (corrupt.has(i)) {
        // Damaged at the scanner: some bytes flipped. It uploads fine (its hash matches), but cannot be read.
        bytes = Buffer.from(bytes);
        for (let k = 20; k < bytes.length; k += 37) bytes[k] = bytes[k]! ^ Math.floor(rnd() * 255 + 1);
      }
      return {
        sheetRef: `${body.batchId}-${String(i + 1).padStart(5, "0")}`,
        candidateId: c.candidateId,
        shift: c.shift,
        bytes,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        kind: corrupt.has(i) ? "corrupt" : illegible.has(i) ? "illegible" : "normal",
      };
    });
    batches.set(body.batchId, { cycleId: body.cycleId, hubId: body.hubId, batchId: body.batchId, sheets });
    res.status(201).json({ batchId: body.batchId, sheets: n, illegible: illegible.size, corrupt: corrupt.size });
  });

  /**
   * Upload a batch the way a hub does. breakAfter: the network fails after that many sheets (the call reports it).
   * asHubId: upload the same scanned files again as another hub (the "same batch twice" case).
   */
  router.post("/batches/:batchId/upload", async (req, res) => {
    const batch = batches.get(req.params.batchId);
    if (!batch) {
      res.status(404).json({ error: "no such batch" });
      return;
    }
    const { breakAfter, asHubId, asBatchId } = (req.body ?? {}) as { breakAfter?: number; asHubId?: string; asBatchId?: string };
    const hubId = asHubId ?? batch.hubId;
    const batchId = asBatchId ?? batch.batchId;
    const base = `${evaluationUrl}/hubs/${encodeURIComponent(hubId)}/batches/${encodeURIComponent(batchId)}`;

    // 1. Announce the manifest (safe to repeat), and learn which sheets are still missing.
    const manifest = await fetch(base, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        cycleId: batch.cycleId,
        sheets: batch.sheets.map((s) => ({ sheetRef: s.sheetRef, sha256: s.sha256, sizeBytes: s.bytes.length })),
      }),
    });
    if (!manifest.ok) {
      res.status(502).json({ error: `manifest refused: ${manifest.status} ${await manifest.text()}` });
      return;
    }
    const { missing } = (await manifest.json()) as { missing: string[] };
    const toSend = batch.sheets.filter((s) => missing.includes(s.sheetRef));

    // 2. Send only the missing sheets, one by one, until done or the "network" breaks.
    let sent = 0;
    for (const sheet of toSend) {
      if (breakAfter !== undefined && sent >= breakAfter) {
        log.warn({ hubId, batchId, sent, remaining: toSend.length - sent }, "hub sim: upload broke halfway");
        res.json({ hubId, batchId, sent, skippedAlreadyThere: batch.sheets.length - toSend.length, broke: true });
        return;
      }
      const put = await fetch(`${base}/sheets/${encodeURIComponent(sheet.sheetRef)}`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: sheet.bytes,
      });
      if (!put.ok) {
        res.status(502).json({ error: `sheet ${sheet.sheetRef} refused: ${put.status} ${await put.text()}`, sent });
        return;
      }
      sent++;
    }

    // 3. Ask evaluation to close the batch (it refuses if anything is still missing).
    const complete = await fetch(`${base}/complete`, { method: "POST" });
    res.json({
      hubId,
      batchId,
      sent,
      skippedAlreadyThere: batch.sheets.length - toSend.length,
      broke: false,
      complete: complete.ok ? await complete.json() : { error: await complete.text() },
    });
  });

  router.get("/answer-key", (req, res) => {
    res.json({ key: trueAnswerKey(String(req.query.cycleId), Number(req.query.shift)) });
  });

  /** What is really written on each sheet: lets a simulated reviewer "read" the illegible ones. */
  router.get("/batches/:batchId/truth", (req, res) => {
    const batch = batches.get(req.params.batchId);
    if (!batch) {
      res.status(404).json({ error: "no such batch" });
      return;
    }
    res.json(
      batch.sheets.map((s) => ({
        sheetRef: s.sheetRef,
        sha256: s.sha256,
        candidateId: s.candidateId,
        shift: s.shift,
        kind: s.kind,
        responses: candidateResponses(batch.cycleId, s.candidateId, s.shift),
      })),
    );
  });

  return router;
}
