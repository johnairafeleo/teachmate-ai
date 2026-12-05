/**
 * Classify a failed database RPC. Permanent ("data") needs an explicit match: the database rejected
 * the extracted TEXT itself. Everything unknown is the infrastructure's problem, never the document's.
 */
export type RpcFailureKind = "data" | "transient" | "unavailable" | "unknown";

/** The value itself can never be stored: bad byte sequence, untranslatable character, too long, check constraint. */
const DATA = new Set(["22021", "22P05", "22001", "23514"]);
const TRANSIENT = new Set(["40001", "40P01", "55P03", "57014", "PGRST000", "PGRST001", "PGRST002", "PGRST003"]);
/** Read-only database, full disk, missing function, configuration: retrying now can't help. */
const UNAVAILABLE = new Set(["25006", "53100", "PGRST202", "42883", "42501", "PGRST301", "PGRST302"]);

export function classifyRpcFailure(error: { code?: string | null } | null, status?: number): RpcFailureKind {
  const code = error?.code ?? "";
  if (DATA.has(code)) return "data";
  if (UNAVAILABLE.has(code) || status === 401 || status === 402 || status === 403) return "unavailable";
  if (TRANSIENT.has(code) || /^(08|53|57P)/.test(code)) return "transient";
  // No answer at all (network failure, aborted request): supabase-js reports status 0 and no code.
  if (code === "" && (status === undefined || status === 0 || status === 408 || status === 429 || status >= 500)) return "transient";
  if (status === 429 || (status !== undefined && status >= 502)) return "transient";
  return "unknown";
}
