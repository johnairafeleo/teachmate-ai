/**
 * Test-only diagnostics: which operation failed, how, and what state it left behind. Records
 * operation names, attempt numbers, HTTP status, SQLSTATE and timings only: never headers, keys,
 * request or response bodies, file contents, paths, ids of people, or e-mail addresses.
 */
export type TraceEntry = { operation: string; attempt: number; status: number | null; sqlstate: string | null; ms: number; failure: string | null };
export type LogEvent = { event: string; fields: Record<string, unknown> };

/** Names one Supabase request without any identifier in it. */
export function operationName(url: string, method: string): string {
  const path = new URL(url).pathname;
  const rpc = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(path);
  if (rpc) return `rpc ${rpc[1]}`;
  const table = /\/rest\/v1\/([a-z_]+)$/.exec(path);
  if (table) return `${method === "GET" ? "read" : method.toLowerCase()} ${table[1]}`;
  if (path.includes("/storage/v1/object/info/")) return "storage exists";
  if (path.includes("/storage/v1/object/list/")) return "storage list";
  if (path.includes("/storage/v1/object")) return { GET: "storage download", DELETE: "storage remove", POST: "storage upload" }[method] ?? `storage ${method}`;
  if (path.includes("/auth/v1/")) return "auth";
  return "other";
}

/** A fetch that records every request. A download's body is followed to its end, where slow networks fail. */
export function tracedFetch(trace: TraceEntry[], inner: typeof fetch = fetch): typeof fetch {
  const counts = new Map<string, number>();
  return async (input, init) => {
    const operation = operationName(input instanceof Request ? input.url : String(input), (init?.method ?? "GET").toUpperCase());
    const attempt = (counts.get(operation) ?? 0) + 1;
    counts.set(operation, attempt);
    const entry: TraceEntry = { operation, attempt, status: null, sqlstate: null, ms: 0, failure: null };
    trace.push(entry);
    const started = Date.now();
    try {
      const response = await inner(input, init);
      entry.status = response.status;
      entry.ms = Date.now() - started;
      if (!response.ok) {
        const body: unknown = await response.clone().json().catch(() => null);
        const code = body && typeof body === "object" && "code" in body ? String((body as { code: unknown }).code) : "";
        entry.sqlstate = /^[A-Z0-9]{5}$|^PGRST\d+$|^NoSuchKey$/.test(code) ? code : null;
      }
      if (operation !== "storage download" || !response.ok || !response.body) return response;
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();
            entry.ms = Date.now() - started;
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
          } catch (error) {
            entry.ms = Date.now() - started;
            entry.failure = `body: ${error instanceof Error ? error.name : "error"}`;
            controller.error(error);
          }
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return new Response(body, { status: response.status, headers: response.headers });
    } catch (error) {
      entry.ms = Date.now() - started;
      entry.failure = error instanceof Error ? error.name : "error";
      throw error;
    }
  };
}

export type Outcome =
  | "success"
  | "permanent_extraction_failure"
  | "retryable_infrastructure_failure"
  | "failed_handback"
  | "ambiguous_database_outcome"
  | "cleanup_pending"
  | "deleting"
  | "unexplained";

type ResultLike = { ok: true; data: { status: string; error?: { code: string; retryable: boolean }; cleanupPending?: boolean } } | { ok: false; error: { code: string; retryable: boolean } };

/** Names what happened. INTERNAL_ERROR is never a success: it is a failed hand-back, an ambiguous outcome, or unexplained. */
export function classifyOutcome(result: ResultLike, events: readonly LogEvent[]): Outcome {
  const seen = (name: string) => events.some((e) => e.event === name);
  if (!result.ok) {
    if (seen("document.handback_not_recorded") || seen("document.fail_not_recorded")) return "failed_handback";
    if (seen("document.handback_unconfirmed") || seen("document.fail_unconfirmed") || seen("document.read_failed")) return "ambiguous_database_outcome";
    return result.error.code === "NOT_FOUND" ? "deleting" : "unexplained";
  }
  const { status, error, cleanupPending } = result.data;
  if (status === "ready") return "success";
  if (status === "deleting") return "deleting";
  if (status === "failed") return cleanupPending ? "cleanup_pending" : "permanent_extraction_failure";
  return error?.retryable ? "retryable_infrastructure_failure" : "unexplained";
}

export type Diagnosis = {
  outcome: Outcome;
  code: string | null;
  finalStatus: string | null;
  databaseConfirmed: boolean;
  fileExists: boolean | null;
  events: string[];
  requests: string[];
};

export function formatDiagnosis(d: Diagnosis): string {
  return `outcome ${d.outcome} (${d.code ?? "no code"}); final status ${d.finalStatus ?? "unknown"}; database ${d.databaseConfirmed ? "confirmed" : "NOT confirmed"}; file ${d.fileExists === null ? "unknown" : d.fileExists ? "exists" : "gone"}\n    ${[...d.requests, ...d.events].join("\n    ")}`;
}

export const formatTrace = (t: TraceEntry) => `${t.operation} #${t.attempt}: ${t.failure ?? t.status}${t.sqlstate ? ` ${t.sqlstate}` : ""} (${t.ms} ms)`;

const SAFE_FIELDS = ["operation", "attempt", "kind", "status", "sqlstate", "code", "plan", "reason", "cause", "outcome", "retryAfterSeconds", "recovered", "error", "leftMs", "cpuRatio", "wallMs"];
export const formatEvent = (e: LogEvent) => `log ${e.event} ${JSON.stringify(Object.fromEntries(SAFE_FIELDS.filter((k) => e.fields[k] !== undefined && e.fields[k] !== null).map((k) => [k, e.fields[k]])))}`;
