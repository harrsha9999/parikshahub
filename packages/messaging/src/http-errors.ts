/**
 * Errors caused by the request, not by us: answered with 400 and a reason, never "500 internal error".
 *   - a body that is not valid JSON (express.json's parse error, or a body over the size limit)
 *   - a malformed value in the address that Postgres refuses: not a UUID, not a number (codes 22P02, 22003, 22007, 22008)
 */
const BAD_INPUT_PG_CODES = new Set(["22P02", "22003", "22007", "22008"]);

export function requestError(err: unknown): { status: number; body: { error: string } } | null {
  const e = err as { type?: string; status?: number; code?: string } | null;
  if (!e || typeof e !== "object") return null;
  if (e.type === "entity.parse.failed") return { status: 400, body: { error: "the request body is not valid JSON" } };
  if (e.type === "entity.too.large") return { status: 413, body: { error: "the request body is too large" } };
  if (typeof e.code === "string" && BAD_INPUT_PG_CODES.has(e.code)) {
    return { status: 400, body: { error: "a value in the request has the wrong format (for example an id that is not a UUID)" } };
  }
  return null;
}
