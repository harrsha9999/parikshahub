/** Small helpers shared by scenario tests. */
export const URLS = {
  registration: process.env.REGISTRATION_URL ?? "http://127.0.0.1:3001",
  allocation: process.env.ALLOCATION_URL ?? "http://127.0.0.1:3002",
  simulators: process.env.SIMULATORS_URL ?? "http://127.0.0.1:4000",
};
export const ADMIN_DB_URL = process.env.DATABASE_ADMIN_URL ?? "postgres://admin:local-admin-pw@127.0.0.1:55432/postgres";
export const serviceDbUrl = (db: string) => ADMIN_DB_URL.replace(/\/[^/]*$/, `/${db}`);

export async function api<T = any>(
  method: string,
  url: string,
  body?: unknown,
  options: { timeoutMs?: number; contentType?: string } = {},
): Promise<{ status: number; body: T; ms: number }> {
  const started = Date.now();
  const isBuffer = Buffer.isBuffer(body);
  const res = await fetch(url, {
    method,
    headers: { "content-type": options.contentType ?? "application/json" },
    ...(body === undefined ? {} : { body: isBuffer ? (body as Buffer) : JSON.stringify(body) }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    // not JSON (a PDF, plain text): keep the text
  }
  return { status: res.status, body: parsed as T, ms: Date.now() - started };
}

export async function waitFor<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ok(last)) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for: ${what} (last: ${JSON.stringify(last)?.slice(0, 300)})`);
}

/** Set up a cycle in allocation with seeded centres and candidates, allocate it, return the run. */
export async function allocatedCycle(cycleId: string, candidates: number, seed = 11) {
  const A = URLS.allocation;
  await api("POST", `${A}/cycles/${cycleId}/centres/generate`, { seed, centres: 12, districts: 4 });
  if (candidates > 0) await api("POST", `${A}/cycles/${cycleId}/candidates/generate`, { seed, count: candidates, districts: 4 });
  const { body } = await api("POST", `${A}/cycles/${cycleId}/allocation-runs`);
  return waitFor(
    () => api("GET", `${A}/allocation-runs/${body.runId}`).then((r) => r.body),
    (run: any) => run.status === "completed" || run.status === "failed",
    "allocation run",
    300_000,
  );
}

export type ProgressRow = { priority: string; status: string; cards: number; last_generated_at: string };
export const cardCounts = (rows: ProgressRow[], priority?: string) => {
  const pick = (status: string) =>
    rows.filter((r) => r.status === status && (!priority || r.priority === priority)).reduce((n, r) => n + r.cards, 0);
  return { queued: pick("queued"), generated: pick("generated"), superseded: pick("superseded") };
};

/** A valid tiny PNG (solid colour), built by hand: signature, IHDR, IDAT (zlib), IEND, each with a CRC32. */
export async function solidPng(width: number, height: number, rgb: [number, number, number]): Promise<Buffer> {
  const { deflateSync, crc32 } = await import("node:zlib");
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])) >>> 0);
    return Buffer.concat([len, Buffer.from(type), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Staff approve every open fee-waiver claim of an exam (waivers are claims until verified). */
export async function approveWaivers(cycleId: string) {
  const reg = process.env.REGISTRATION_URL ?? "http://127.0.0.1:3001";
  const r = await api("POST", `${reg}/cycles/${cycleId}/waiver-claims/decide`, { decision: "approved", decidedBy: "scenario test", all: true });
  if (r.status !== 200) throw new Error(`approving waivers answered ${r.status}`);
  return r.body.decided as number;
}
