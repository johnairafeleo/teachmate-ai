// Server-only: importing this from a Client Component is a build error. Node tests resolve the
// `react-server` export condition (npm run test:integration), which maps it to an empty module.
import "server-only";

import { randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { ExtractionError, type WorkerMetrics } from "../../documents/errors.ts";
import { acquireExtractionSlot, extractDocumentIsolated, hasMemoryForExtraction, MemoryPressureError, WORKER_LIMITS, type ExtractionSlot, type MemoryLimits } from "../../documents/isolated-extract.ts";
import { EXTRACTION_LIMITS, SUPPORTED_MIME_TYPES } from "../../documents/limits.ts";
import { mapDatabaseError, safeError, storedErrorToSafe, type DocumentErrorCode, type SafeError } from "./errors.ts";
import { classifyRpcFailure } from "./rpc-errors.ts";
import { createDraftInputSchema, documentIdSchema, issueFields, presentationIdSchema } from "./schemas.ts";
import { classifyStorageError, storageErrorTag } from "./storage-errors.ts";

/**
 * Document service core: draft creation, upload verification + extraction, status reads.
 *
 * Callers pass an explicit context; the server-only wrapper (./index.ts) builds it from the
 * request's verified identity. Nothing here reads identity from input.
 *
 *  - `userId` comes from requireVerifiedUser() (Auth server round trip), never from the client.
 *  - `db` is the request's user-scoped client (publishable key + session; RLS applies). All owner
 *    reads and Storage downloads go through it, so a document the user doesn't own is invisible.
 *  - `admin` (secret key) is used only for svc_* RPCs and Storage deletion, always scoped to
 *    `userId` and only after `db` has proven ownership of the row.
 *
 * Status flow (DB-enforced): pending_upload → uploaded → processing → ready | failed, and back
 * processing → uploaded whenever the SERVER was the problem (never a permanent failure).
 *
 * Attempts (migration 0900): the app creates the attempt token and claims with the
 * processing_epoch it read. Claim BEFORE download, so only one request per document downloads and
 * extracts, and every later problem can hand the exact attempt back:
 *  - svc_claim_document_attempt is idempotent per token (a lost reply is resolved by asking again
 *    or by svc_return_document_attempt, which also cancels a claim that has not landed yet);
 *  - svc_save_document_attempt is idempotent per token and never replaces an extract;
 *  - svc_return_document_attempt: 'infrastructure' (15 … 300 s) or 'worker_lost' (third: 6 h);
 *  - svc_release_document_processing: shared memory pressure (third: 6 h);
 *  - svc_fail_document_attempt: only for problems of the DOCUMENT itself.
 * The cooldown (retry_after) is checked by the database inside the claim. Presentation deletion
 * marks every document `deleting`, after which all of these are refused.
 * This code never calls the legacy svc_start_document_processing, svc_save_document_extract or
 * svc_fail_document (kept only for old app instances).
 *
 * Extraction runs in an isolated worker thread (../../documents/isolated-extract.ts): hard
 * deadline, heap limits, a process RSS watchdog, one worker per process.
 *
 * Time budget (PROCESSING_BUDGET): one processDocument call, auth included, ends well inside the
 * route's maxDuration (60 s); see the constant for the arithmetic.
 */

export const SOURCE_BUCKET = "source-materials";

export type LogFields = Record<string, string | number | boolean | null | undefined>;

export type ReadContext = {
  userId: string;
  db: SupabaseClient;
  log?: (event: string, fields: LogFields) => void;
};

export type ServiceContext = ReadContext & {
  admin: SupabaseClient;
  /**
   * Absolute time (ms since epoch) by which processDocument must have finished its work. Set at
   * the start of the request (before the auth round trip) by ./index.ts; otherwise
   * PROCESSING_BUDGET.totalMs from the call.
   */
  deadlineAt?: number;
  /** Test hooks; production uses the defaults. */
  options?: {
    downloadAttempts?: number;
    retryDelayMs?: number;
    extractionDeadlineMs?: number;
    /** How long to wait for a free extraction worker before answering SERVER_BUSY (default 10 s). */
    slotWaitMs?: number;
    /** Tests only: a fault-injection worker. */
    workerUrl?: URL;
    /** Attempts of one failure/return/release RPC before a fresh read decides (default PROCESSING_BUDGET.recordAttempts). */
    failRecordAttempts?: number;
    /** A row left in `processing` longer than this is treated as abandoned (default 120 s). */
    staleProcessingMs?: number;
    /** Total budget when ctx.deadlineAt is not given (default PROCESSING_BUDGET.totalMs). */
    processingBudgetMs?: number;
    /** Tests only: other memory ceilings or a fake RSS reader. */
    memory?: MemoryLimits;
  };
};

export type ServiceResult<T> = { ok: true; data: T } | { ok: false; error: SafeError };

export type DocumentStatus = "pending_upload" | "uploaded" | "processing" | "ready" | "failed" | "deleting";

export type UploadTarget = {
  documentId: string;
  fileName: string;
  fileType: "pdf" | "docx";
  /** Upload with `file.slice(0, file.size, contentType)`; storage-js ignores the contentType option for Blobs. */
  contentType: string;
  storagePath: string;
  declaredSize: number;
  maxBytes: number;
};

export type DraftResult = { presentationId: string; bucket: typeof SOURCE_BUCKET; uploads: UploadTarget[] };

export type ExtractSummary = { charCount: number; pageCount: number | null; isTruncated: boolean };

export type ProcessResult = {
  documentId: string;
  status: DocumentStatus;
  /** Present when the document failed, or when the caller should try again later. */
  error?: SafeError;
  extract?: ExtractSummary;
  /** True when a failed document's object could not be deleted yet (retried on the next call). */
  cleanupPending?: boolean;
  /** The database will not allow another attempt before this many seconds. */
  retryAfterSeconds?: number;
};

const ok = <T>(data: T): ServiceResult<T> => ({ ok: true, data });
const fail = <T>(code: DocumentErrorCode, fields?: string[]): ServiceResult<T> => ({ ok: false, error: safeError(code, fields) });

function log(ctx: ReadContext, event: string, fields: LogFields) {
  if (ctx.log) ctx.log(event, fields);
  else console.error(`[documents] ${event} ${JSON.stringify(fields)}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Time budget for one processDocument request. The routes that call it set maxDuration = 60.
 *
 *  - Everything before the end of extraction must finish by deadline - finalizeReserveMs, so
 *    saving the result (or recording a failure) always has time left.
 *  - A document is CLAIMED only when the full extraction deadline (minExtractionMs = 20 s) plus
 *    time for the claim and a download is still available.
 *  - Extraction starts only with the full deadline left; a slow claim or download hands the
 *    attempt back (infrastructure cooldown) instead.
 *  - The save is retried until saveStopMs before the deadline; the rest is for the hand-back.
 *  - Recording an outcome (hand-back, memory release, failure) is retried with exponential backoff
 *    for up to recordWindowMs, always with the same token and epoch, and never past the deadline.
 *    The worker slot is released first, so a slow hand-back doesn't block other documents.
 *  - Every Supabase request that accepts an AbortSignal (PostgREST/RPC, Storage download) gets
 *    one that fires at min(requestTimeoutMs, time left) and aborts the real fetch (no
 *    Promise.race). Storage exists()/remove() take no signal: they are skipped when no time is
 *    left, and bounded by the clients' own fetch timeout (../../supabase/fetch-timeout.ts).
 *  - Worst case: totalMs (45 s) + one request without a signal (10 s) = 55 s < 60 s.
 *  - A request killed anyway leaves the row `processing`; DEFAULT_STALE_PROCESSING_MS (120 s,
 *    longer than maxDuration) lets the next call or the maintenance job record it as failed.
 */
export const PROCESSING_BUDGET = {
  totalMs: 45_000,
  finalizeReserveMs: 10_000,
  /** Full extraction deadline that must still be available before a claim. */
  minExtractionMs: 20_000,
  /** Extra time for the claim RPC itself (measured 120-390 ms against the hosted project). */
  claimReserveMs: 2_000,
  /** Least time a download must get after the claim. */
  downloadReserveMs: 3_000,
  claimTimeoutMs: 3_000,
  saveTimeoutMs: 3_000,
  saveStopMs: 5_000,
  /** Hand-back / failure recording: spread over a longer interruption, but never past the deadline. */
  recordWindowMs: 15_000,
  recordAttempts: 6,
  recordMaxDelayMs: 4_000,
  /** Kept at the end for the fresh read that decides an unclear outcome. */
  confirmReserveMs: 2_500,
  requestTimeoutMs: 10_000,
} as const;

type Budget = { deadlineAt: number };

const timeLeft = (budget: Budget, reserveMs = 0) => budget.deadlineAt - reserveMs - Date.now();

/** An AbortSignal for one Supabase request: fires at min(requestTimeoutMs, time left). */
function requestSignal(budget: Budget, reserveMs = 0, maxMs: number = PROCESSING_BUDGET.requestTimeoutMs): AbortSignal {
  return AbortSignal.timeout(Math.max(1, Math.min(maxMs, timeLeft(budget, reserveMs))));
}

// ------------------------------------------------------------------ draft creation

const draftRowSchema = z.object({
  out_document_id: z.uuid(),
  out_storage_path: z.string().min(1).max(300),
  out_original_filename: z.string(),
  out_file_type: z.enum(["pdf", "docx"]),
  out_file_size: z.coerce.number().int().positive(),
});

export async function createMaterialsDraft(ctx: ServiceContext, rawInput: unknown): Promise<ServiceResult<DraftResult>> {
  const parsed = createDraftInputSchema.safeParse(rawInput);
  if (!parsed.success) return fail("INVALID_INPUT", issueFields(parsed.error));
  const input = parsed.data;

  const { data, error } = await ctx.db.rpc("create_materials_draft", {
    p_title: input.title,
    p_grade_level: input.grade,
    p_subject: input.subject,
    p_language: input.language,
    p_theme: input.theme,
    p_slide_count: input.slideCount,
    p_files: input.files.map((file) => ({ name: file.name, type: file.kind, size: file.size })),
  });
  if (error) {
    const code = mapDatabaseError(error);
    if (code === "INTERNAL_ERROR") log(ctx, "draft.rpc_failed", { sqlstate: error.code ?? null });
    return fail(code);
  }

  const rows = z.array(draftRowSchema).safeParse(data);
  if (!rows.success || rows.data.length !== input.files.length) {
    log(ctx, "draft.unexpected_rows", { count: Array.isArray(data) ? data.length : null });
    return fail("INTERNAL_ERROR");
  }

  // create_materials_draft returns document rows only; read the presentation id back through RLS.
  const first = rows.data[0];
  const { data: link, error: linkError } = await ctx.db
    .from("source_documents")
    .select("presentation_id")
    .eq("id", first.out_document_id)
    .maybeSingle();
  const presentationId = presentationIdSchema.safeParse(link?.presentation_id);
  if (linkError || !presentationId.success) {
    log(ctx, "draft.presentation_lookup_failed", { sqlstate: linkError?.code ?? null });
    return fail("INTERNAL_ERROR");
  }

  const prefix = `${ctx.userId}/${presentationId.data}/`;
  if (!rows.data.every((row) => row.out_storage_path === `${prefix}${row.out_document_id}.${row.out_file_type}`)) {
    // The session's user and the verified user disagree, or the path format changed: refuse.
    log(ctx, "draft.path_mismatch", { presentationId: presentationId.data });
    return fail("INTERNAL_ERROR");
  }

  return ok({
    presentationId: presentationId.data,
    bucket: SOURCE_BUCKET,
    uploads: rows.data.map((row, index) => ({
      documentId: row.out_document_id,
      fileName: row.out_original_filename,
      fileType: row.out_file_type,
      contentType: input.files[index].contentType,
      storagePath: row.out_storage_path,
      declaredSize: row.out_file_size,
      maxBytes: EXTRACTION_LIMITS.maxInputBytes,
    })),
  });
}

// ------------------------------------------------------------------ processing

const documentRowSchema = z.object({
  id: z.uuid(),
  user_id: z.uuid(),
  presentation_id: z.uuid(),
  file_type: z.enum(["pdf", "docx"]),
  file_size: z.coerce.number().int().nonnegative(),
  storage_path: z.string().min(1),
  processing_status: z.enum(["pending_upload", "uploaded", "processing", "ready", "failed", "deleting"]),
  processing_error: z.string().nullable(),
  processing_attempt: z.uuid().nullable(),
  memory_release_count: z.coerce.number().int().min(0).max(2),
  processing_epoch: z.coerce.number().int().min(0),
  retry_after: z.string().nullable(),
  updated_at: z.string(),
});
type DocumentRow = z.infer<typeof documentRowSchema>;

const claimReplySchema = z.array(z.object({ outcome: z.enum(["claimed", "already_claimed", "cooldown", "stale"]), retry_after_seconds: z.number().int().nullable() })).length(1);
const returnReplySchema = z.array(z.object({ outcome: z.enum(["returned", "cancelled", "not_current"]), retry_after_seconds: z.number().int().nullable() })).length(1);

/** Seconds until retry_after. A hint only (app clock); the database decides inside the claim. */
function cooldownSeconds(retryAfter: string | null): number {
  const left = retryAfter === null ? 0 : Date.parse(retryAfter) - Date.now();
  return Number.isFinite(left) && left > 0 ? Math.ceil(left / 1000) : 0;
}

/** Still `uploaded`, file kept: retryable, with the wait when there is one. */
const retryLater = (documentId: string, code: DocumentErrorCode, seconds: number | null | undefined): ProcessResult => ({
  documentId,
  status: "uploaded",
  error: safeError(code),
  ...(seconds && seconds > 0 ? { retryAfterSeconds: seconds } : {}),
});

/**
 * A row still in `processing` this long was abandoned (killed request, or a hand-back that could
 * not be recorded). Recovery is a compare-and-swap on the OBSERVED attempt, and the database also
 * requires 2 minutes without change by its own clock, so it can never touch a newer attempt and
 * clock skew here cannot recover a running one. A late save of the old attempt is refused.
 */
const DEFAULT_STALE_PROCESSING_MS = 120_000;
/** Offered slightly later than the database allows it, so a click is rarely refused as too early. */
const STALE_HINT_MS = DEFAULT_STALE_PROCESSING_MS + 5_000;

type ReadOutcome = { row: DocumentRow } | { failure: "NOT_FOUND" | "UNAUTHENTICATED" | "INTERNAL_ERROR" };

async function readDocument(ctx: ReadContext, documentId: string, budget: Budget): Promise<ReadOutcome> {
  const { data, error } = await ctx.db
    .from("source_documents")
    .select("id, user_id, presentation_id, file_type, file_size, storage_path, processing_status, processing_error, processing_attempt, memory_release_count, processing_epoch, retry_after, updated_at")
    .eq("id", documentId)
    .abortSignal(requestSignal(budget))
    .maybeSingle();
  if (error) {
    if (error.code === "42501") return { failure: "UNAUTHENTICATED" }; // no session (anon has no grant)
    log(ctx, "document.read_failed", { documentId, sqlstate: error.code ?? null });
    return { failure: "INTERNAL_ERROR" };
  }
  if (!data) return { failure: "NOT_FOUND" };
  const row = documentRowSchema.safeParse(data);
  if (!row.success) {
    log(ctx, "document.unexpected_row", { documentId });
    return { failure: "INTERNAL_ERROR" };
  }
  // Defence in depth: RLS already hides other users' rows.
  return row.data.user_id === ctx.userId ? { row: row.data } : { failure: "NOT_FOUND" };
}

async function readExtractSummary(ctx: ReadContext, documentId: string, budget: Budget): Promise<ExtractSummary | undefined> {
  const { data } = await ctx.db
    .from("document_extracts")
    .select("char_count, page_count, is_truncated")
    .eq("source_document_id", documentId)
    .abortSignal(requestSignal(budget))
    .maybeSingle();
  if (!data) return undefined;
  return { charCount: Number(data.char_count), pageCount: data.page_count ?? null, isTruncated: Boolean(data.is_truncated) };
}

/** Delete a failed document's object. Only ever called for rows confirmed `failed`. Idempotent. */
async function removeFailedObject(ctx: ServiceContext, row: DocumentRow, budget: Budget): Promise<boolean> {
  if (row.processing_status !== "failed") return false;
  // remove() takes no AbortSignal: don't start it without time left. The object then stays for
  // the next call or the maintenance job (cleanupPending).
  if (timeLeft(budget) <= 0) return false;
  const { error } = await ctx.admin.storage.from(SOURCE_BUCKET).remove([row.storage_path]);
  if (error) {
    log(ctx, "cleanup.remove_failed", { documentId: row.id, status: (error as { statusCode?: string }).statusCode ?? null });
    return false;
  }
  return true;
}

/**
 * Record a failure, then clean up — but only after a FRESH owner-scoped read confirms the row
 * really is `failed`.
 *
 * Never an unscoped (legacy) function; the scope says which compare-and-swap is used:
 * - "attempt" (after our claim): svc_fail_document_attempt — only our own token.
 * - "pending" (verification refused the upload): svc_fail_unclaimed_document — only while the row
 *   is still pending_upload, which is one-way.
 * Only ever called for problems of the document itself; see failurePlan().
 * - The RPC is retried a few times (it reports nothing, and may have committed even when the
 *   response was lost; the fresh read tells us).
 * - If the failure is not recorded, nothing is deleted and the request fails with a retryable
 *   INTERNAL_ERROR. No ordinary status is returned, so a client cannot mistake it for progress.
 *   A later call re-runs the same checks (before the claim) or, after the claim, recovers the row
 *   once it is stale (see DEFAULT_STALE_PROCESSING_MS).
 */
type RecordReply = { data: unknown; error: { code?: string | null } | null; status?: number };

/**
 * Call one idempotent, token-scoped RPC until it answers. The call is always the SAME (token and
 * epoch are fixed by the caller), so a repeat after a lost reply can't count twice: the database
 * answers "not current" and the caller's fresh read shows what happened. Backoff doubles from the
 * base delay with jitter, so the attempts span an interruption instead of falling into it.
 * Returns the accepted reply, or null when the database's state has to be read.
 */
async function recordWithRetries<T>(ctx: ServiceContext, row: DocumentRow, operation: string, budget: Budget, call: (signal: AbortSignal) => PromiseLike<RecordReply>, accept: (data: unknown) => T | null): Promise<T | null> {
  const attempts = ctx.options?.failRecordAttempts ?? PROCESSING_BUDGET.recordAttempts;
  const base = ctx.options?.retryDelayMs ?? 500;
  const stopAt = Math.min(Date.now() + PROCESSING_BUDGET.recordWindowMs, budget.deadlineAt - PROCESSING_BUDGET.confirmReserveMs);
  for (let n = 1; n <= attempts; n++) {
    const { data, error, status } = await call(requestSignal(budget, 0, PROCESSING_BUDGET.saveTimeoutMs));
    const accepted = error ? null : accept(data);
    if (accepted !== null) return accepted;
    const kind = error ? classifyRpcFailure(error, status) : "unexpected_reply";
    log(ctx, "record.failed", { documentId: row.id, operation, attempt: n, kind, status: status ?? null, sqlstate: error?.code || null, leftMs: Math.round(timeLeft(budget)) });
    if (kind === "unavailable") break; // e.g. read-only database or missing function: repeating can't help
    const wait = Math.min(PROCESSING_BUDGET.recordMaxDelayMs, base * 2 ** (n - 1)) * (0.8 + Math.random() * 0.4);
    if (n === attempts || Date.now() + wait >= stopAt) break;
    await sleep(wait);
  }
  return null;
}

/** The fresh owner-scoped read that decides an unclear outcome; a failing read is tried again while time is left. */
async function readConfirmed(ctx: ServiceContext, documentId: string, budget: Budget): Promise<ReadOutcome> {
  for (let n = 1; ; n++) {
    const outcome = await readDocument(ctx, documentId, budget);
    if (!("failure" in outcome) || outcome.failure !== "INTERNAL_ERROR" || n >= 3 || timeLeft(budget) < 1_000) return outcome;
    await sleep(Math.min(ctx.options?.retryDelayMs ?? 500, 500));
  }
}

type FailureScope = { kind: "attempt"; attempt: string } | { kind: "pending" };

function failureRpc(ctx: ServiceContext, row: DocumentRow, code: DocumentErrorCode, scope: FailureScope) {
  const ids = { p_user_id: ctx.userId, p_document_id: row.id };
  return scope.kind === "attempt"
    ? ctx.admin.rpc("svc_fail_document_attempt", { ...ids, p_attempt: scope.attempt, p_error: code })
    : ctx.admin.rpc("svc_fail_unclaimed_document", { ...ids, p_expected_status: "pending_upload", p_expected_release_count: row.memory_release_count, p_error: code });
}

async function failDocument(ctx: ServiceContext, row: DocumentRow, code: DocumentErrorCode, budget: Budget, scope: FailureScope): Promise<ServiceResult<ProcessResult>> {
  const recorded = await recordWithRetries(ctx, row, "fail", budget, (signal) => failureRpc(ctx, row, code, scope).abortSignal(signal), () => true);

  const current = await readConfirmed(ctx, row.id, budget);
  if ("failure" in current) {
    if (current.failure === "NOT_FOUND") return fail("NOT_FOUND"); // deleted meanwhile
    log(ctx, "document.fail_unconfirmed", { documentId: row.id });
    return fail("INTERNAL_ERROR");
  }
  const status = current.row.processing_status;
  if (status === "failed" || status === "ready" || status === "deleting") return ok(await settled(ctx, current.row, budget));

  log(ctx, "document.fail_not_recorded", { documentId: row.id, status, rpcFailed: recorded === null });
  return fail("INTERNAL_ERROR");
}

/**
 * Hand our attempt back. A clear reply settles it. Otherwise a fresh read decides: our attempt is
 * gone (handed back, saved, deleted or replaced) → report what is there and touch nothing; it is
 * still ours and there is time → one more identical call; still ours → retryable INTERNAL_ERROR with
 * nothing touched (recovery after 2 minutes). `cancels`: a claim that never answered may still land
 * while the row is `uploaded` at the epoch we read, so that also counts as not settled.
 */
async function handBack(
  ctx: ServiceContext,
  row: DocumentRow,
  attempt: string,
  code: DocumentErrorCode,
  budget: Budget,
  operation: string,
  send: () => Promise<ServiceResult<ProcessResult> | "read" | null>,
  cancels: boolean,
): Promise<ServiceResult<ProcessResult>> {
  for (let round = 1; ; round++) {
    const answer = await send();
    if (answer !== null && answer !== "read") return answer;
    const current = await readConfirmed(ctx, row.id, budget);
    if ("failure" in current) {
      if (current.failure === "NOT_FOUND") return fail("NOT_FOUND"); // deleted meanwhile
      log(ctx, "document.handback_unconfirmed", { documentId: row.id, operation });
      return fail("INTERNAL_ERROR");
    }
    const now = current.row;
    const ours = now.processing_status === "processing" && now.processing_attempt === attempt;
    const mayStillLand = cancels && now.processing_status === "uploaded" && now.processing_epoch === row.processing_epoch;
    if (!ours && !mayStillLand) {
      log(ctx, "document.handback_confirmed", { documentId: row.id, operation, status: now.processing_status });
      if (now.processing_status === "uploaded") return ok(retryLater(row.id, code, cooldownSeconds(now.retry_after)));
      return ok(await settled(ctx, now, budget)); // ready, deleting, failed, or a newer attempt
    }
    // The read worked, so the interruption may be over: one more identical call if there is time.
    if (round === 1 && answer === null && timeLeft(budget) > PROCESSING_BUDGET.saveTimeoutMs + PROCESSING_BUDGET.confirmReserveMs) continue;
    log(ctx, "document.handback_not_recorded", { documentId: row.id, operation, status: now.processing_status });
    return ours ? fail("INTERNAL_ERROR") : ok(retryLater(row.id, code, null));
  }
}

/**
 * Hand our attempt back to `uploaded` because the SERVER was the problem. Uncounted 'infrastructure'
 * or counted 'worker_lost'; both only set a cooldown. Also cancels a claim that never answered.
 * Never fails the document.
 */
function returnAttempt(ctx: ServiceContext, row: DocumentRow, attempt: string, cause: "infrastructure" | "worker_lost", code: DocumentErrorCode, budget: Budget): Promise<ServiceResult<ProcessResult>> {
  const args = { p_user_id: ctx.userId, p_document_id: row.id, p_attempt: attempt, p_expected_epoch: row.processing_epoch, p_cause: cause };
  return handBack(ctx, row, attempt, code, budget, "return", async () => {
    const reply = await recordWithRetries(ctx, row, "return", budget, (signal) => ctx.admin.rpc("svc_return_document_attempt", args).abortSignal(signal), (data) => returnReplySchema.safeParse(data).data?.[0] ?? null);
    if (!reply) return null;
    log(ctx, "document.returned", { documentId: row.id, cause, outcome: reply.outcome, retryAfterSeconds: reply.retry_after_seconds });
    return reply.outcome === "not_current" ? "read" : ok(retryLater(row.id, code, reply.retry_after_seconds));
  }, true);
}

/**
 * Shared memory pressure (MemoryPressureError): the token-scoped memory release. The database
 * counts it once per token; the third and later keep the document `uploaded` behind a 6 hour cooldown.
 */
function releaseForMemory(ctx: ServiceContext, row: DocumentRow, attempt: string, budget: Budget): Promise<ServiceResult<ProcessResult>> {
  const args = { p_user_id: ctx.userId, p_document_id: row.id, p_attempt: attempt };
  return handBack(ctx, row, attempt, "SERVER_BUSY", budget, "release", async () => {
    const outcome = await recordWithRetries(ctx, row, "release", budget, (signal) => ctx.admin.rpc("svc_release_document_processing", args).abortSignal(signal), (data) => (data === "released" || data === "cap_reached" || data === "not_current" ? data : null));
    log(ctx, "document.memory_release", { documentId: row.id, outcome: outcome ?? "unconfirmed" });
    if (outcome === null) return null;
    return outcome === "released" ? ok(retryLater(row.id, "SERVER_BUSY", null)) : "read"; // cap_reached: the read brings the 6 hour cooldown
  }, false);
}

/** Reasons that mean the worker never ran the file: infrastructure. */
const STARTUP_REASONS = new Set(["worker_start", "worker_not_ready", "worker_busy", "memory_busy", "aborted"]);

/**
 * What an extraction error means for the document. Permanent only for problems of the file itself.
 * A full-time TIMEOUT is NEVER permanent: CPU readings can't separate a heavy file from a slow or
 * busy server (TASK 005.7.6.6), so it is logged and handed back.
 */
function failurePlan(error: unknown): "permanent" | "infrastructure" | "worker_lost" {
  if (!(error instanceof ExtractionError)) return "worker_lost";
  if (error.code === "TIMEOUT") return "infrastructure";
  if (error.code === "INTERNAL_ERROR") return error.reason && STARTUP_REASONS.has(error.reason) ? "infrastructure" : "worker_lost";
  return "permanent";
}

const metricFields = (m: WorkerMetrics | undefined): LogFields => ({
  wallMs: m?.wallMs ?? null,
  cpuMs: m?.cpuMs ?? null,
  cpuRatio: m?.cpuRatio ?? null,
  sampleAgeMs: m?.sampleAgeMs ?? null,
  cpuSamples: m?.samples ?? null,
});

/** Result for a row that is not actionable right now (ready / failed / processing / deleting). */
async function settled(ctx: ServiceContext, row: DocumentRow, budget: Budget): Promise<ProcessResult> {
  switch (row.processing_status) {
    case "ready":
      return { documentId: row.id, status: "ready", extract: await readExtractSummary(ctx, row.id, budget) };
    case "failed": {
      const removed = await removeFailedObject(ctx, row, budget);
      return { documentId: row.id, status: "failed", error: storedErrorToSafe(row.processing_error), ...(removed ? {} : { cleanupPending: true }) };
    }
    case "processing":
      return { documentId: row.id, status: "processing", error: safeError("PROCESSING_IN_PROGRESS") };
    case "deleting":
      return { documentId: row.id, status: "deleting", error: safeError("DELETING") };
    case "pending_upload":
      return { documentId: row.id, status: "pending_upload", error: safeError("UPLOAD_INCOMPLETE") };
    default:
      return cooldownSeconds(row.retry_after) > 0
        ? retryLater(row.id, "RETRY_COOLDOWN", cooldownSeconds(row.retry_after))
        : retryLater(row.id, "SERVER_BUSY", null);
  }
}

type DownloadOutcome = { bytes: Uint8Array; mimeType: string } | { failure: "missing" | "transient" };

/**
 * Service-role existence check, used only to confirm a `NoSuchKey` from the user-scoped download
 * (which Storage also returns for objects the caller cannot read). Missing only when Storage
 * answers `NoSuchKey` to the service role too; any other answer is "unknown".
 */
async function confirmObjectMissing(ctx: ServiceContext, row: DocumentRow, budget: Budget): Promise<"missing" | "present" | "unknown"> {
  if (timeLeft(budget) <= 0) return "unknown"; // exists() takes no AbortSignal
  try {
    const { data, error } = await ctx.admin.storage.from(SOURCE_BUCKET).exists(row.storage_path);
    if (data === true) return "present";
    if (data === false && classifyStorageError(error) === "not_found_candidate") return "missing";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/** Kept after the download: the full extraction, its grace, and finalizing. */
const POST_DOWNLOAD_RESERVE_MS = PROCESSING_BUDGET.finalizeReserveMs + PROCESSING_BUDGET.minExtractionMs + WORKER_LIMITS.hardTimeoutGraceMs;
/** Kept when claiming: that, plus the claim itself and a minimal download. */
const PRE_CLAIM_RESERVE_MS = POST_DOWNLOAD_RESERVE_MS + PROCESSING_BUDGET.claimReserveMs + PROCESSING_BUDGET.downloadReserveMs;

async function downloadObject(ctx: ServiceContext, row: DocumentRow, budget: Budget): Promise<DownloadOutcome> {
  const attempts = ctx.options?.downloadAttempts ?? 3;
  const delay = ctx.options?.retryDelayMs ?? 300;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (timeLeft(budget, POST_DOWNLOAD_RESERVE_MS) <= 0) break;
    try {
      // The signal aborts the real request, including reading the body (up to 10 MiB).
      const signal = requestSignal(budget, POST_DOWNLOAD_RESERVE_MS);
      const { data, error } = await ctx.db.storage.from(SOURCE_BUCKET).download(row.storage_path, {}, { signal });
      if (!error && data) {
        // Content-Type of the stored object (set at upload, allow-listed by the bucket); drop parameters.
        return { bytes: new Uint8Array(await data.arrayBuffer()), mimeType: data.type.split(";")[0].trim() };
      }
      if (classifyStorageError(error) === "not_found_candidate") {
        const confirmed = await confirmObjectMissing(ctx, row, budget);
        if (confirmed === "missing") return { failure: "missing" };
        // The object exists (or can't be checked) but this session can't read it: never treat
        // that as missing, never delete. Retry.
        log(ctx, "storage.download_unreadable", { documentId: row.id, attempt, confirmed });
      } else {
        log(ctx, "storage.download_failed", { documentId: row.id, attempt, error: storageErrorTag(error) });
      }
    } catch (error) {
      log(ctx, "storage.download_threw", { documentId: row.id, attempt, error: storageErrorTag(error) });
    }
    if (attempt < attempts) await sleep(Math.max(0, Math.min(delay * attempt, timeLeft(budget, POST_DOWNLOAD_RESERVE_MS))));
  }
  return { failure: "transient" };
}

export async function processDocument(ctx: ServiceContext, rawDocumentId: unknown): Promise<ServiceResult<ProcessResult>> {
  const id = documentIdSchema.safeParse(rawDocumentId);
  if (!id.success) return fail("INVALID_INPUT", ["documentId"]);

  const budget: Budget = { deadlineAt: ctx.deadlineAt ?? Date.now() + (ctx.options?.processingBudgetMs ?? PROCESSING_BUDGET.totalMs) };
  const busy = (documentId: string): ServiceResult<ProcessResult> => ok(retryLater(documentId, "SERVER_BUSY", null));

  const initial = await readDocument(ctx, id.data, budget);
  if ("failure" in initial) return fail(initial.failure); // missing, someone else's, or no session
  let row = initial.row;

  // 0. Abandoned `processing` row: recover exactly the attempt we just read, then carry on as a
  //    normal claim (one click). The database refuses a newer attempt or one changed < 2 min ago.
  if (row.processing_status === "processing") {
    const staleMs = ctx.options?.staleProcessingMs ?? DEFAULT_STALE_PROCESSING_MS;
    const age = Date.now() - Date.parse(row.updated_at);
    if (Number.isFinite(age) && age > staleMs) {
      log(ctx, "document.stale_processing", { documentId: row.id, ageMs: Math.round(age) });
      const { data, error } = await ctx.admin
        .rpc("svc_recover_abandoned_processing", { p_user_id: ctx.userId, p_document_id: row.id, p_observed_attempt: row.processing_attempt, p_error: "INTERNAL_ERROR" })
        .abortSignal(requestSignal(budget));
      log(ctx, "document.recovery", { documentId: row.id, recovered: data === true, sqlstate: error?.code ?? null });
      const current = await readDocument(ctx, row.id, budget);
      if ("failure" in current) return fail(current.failure);
      row = current.row; // uploaded (recovered), or whatever is true now
    }
  }

  // 1. pending_upload → uploaded (object must exist; actual size from Storage metadata)
  if (row.processing_status === "pending_upload") {
    const { data: size, error } = await ctx.admin
      .rpc("svc_mark_document_verified", { p_user_id: ctx.userId, p_document_id: row.id })
      .abortSignal(requestSignal(budget));
    if (error) {
      if (error.code === "22023") {
        return ok({ documentId: row.id, status: "pending_upload", error: safeError("UPLOAD_INCOMPLETE") });
      }
      if (error.code === "TQ002" || error.code === "TQ003") {
        return failDocument(ctx, row, mapDatabaseError(error), budget, { kind: "pending" });
      }
      if (error.code !== "P0002") {
        log(ctx, "document.verify_failed", { documentId: row.id, sqlstate: error.code ?? null });
        return fail("INTERNAL_ERROR");
      }
      // P0002: a concurrent request verified it (or it is no longer pending). Re-read.
      const current = await readDocument(ctx, row.id, budget);
      if ("failure" in current) return fail(current.failure);
      row = current.row;
    } else {
      row = { ...row, processing_status: "uploaded", file_size: Number(size) };
    }
  }

  if (row.processing_status !== "uploaded") return ok(await settled(ctx, row, budget));

  // 2. Cooling down? Cheap early answer (the claim checks again, atomically).
  const cooling = cooldownSeconds(row.retry_after);
  if (cooling > 0) return ok(retryLater(row.id, "RETRY_COOLDOWN", cooling));

  // 3. Reserve the extraction worker and check memory and time BEFORE claiming: a busy instance
  //    leaves the document `uploaded` and writes nothing.
  const slotWaitMs = Math.min(ctx.options?.slotWaitMs ?? 10_000, timeLeft(budget, PRE_CLAIM_RESERVE_MS));
  const slot = slotWaitMs >= 0 ? await acquireExtractionSlot(slotWaitMs) : null;
  if (!slot) {
    log(ctx, slotWaitMs >= 0 ? "extraction.busy" : "extraction.no_time", { documentId: row.id });
    return busy(row.id);
  }
  try {
    const memory = hasMemoryForExtraction(ctx.options?.memory);
    if (!memory.ok) {
      log(ctx, "extraction.memory_busy", { documentId: row.id, rssMiB: Math.round(memory.rssBytes / 1048576) });
      return busy(row.id);
    }
    if (timeLeft(budget, PRE_CLAIM_RESERVE_MS) < 0) {
      log(ctx, "extraction.no_time", { documentId: row.id });
      return busy(row.id);
    }
    return await runAttempt(ctx, row, slot, budget);
  } finally {
    slot.release();
  }
}

/** Claim → download → extract → save, as one attempt whose token and epoch are fixed here. */
async function runAttempt(ctx: ServiceContext, observed: DocumentRow, slot: ExtractionSlot, budget: Budget): Promise<ServiceResult<ProcessResult>> {
  const attempt = randomUUID();
  const row = observed; // keeps the epoch the claim is based on
  // The worker is not needed any more: free the slot first (release is idempotent).
  const giveBack = (cause: "infrastructure" | "worker_lost", code: DocumentErrorCode) => {
    slot.release();
    return returnAttempt(ctx, row, attempt, cause, code, budget);
  };
  const failAttempt = (code: DocumentErrorCode) => {
    slot.release();
    return failDocument(ctx, row, code, budget, { kind: "attempt", attempt });
  };

  // 4. Claim. Idempotent per token, so a missing answer is asked for once more; still nothing →
  //    svc_return_document_attempt cancels it (or hands it back, if it did land).
  let claimed = false;
  for (let n = 1; n <= 2 && !claimed; n++) {
    const { data, error } = await ctx.admin
      .rpc("svc_claim_document_attempt", { p_user_id: ctx.userId, p_document_id: row.id, p_attempt: attempt, p_expected_epoch: row.processing_epoch })
      .abortSignal(requestSignal(budget, 0, PROCESSING_BUDGET.claimTimeoutMs));
    const reply = claimReplySchema.safeParse(data);
    if (error || !reply.success) {
      log(ctx, "document.claim_failed", { documentId: row.id, attempt: n, sqlstate: error?.code || (error ? null : "unexpected_reply") });
      continue;
    }
    const { outcome, retry_after_seconds } = reply.data[0];
    if (outcome === "cooldown") return ok(retryLater(row.id, "RETRY_COOLDOWN", retry_after_seconds));
    if (outcome === "stale") {
      const current = await readDocument(ctx, row.id, budget);
      if ("failure" in current) return fail(current.failure);
      return ok(await settled(ctx, current.row, budget));
    }
    claimed = true;
  }
  if (!claimed) return giveBack("infrastructure", "SERVER_BUSY");

  // 5. Download, and check the bytes against the DB row.
  const download = await downloadObject(ctx, row, budget);
  if ("failure" in download) {
    if (download.failure === "missing") return failAttempt("UPLOAD_MISSING");
    return giveBack("infrastructure", "STORAGE_UNAVAILABLE");
  }
  if (download.bytes.byteLength > EXTRACTION_LIMITS.maxInputBytes) return failAttempt("FILE_TOO_LARGE");
  if (download.bytes.byteLength !== row.file_size) {
    // Short or altered read: never process partial bytes.
    log(ctx, "storage.size_mismatch", { documentId: row.id, expected: row.file_size, actual: download.bytes.byteLength });
    return giveBack("infrastructure", "STORAGE_UNAVAILABLE");
  }

  // 6. Extract in an isolated worker, only with the full deadline available.
  if (timeLeft(budget, POST_DOWNLOAD_RESERVE_MS) < 0) {
    log(ctx, "extraction.no_time", { documentId: row.id });
    return giveBack("infrastructure", "SERVER_BUSY");
  }
  let result;
  try {
    result = await extractDocumentIsolated(download.bytes, row.file_type, {
      mimeType: download.mimeType || null,
      deadlineMs: ctx.options?.extractionDeadlineMs ?? EXTRACTION_LIMITS.defaultDeadlineMs,
      transfer: true, // the downloaded buffer is not used again here
      slot,
      workerUrl: ctx.options?.workerUrl,
      memory: ctx.options?.memory,
      admissionChecked: true, // checked before the claim
    });
  } catch (error) {
    if (error instanceof MemoryPressureError) {
      log(ctx, "extraction.memory_pressure", {
        documentId: row.id,
        trigger: error.trigger,
        attribution: error.attribution,
        workerPeakMiB: error.workerPeakBytes === null ? null : Math.round(error.workerPeakBytes / 1048576),
        releasesSoFar: row.memory_release_count,
      });
      slot.release();
      return releaseForMemory(ctx, row, attempt, budget);
    }
    const code = error instanceof ExtractionError ? error.code : "INTERNAL_ERROR";
    const plan = failurePlan(error);
    log(ctx, "extraction.failed", {
      documentId: row.id,
      code,
      plan,
      reason: error instanceof ExtractionError ? (error.reason ?? null) : "unexpected",
      ...metricFields(error instanceof ExtractionError ? error.metrics : undefined),
    });
    return plan === "permanent" ? failAttempt(code) : giveBack(plan, "SERVER_BUSY");
  }

  slot.release();

  // 7. Save (processing → ready). Retried while only the infrastructure is the problem; the RPC is
  //    idempotent per token. Not saved in time → hand the attempt back; the file is kept.
  for (let n = 1; ; n++) {
    const { data, error, status } = await ctx.admin
      .rpc("svc_save_document_attempt", {
        p_user_id: ctx.userId,
        p_document_id: row.id,
        p_attempt: attempt,
        p_text: result.text,
        p_page_count: result.page_count,
        p_is_truncated: result.is_truncated,
        p_extractor_version: result.extractor_version,
      })
      .abortSignal(requestSignal(budget, PROCESSING_BUDGET.saveStopMs, PROCESSING_BUDGET.saveTimeoutMs));
    if (!error && (data === "saved" || data === "already_saved")) break;
    if (!error && data === "not_current") return handBack(ctx, row, attempt, "SERVER_BUSY", budget, "save", async () => "read", false);
    const kind = error ? classifyRpcFailure(error, status) : "unknown";
    log(ctx, "extract.save_failed", { documentId: row.id, attempt: n, kind, status: status ?? null, sqlstate: error?.code || null });
    if (kind === "data") return failAttempt("INTERNAL_ERROR"); // the database rejects this text for good
    const wait = Math.min((ctx.options?.retryDelayMs ?? 300) * n * (1 + Math.random()), timeLeft(budget, PROCESSING_BUDGET.saveStopMs));
    if (kind !== "transient" || n >= 4 || wait <= 0 || timeLeft(budget, PROCESSING_BUDGET.saveStopMs) - wait < 500) return giveBack("infrastructure", "SERVER_BUSY");
    await sleep(wait);
  }
  return ok({
    documentId: row.id,
    status: "ready",
    extract: { charCount: result.text.length, pageCount: result.page_count, isTruncated: result.is_truncated },
  });
}

/**
 * processDocument for a request that still has to authenticate. The deadline is taken BEFORE
 * `authenticate()` runs, so time spent in the Auth round trip (getUser) is part of the same
 * budget. Used by ./index.ts; `budgetMs` is for tests.
 */
export async function processDocumentAuthenticated(
  authenticate: () => Promise<ServiceContext>,
  rawDocumentId: unknown,
  budgetMs: number = PROCESSING_BUDGET.totalMs,
): Promise<ServiceResult<ProcessResult>> {
  const deadlineAt = Date.now() + budgetMs;
  const ctx = await authenticate();
  return processDocument({ ...ctx, deadlineAt }, rawDocumentId);
}

// ------------------------------------------------------------------ status reads

export type DocumentStatusView = {
  documentId: string;
  fileName: string;
  fileType: "pdf" | "docx";
  fileSize: number;
  status: DocumentStatus;
  error?: SafeError;
  extract?: ExtractSummary;
  updatedAt: string;
  /**
   * Whether "Try again" may be offered, decided by the server: an `uploaded` document (after its
   * cooldown) or a `processing` one nobody has touched for 2 minutes. A hint for the page only:
   * the database checks the cooldown, the age and the attempt again when it is used.
   */
  retry?: { allowed: boolean; afterSeconds: number; stale: boolean };
  /**
   * Only while `pending_upload`: where the browser may (re)upload this file. The path belongs to
   * the signed-in teacher; Storage RLS (owner folder + pending row) is what authorizes the write.
   */
  upload?: { storagePath: string; contentType: string; maxBytes: number };
};

export type PresentationDocumentsView = {
  presentationId: string;
  title: string;
  presentationStatus: string;
  generationMode: string;
  settings: { grade: number; subject: string; language: string; theme: string; slideCount: number };
  createdAt: string;
  documents: DocumentStatusView[];
  quota: {
    attemptsToday: number;
    bytesToday: number;
    storedBytes: number;
    maxDailyAttempts: number;
    maxDailyBytes: number;
    maxStoredBytes: number;
    resetsAt: string;
  } | null;
};

export async function getPresentationDocuments(ctx: ReadContext, rawPresentationId: unknown): Promise<ServiceResult<PresentationDocumentsView>> {
  const id = presentationIdSchema.safeParse(rawPresentationId);
  if (!id.success) return fail("INVALID_INPUT", ["presentationId"]);

  const { data: presentation, error } = await ctx.db
    .from("presentations")
    .select("id, user_id, title, status, generation_mode, grade_level, subject, language, theme, slide_count, created_at")
    .eq("id", id.data)
    .maybeSingle();
  if (error) {
    if (error.code === "42501") return fail("UNAUTHENTICATED");
    log(ctx, "presentation.read_failed", { sqlstate: error.code ?? null });
    return fail("INTERNAL_ERROR");
  }
  if (!presentation || presentation.user_id !== ctx.userId) return fail("NOT_FOUND");

  const { data: docs, error: docsError } = await ctx.db
    .from("source_documents")
    .select("id, original_filename, file_type, file_size, processing_status, processing_error, updated_at, storage_path, retry_after")
    .eq("presentation_id", id.data)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (docsError) {
    log(ctx, "documents.read_failed", { sqlstate: docsError.code ?? null });
    return fail("INTERNAL_ERROR");
  }

  const ids = (docs ?? []).map((doc) => doc.id as string);
  const extracts = new Map<string, ExtractSummary>();
  if (ids.length > 0) {
    const { data: rows } = await ctx.db
      .from("document_extracts")
      .select("source_document_id, char_count, page_count, is_truncated")
      .in("source_document_id", ids);
    for (const row of rows ?? []) {
      extracts.set(row.source_document_id as string, {
        charCount: Number(row.char_count),
        pageCount: (row.page_count as number | null) ?? null,
        isTruncated: Boolean(row.is_truncated),
      });
    }
  }

  const { data: quotaRows } = await ctx.db.rpc("my_upload_quota");
  const q = Array.isArray(quotaRows) ? quotaRows[0] : null;

  return ok({
    presentationId: presentation.id as string,
    title: presentation.title as string,
    presentationStatus: presentation.status as string,
    generationMode: presentation.generation_mode as string,
    settings: {
      grade: Number(presentation.grade_level),
      subject: presentation.subject as string,
      language: presentation.language as string,
      theme: presentation.theme as string,
      slideCount: Number(presentation.slide_count),
    },
    createdAt: presentation.created_at as string,
    documents: (docs ?? []).map((doc) => {
      const status = doc.processing_status as DocumentStatus;
      const cooling = status === "uploaded" ? cooldownSeconds(doc.retry_after as string | null) : 0;
      const stale = status === "processing" && Date.now() - Date.parse(doc.updated_at as string) > STALE_HINT_MS;
      return {
        ...(status === "uploaded" || stale ? { retry: { allowed: cooling === 0, afterSeconds: cooling, stale } } : {}),
        ...(cooling > 0 ? { error: safeError("RETRY_COOLDOWN") } : {}),
        ...(status === "deleting" ? { error: safeError("DELETING") } : {}),
        documentId: doc.id as string,
        fileName: doc.original_filename as string,
        fileType: doc.file_type as "pdf" | "docx",
        fileSize: Number(doc.file_size),
        status,
        ...(status === "failed" ? { error: storedErrorToSafe(doc.processing_error as string | null) } : {}),
        ...(extracts.has(doc.id as string) ? { extract: extracts.get(doc.id as string) } : {}),
        updatedAt: doc.updated_at as string,
        ...(status === "pending_upload"
          ? {
              upload: {
                storagePath: doc.storage_path as string,
                contentType: SUPPORTED_MIME_TYPES[doc.file_type as "pdf" | "docx"][0],
                maxBytes: EXTRACTION_LIMITS.maxInputBytes,
              },
            }
          : {}),
      };
    }),
    quota: q
      ? {
          attemptsToday: Number(q.attempts_today),
          bytesToday: Number(q.bytes_today),
          storedBytes: Number(q.stored_bytes),
          maxDailyAttempts: Number(q.max_daily_attempts),
          maxDailyBytes: Number(q.max_daily_bytes),
          maxStoredBytes: Number(q.max_stored_bytes),
          resetsAt: String(q.resets_at),
        }
      : null,
  });
}
