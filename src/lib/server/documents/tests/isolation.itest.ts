/**
 * TASK 005.7 / 005.7.2: worker failures, memory protection and the time budget, through the
 * document service (HOSTED DEV project only). Fault-injection tests replace the worker via a
 * test-only option; the pathological-PDF and memory-bomb tests use the REAL worker with valid
 * %PDF- files, so signature checks and PDF.js are exercised.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { acquireExtractionSlot, extractionSlotsInUse, MEMORY_LIMITS, WORKER_LIMITS } from "../../../documents/isolated-extract.ts";
import { phasedMemory } from "../../../documents/tests/fake-memory.ts";
import { densePdfPage, flateBombPdf, LESSON, makeDocx, makePdf, para } from "../../../documents/tests/fixtures.ts";
import { classifyOutcome, formatDiagnosis, formatEvent, formatTrace, tracedFetch, type Diagnosis, type LogEvent, type TraceEntry } from "./diagnostics.ts";
import { processDocument, processDocumentAuthenticated, PROCESSING_BUDGET, type ServiceContext } from "../service.ts";

const DEV_REF = "gceuqyhuxpmnkmhhaivr";
const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const PUBLISHABLE = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "";
const SECRET = process.env.SUPABASE_SECRET_KEY ?? "";
if (new URL(URL_).host !== `${DEV_REF}.supabase.co`) throw new Error("Refusing to run: not the teachmate-ai-dev project");

const noPersist = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(URL_, SECRET, noPersist);
const FAULT = new URL("../../../documents/tests/fault-worker.ts", import.meta.url);
const createdUsers: string[] = [];

async function makeUser(fetchImpl?: typeof fetch): Promise<{ id: string; db: SupabaseClient }> {
  const email = `tm-e2e-${randomBytes(4).toString("hex")}@example.com`;
  const password = `E2e-${randomBytes(12).toString("base64url")}`;
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw new Error(`createUser failed: ${error.code}`);
  createdUsers.push(data.user.id);
  const db = createClient(URL_, PUBLISHABLE, { ...noPersist, ...(fetchImpl ? { global: { fetch: fetchImpl } } : {}) });
  if ((await db.auth.signInWithPassword({ email, password })).error) throw new Error("sign-in failed");
  return { id: data.user.id, db };
}

/** Registers and uploads `body` (the fault worker reads its command from the first bytes). */
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
async function uploadedDoc(user: { id: string; db: SupabaseClient }, body: Uint8Array, kind: "pdf" | "docx" = "pdf") {
  const { data, error } = await user.db.rpc("create_materials_draft", {
    p_title: "Isolation test", p_grade_level: 3, p_subject: "science", p_language: "english", p_theme: "crayon-box", p_slide_count: 10,
    p_files: [{ name: `f.${kind}`, type: kind, size: body.length }],
  });
  if (error) throw new Error(`draft failed: ${error.code}`);
  const row = (data as { out_document_id: string; out_storage_path: string }[])[0];
  const type = kind === "pdf" ? "application/pdf" : DOCX_MIME;
  const up = await user.db.storage.from("source-materials").upload(row.out_storage_path, new Blob([new Uint8Array(body)], { type }), { upsert: false });
  assert.equal(up.error, null);
  return { id: row.out_document_id, path: row.out_storage_path };
}
const ctx = (user: { id: string; db: SupabaseClient }, options: ServiceContext["options"] = {}): ServiceContext => ({ userId: user.id, db: user.db, admin, log: () => {}, options: { retryDelayMs: 20, ...options } });
/** Same context, recording every log event, so a test can prove WHICH path produced a result. */
function recorded(user: { id: string; db: SupabaseClient }, options: ServiceContext["options"] = {}, adminClient: SupabaseClient = admin) {
  const events: { event: string; fields: Record<string, unknown> }[] = [];
  const context: ServiceContext = { ...ctx(user, options), admin: adminClient, log: (event, fields) => { events.push({ event, fields }); } };
  return { context, names: () => events.map((e) => e.event), get: (name: string) => events.find((e) => e.event === name)?.fields };
}
/** A context whose every Supabase request and log event is recorded, and a report of what they mean. */
async function diagnosed(options: ServiceContext["options"] = {}) {
  const trace: TraceEntry[] = [];
  const events: LogEvent[] = [];
  const traced = tracedFetch(trace);
  const U = await makeUser(traced);
  const context: ServiceContext = { ...ctx(U, options), admin: createClient(URL_, SECRET, { ...noPersist, global: { fetch: traced } }), log: (event, fields) => { events.push({ event, fields }); } };
  const reset = () => { trace.length = 0; events.length = 0; };
  const diagnose = async (result: Result, doc: { id: string; path: string }): Promise<Diagnosis> => {
    const requests = trace.map(formatTrace);
    const row = await rowOf(doc.id).catch(() => null);
    const file = await admin.storage.from("source-materials").exists(doc.path).then((r) => r.data === true, () => null);
    return { outcome: classifyOutcome(result, events), code: result.ok ? (result.data.error?.code ?? null) : result.error.code, finalStatus: row?.processing_status ?? null, databaseConfirmed: row !== null, fileExists: file, events: events.map(formatEvent), requests };
  };
  return { U, context, events, trace, reset, diagnose };
}
type Result = Awaited<ReturnType<typeof processDocument>>;
/** Still `uploaded`, retryable, with the database's wait in seconds. */
function assertReturned(result: Result, seconds: number, code = "SERVER_BUSY") {
  assert.ok(result.ok && result.data.status === "uploaded" && result.data.error?.code === code && result.data.error.retryable, JSON.stringify(result));
  assert.ok(Math.abs((result.data.retryAfterSeconds ?? 0) - seconds) <= 2, `expected ~${seconds} s: ${JSON.stringify(result)}`);
}
/** Waits out a short cooldown by the database's clock. */
async function waitCooldown(id: string) {
  for (;;) {
    const { data } = await admin.from("source_documents").select("retry_after").eq("id", id).single();
    const left = data?.retry_after ? Date.parse(data.retry_after as string) - Date.now() : 0;
    if (left <= 0) break;
    assert.ok(left < 60_000, "only short cooldowns are waited out");
    await new Promise((r) => setTimeout(r, left + 250));
  }
  await new Promise((r) => setTimeout(r, 1_500)); // this machine's clock may be behind the database's
}
/** What a teacher does on a slow connection: wait and retry while the download itself is the problem. */
async function processRetryingDownloads(context: ServiceContext, id: string, attempts = 4): Promise<Result> {
  for (let attempt = 1; ; attempt++) {
    const result = await processDocument(context, id);
    if (attempt === attempts || !result.ok || result.data.error?.code !== "STORAGE_UNAVAILABLE") return result;
    assert.equal((await rowOf(id))?.processing_status, "uploaded", "slow download: never failed");
    console.log(`  slow download (attempt ${attempt}): handed back; waiting ${result.data.retryAfterSeconds} s`);
    await waitCooldown(id);
  }
}
const rowOf = async (id: string) => (await admin.from("source_documents").select("processing_status, processing_error").eq("id", id).single()).data;
const objectExists = async (path: string) => (await admin.storage.from("source-materials").exists(path)).data === true;
const extractCount = async (id: string) => (await admin.from("document_extracts").select("source_document_id").eq("source_document_id", id)).data?.length ?? -1;
const MiB = 1024 * 1024;

after(async () => {
  for (const userId of createdUsers) {
    const { data: folders } = await admin.storage.from("source-materials").list(userId);
    for (const folder of folders ?? []) {
      const { data: objects } = await admin.storage.from("source-materials").list(`${userId}/${folder.name}`);
      const paths = (objects ?? []).map((o) => `${userId}/${folder.name}/${o.name}`);
      if (paths.length) await admin.storage.from("source-materials").remove(paths);
    }
    await admin.auth.admin.deleteUser(userId);
  }
  const left = (await Promise.all(createdUsers.map((id) => admin.auth.admin.getUserById(id)))).filter((r) => r.data?.user).length;
  console.log(`  cleanup: ${createdUsers.length} test users; users left ${left}`);
  assert.equal(left, 0);
  assert.equal(extractionSlotsInUse(), 0);
});

describe("worker failures through the document service", () => {
  test("hung worker: hard timeout → handed back (never failed, never left processing), object kept, slot released, CPU logged", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, new TextEncoder().encode("HANG".padEnd(200, " ")));
    const run = recorded(U, { workerUrl: FAULT, extractionDeadlineMs: 200 });
    assertReturned(await processDocument(run.context, doc.id), 15);
    const logged = run.get("extraction.failed");
    assert.equal(logged?.code, "TIMEOUT");
    assert.ok("cpuRatio" in (logged ?? {}) && "sampleAgeMs" in (logged ?? {}) && Number(logged?.wallMs) > 0, JSON.stringify(logged));
    assert.deepEqual(await rowOf(doc.id), { processing_status: "uploaded", processing_error: null });
    assert.equal(await objectExists(doc.path), true);
    assert.equal(extractionSlotsInUse(), 0);
    const again = await processDocument(ctx(U), doc.id);
    assert.ok(again.ok && again.data.error?.code === "RETRY_COOLDOWN" && (again.data.retryAfterSeconds ?? 0) > 0, JSON.stringify(again));
  });

  test("crashing worker → worker lost: handed back, counted separately; startup failure → infrastructure", async () => {
    const U = await makeUser();
    const crash = await uploadedDoc(U, new TextEncoder().encode("CRASH".padEnd(200, " ")));
    const run = recorded(U, { workerUrl: FAULT });
    assertReturned(await processDocument(run.context, crash.id), 15);
    assert.equal(run.get("document.returned")?.cause, "worker_lost");
    assert.deepEqual((await admin.from("source_documents").select("lost_worker_count, infra_streak, memory_release_count").eq("id", crash.id).single()).data, { lost_worker_count: 1, infra_streak: 0, memory_release_count: 0 });
    const start = await uploadedDoc(U, makePdf([["Startup", LESSON]]));
    const run2 = recorded(U, { workerUrl: new URL("data:text/javascript,throw new Error('startup')") });
    assertReturned(await processDocument(run2.context, start.id), 15);
    assert.equal(run2.get("document.returned")?.cause, "infrastructure");
    assert.deepEqual((await admin.from("source_documents").select("lost_worker_count, infra_streak").eq("id", start.id).single()).data, { lost_worker_count: 0, infra_streak: 1 });
    assert.ok((await objectExists(crash.path)) && (await objectExists(start.path)));
  });

  test("invalid worker reply → worker lost; never marked ready", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, new TextEncoder().encode("INVALID:2".padEnd(200, " "))); // 100,001-char text
    assertReturned(await processDocument(ctx(U, { workerUrl: FAULT }), doc.id), 15);
    assert.equal(await extractCount(doc.id), 0);
  });

  test("saturated instance → SERVER_BUSY (retryable), document NOT claimed; later retry → ready", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Busy", LESSON]]));
    const held = await Promise.all(Array.from({ length: WORKER_LIMITS.maxConcurrentWorkers }, () => acquireExtractionSlot(0)));
    let busy;
    try {
      busy = await processDocument(ctx(U, { slotWaitMs: 100 }), doc.id);
    } finally {
      held.forEach((slot) => slot?.release());
    }
    assert.ok(busy.ok && busy.data.status === "uploaded" && busy.data.error?.code === "SERVER_BUSY" && busy.data.error.retryable, JSON.stringify(busy));
    assert.equal((await rowOf(doc.id))?.processing_status, "uploaded", "not claimed while busy");
    const retry = await processDocument(ctx(U), doc.id);
    assert.ok(retry.ok && retry.data.status === "ready", JSON.stringify(retry));
  });
});

describe("memory protection through the document service (real worker, valid PDFs)", () => {
  // 2 MiB keeps the download short on slow connections; the 8 MiB page is covered locally.
  test("dense PDF, artificial 200 ms deadline, real worker: handed back with CPU logged (a timeout is never permanent)", async () => {
    const U = await makeUser();
    const dense = densePdfPage(2);
    assert.equal(new TextDecoder().decode(dense.slice(0, 5)), "%PDF-", "a real PDF signature");
    const doc = await uploadedDoc(U, dense);
    const run = recorded(U, { extractionDeadlineMs: 200 });
    const result = await processRetryingDownloads(run.context, doc.id);
    assert.ok(result.ok && result.data.status === "uploaded" && result.data.error?.code === "SERVER_BUSY" && (result.data.retryAfterSeconds ?? 0) > 0, JSON.stringify(result));
    assert.equal(run.get("extraction.failed")?.plan, "infrastructure");
    assert.equal((await rowOf(doc.id))?.processing_status, "uploaded");
    assert.equal(await objectExists(doc.path), true);
    assert.equal(await extractCount(doc.id), 0);
    assert.equal(extractionSlotsInUse(), 0);
  });

  test("the same dense PDF with the normal extraction budget → ready", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, densePdfPage(2));
    const result = await processRetryingDownloads(ctx(U), doc.id);
    assert.ok(result.ok && result.data.status === "ready", JSON.stringify(result));
  });

  test("compressed PDF memory bomb (~1 MiB file → 1 GiB decoded): LIMITS_EXCEEDED recorded, object deleted; retry stays failed", async () => {
    const bomb = flateBombPdf(1024);
    const run = await diagnosed();
    const U = run.U;
    const doc = await uploadedDoc(U, bomb);
    run.reset();
    const start = process.memoryUsage.rss();
    let peak = start;
    const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage.rss())), 5);
    const result = await processRetryingDownloads(run.context, doc.id);
    clearInterval(sampler);
    const report = await run.diagnose(result, doc);
    console.log(`  bomb diagnosis: ${formatDiagnosis(report)}`);
    assert.equal(report.outcome, "permanent_extraction_failure", formatDiagnosis(report));
    assert.ok(report.databaseConfirmed && report.finalStatus === "failed" && report.fileExists === false, formatDiagnosis(report));
    assert.ok(result.ok && result.data.status === "failed" && result.data.error?.code === "LIMITS_EXCEEDED", formatDiagnosis(report));
    assert.equal(result.ok && result.data.error?.retryable, false);
    assert.deepEqual(await rowOf(doc.id), { processing_status: "failed", processing_error: "LIMITS_EXCEEDED" });
    assert.equal(await objectExists(doc.path), false);
    assert.equal(await extractCount(doc.id), 0);
    assert.equal(extractionSlotsInUse(), 0);
    const growth = Math.round((peak - start) / MiB);
    assert.ok(growth < 512 + 384, `peak growth ${growth} MiB`);
    const again = await processDocument(ctx(U), doc.id);
    assert.ok(again.ok && again.data.status === "failed" && again.data.error?.code === "LIMITS_EXCEEDED", "retry is idempotent");
    console.log(`  1 GiB-decoding PDF via service: failed LIMITS_EXCEEDED; process rss ${Math.round(start / MiB)} MiB → peak +${growth} MiB`);
  });

  test("high baseline memory → SERVER_BUSY (retryable), NOT claimed, no worker started; retry later → ready", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Memory", LESSON]]));
    const high = { ...MEMORY_LIMITS, readRss: () => MEMORY_LIMITS.admissionRssBytes + 64 * MiB };
    // A worker URL that cannot load proves no worker was started (that would record INTERNAL_ERROR).
    const busy = await processDocument(ctx(U, { memory: high, workerUrl: new URL("./does-not-exist.ts", import.meta.url) }), doc.id);
    assert.ok(busy.ok && busy.data.status === "uploaded" && busy.data.error?.code === "SERVER_BUSY" && busy.data.error.retryable, JSON.stringify(busy));
    assert.deepEqual(await rowOf(doc.id), { processing_status: "uploaded", processing_error: null });
    assert.equal(extractionSlotsInUse(), 0);
    const retry = await processDocument(ctx(U), doc.id);
    assert.ok(retry.ok && retry.data.status === "ready", JSON.stringify(retry));
  });

  test("ordinary PDF and DOCX still succeed end to end", async () => {
    const U = await makeUser();
    const pdf = await uploadedDoc(U, makePdf([["Grade 3 Science", LESSON], ["Parts of a plant."]]));
    const docx = await uploadedDoc(U, makeDocx({ body: para("Lesson") + para(LESSON) }), "docx");
    for (const doc of [pdf, docx]) {
      const result = await processDocument(ctx(U), doc.id);
      assert.ok(result.ok && result.data.status === "ready" && (result.data.extract?.charCount ?? 0) > 50, JSON.stringify(result));
      assert.equal(await objectExists(doc.path), true, "ready documents keep their object");
    }
  });
});

describe("total processing budget", () => {
  test("not enough time left to extract → SERVER_BUSY without claiming or downloading", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Budget", LESSON]]));
    // Budget below finalize reserve + min extraction + grace: the download is not even started.
    const tooShort = PROCESSING_BUDGET.finalizeReserveMs + PROCESSING_BUDGET.minExtractionMs;
    const result = await processDocument(ctx(U, { processingBudgetMs: tooShort }), doc.id);
    assert.ok(result.ok && result.data.status === "uploaded" && result.data.error?.retryable, JSON.stringify(result));
    assert.equal((await rowOf(doc.id))?.processing_status, "uploaded", "not claimed");
    const retry = await processDocument(ctx(U), doc.id);
    assert.ok(retry.ok && retry.data.status === "ready", JSON.stringify(retry));
  });

  test("less than the full 20 s + claim reserve left → not claimed, file kept, retryable", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, new TextEncoder().encode("HANG".padEnd(200, " ")));
    const run = recorded(U, { workerUrl: FAULT, processingBudgetMs: 25_000 }); // the old 3 s rule would have claimed this
    const result = await processDocument(run.context, doc.id);
    assert.ok(result.ok && result.data.status === "uploaded" && result.data.error?.retryable, JSON.stringify(result));
    assert.deepEqual(await rowOf(doc.id), { processing_status: "uploaded", processing_error: null });
    assert.equal(await objectExists(doc.path), true);
  });

  test("a stalled Storage download is really aborted (signal reaches fetch) and stays retryable", async () => {
    let downloads = 0;
    let aborted = 0;
    let stall = true;
    const stallingFetch: typeof fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!stall || !url.includes("/storage/v1/object/source-materials/") || (init?.method ?? "GET") !== "GET") return fetch(input, init);
      downloads += 1;
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (!signal) return; // would hang forever: the assertion below catches it
        signal.addEventListener("abort", () => {
          aborted += 1;
          reject(signal.reason);
        }, { once: true });
      });
    };
    const U = await makeUser(stallingFetch);
    const doc = await uploadedDoc(U, makePdf([["Stall", LESSON]]));
    // 40 s budget: the download may run until 31.5 s are left, then it is aborted and handed back.
    const started = Date.now();
    const result = await processDocument(ctx(U, { processingBudgetMs: 40_000, downloadAttempts: 3 }), doc.id);
    const elapsed = Date.now() - started;
    assertReturned(result, 15, "STORAGE_UNAVAILABLE");
    assert.ok(downloads >= 1 && aborted === downloads, `downloads ${downloads}, aborted ${aborted}`);
    assert.ok(elapsed < 12_000, `returned after ${elapsed} ms`);
    assert.equal((await rowOf(doc.id))?.processing_status, "uploaded", "handed back");
    assert.equal(await objectExists(doc.path), true, "file kept");
    const before = downloads;
    const cooling = await processDocument(ctx(U), doc.id);
    assert.ok(cooling.ok && cooling.data.error?.code === "RETRY_COOLDOWN" && downloads === before, "no download during the cooldown");
    stall = false; // the connection recovers
    await waitCooldown(doc.id);
    const retry = await processDocument(ctx(U), doc.id);
    assert.ok(retry.ok && retry.data.status === "ready", JSON.stringify(retry));
    console.log(`  stalled download: ${downloads} attempt(s), all aborted; STORAGE_UNAVAILABLE after ${elapsed} ms`);
  });
});

describe("hand-back reliability (same token and epoch, backoff, fresh reads)", () => {
  type Call = { attempt: unknown; epoch: unknown; at: number };
  /** An admin client whose hand-back RPC goes through `wrap`; records the token and epoch of every call. */
  function handBackWith(wrap: (call: () => Promise<Response>, n: number) => Promise<Response>, rpc = "svc_return_document_attempt") {
    const calls: Call[] = [];
    const f: typeof fetch = async (input, init) => {
      if (!String(input instanceof Request ? input.url : input).endsWith(`/rpc/${rpc}`)) return fetch(input, init);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ attempt: body.p_attempt, epoch: body.p_expected_epoch, at: Date.now() });
      return wrap(() => fetch(input, init), calls.length);
    };
    return { client: createClient(URL_, SECRET, { ...noPersist, global: { fetch: f } }), calls };
  }
  const down = async (): Promise<Response> => { throw new TypeError("fetch failed (simulated)"); };
  const lost = async (call: () => Promise<Response>): Promise<Response> => { await call(); throw new TypeError("reply lost (simulated)"); };
  const sameCall = (calls: Call[]) => new Set(calls.map((c) => `${c.attempt}/${c.epoch}`)).size === 1;
  const counters = async (id: string) => (await admin.from("source_documents").select("processing_status, processing_attempt, processing_epoch, infra_streak, lost_worker_count, memory_release_count").eq("id", id).single()).data;
  const startupFailure = new URL("data:text/javascript,throw new Error('startup')"); // → infrastructure hand-back

  test("an interruption of several seconds is survived: one hand-back, no lost worker, no second attempt", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Outage", LESSON]]));
    let firstAt = 0;
    const a = handBackWith((call) => { firstAt ||= Date.now(); return Date.now() - firstAt < 4_000 ? down() : call(); });
    const run = recorded(U, { workerUrl: startupFailure, retryDelayMs: undefined }, a.client); // real backoff
    assertReturned(await processDocument(run.context, doc.id), 15);
    assert.ok(a.calls.length >= 4 && sameCall(a.calls), JSON.stringify(a.calls.length));
    assert.ok(a.calls.at(-1)!.at - a.calls[0].at >= 4_000, "spread over the interruption");
    assert.deepEqual(await counters(doc.id), { processing_status: "uploaded", processing_attempt: null, processing_epoch: 1, infra_streak: 1, lost_worker_count: 0, memory_release_count: 0 });
    assert.equal(run.names().filter((n) => n === "record.failed").length, a.calls.length - 1);
  });

  test("reply lost although it committed → recognised by the fresh read; counted once", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Lost reply", LESSON]]));
    const a = handBackWith((call, n) => (n === 1 ? lost(call) : call()));
    const run = recorded(U, { workerUrl: startupFailure }, a.client);
    assertReturned(await processDocument(run.context, doc.id), 15);
    assert.equal(run.get("document.returned")?.outcome, "not_current");
    assert.equal(run.get("document.handback_confirmed")?.status, "uploaded");
    assert.equal((await counters(doc.id))?.infra_streak, 1, "not counted twice");
    const b = await uploadedDoc(U, makePdf([["All lost", LESSON]]));
    const all = handBackWith(lost); // every reply lost
    assertReturned(await processDocument(recorded(U, { workerUrl: startupFailure }, all.client).context, b.id), 15);
    assert.ok(sameCall(all.calls));
    assert.equal((await counters(b.id))?.infra_streak, 1, "not counted twice");
  });

  test("memory release: lost reply is counted once; an interruption is survived", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, new TextEncoder().encode("SLOW:3000".padEnd(200, " ")));
    const a = handBackWith((call, n) => (n === 1 ? lost(call) : n === 2 ? down() : call()), "svc_release_document_processing");
    const result = await processDocument(recorded(U, { workerUrl: FAULT, memory: phasedMemory({ spike: "extraction" }) }, a.client).context, doc.id);
    assert.ok(result.ok && result.data.status === "uploaded" && result.data.error?.code === "SERVER_BUSY", JSON.stringify(result));
    const c = await counters(doc.id);
    assert.deepEqual([c?.memory_release_count, c?.infra_streak, c?.lost_worker_count], [1, 0, 0]);
  });

  test("every attempt fails → retryable INTERNAL_ERROR, still exactly our attempt, file kept, bounded; slot free", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Down", LESSON]]));
    const a = handBackWith(down);
    const run = recorded(U, { workerUrl: startupFailure, retryDelayMs: undefined, processingBudgetMs: 45_000 }, a.client);
    const started = Date.now();
    let slotsDuringRetries = -1;
    const watch = setInterval(() => { if (a.calls.length >= 2) slotsDuringRetries = Math.max(slotsDuringRetries, extractionSlotsInUse()); }, 50);
    const result = await processDocument(run.context, doc.id);
    clearInterval(watch);
    const elapsed = Date.now() - started;
    assert.ok(!result.ok && result.error.code === "INTERNAL_ERROR" && result.error.retryable, JSON.stringify(result));
    assert.equal(classifyOutcome(result, run.names().map((event) => ({ event, fields: {} }))), "failed_handback");
    assert.ok(a.calls.length >= 6 && sameCall(a.calls) && elapsed < 45_000, `${a.calls.length} calls in ${elapsed} ms`);
    assert.equal(slotsDuringRetries, 0, "the worker slot is free while the hand-back is retried");
    const c = await counters(doc.id);
    assert.deepEqual([c?.processing_status, c?.processing_attempt, c?.infra_streak, c?.lost_worker_count], ["processing", a.calls[0].attempt, 0, 0]);
    assert.equal(await objectExists(doc.path), true);
    console.log(`  hand-back down: ${a.calls.length} identical calls over ${a.calls.at(-1)!.at - a.calls[0].at} ms, finished after ${elapsed} ms`);
  });

  test("little time left: stops within the budget, with at least one attempt", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, new TextEncoder().encode("HANG".padEnd(200, " ")));
    const a = handBackWith(down);
    const started = Date.now();
    const result = await processDocument(recorded(U, { workerUrl: FAULT, processingBudgetMs: 38_500, retryDelayMs: undefined }, a.client).context, doc.id);
    assert.ok(!result.ok || result.data.error?.code === "SERVER_BUSY", JSON.stringify(result)); // SERVER_BUSY: too slow to claim at all
    assert.ok(Date.now() - started < 40_000, `${Date.now() - started} ms`);
    if (!result.ok) assert.ok(a.calls.length >= 1 && sameCall(a.calls));
  });

  test("a newer attempt appeared during the interruption → never touched", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Newer", LESSON]]));
    const newer = randomUUID();
    const a = handBackWith(async (call, n) => {
      if (n > 1) return call();
      const { processing_attempt: ours } = (await counters(doc.id))!;
      const back = await admin.rpc("svc_return_document_attempt", { p_user_id: U.id, p_document_id: doc.id, p_attempt: ours, p_expected_epoch: 0, p_cause: "infrastructure" });
      assert.equal(back.error, null);
      await admin.from("source_documents").update({ retry_after: null }).eq("id", doc.id);
      assert.equal((await admin.rpc("svc_claim_document_attempt", { p_user_id: U.id, p_document_id: doc.id, p_attempt: newer, p_expected_epoch: 1 })).error, null);
      return down();
    });
    const result = await processDocument(recorded(U, { workerUrl: startupFailure }, a.client).context, doc.id);
    assert.ok(result.ok && result.data.status === "processing" && result.data.error?.code === "PROCESSING_IN_PROGRESS", JSON.stringify(result));
    const c = await counters(doc.id);
    assert.deepEqual([c?.processing_status, c?.processing_attempt, c?.processing_epoch, c?.infra_streak], ["processing", newer, 2, 1]);
  });

  test("deletion began during the interruption → deletion wins", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Deleted", LESSON]]));
    const a = handBackWith(async (call, n) => {
      if (n > 1) return call();
      const p = (await admin.from("source_documents").select("presentation_id").eq("id", doc.id).single()).data?.presentation_id as string;
      assert.equal((await admin.rpc("svc_begin_presentation_deletion", { p_user_id: U.id, p_presentation_id: p })).error, null);
      return down();
    });
    const result = await processDocument(recorded(U, { workerUrl: startupFailure }, a.client).context, doc.id);
    assert.ok(result.ok && result.data.status === "deleting", JSON.stringify(result));
    assert.equal((await counters(doc.id))?.processing_status, "deleting");
  });

  test("a failure that belongs to the file survives an interruption too (recorded once, file removed after the read)", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, new TextEncoder().encode("%PDF-1.7\n" + "garbage ".repeat(60)));
    const a = handBackWith((call, n) => (n <= 3 ? down() : call()), "svc_fail_document_attempt");
    const result = await processDocument(recorded(U, { retryDelayMs: undefined }, a.client).context, doc.id);
    assert.ok(result.ok && result.data.status === "failed" && result.data.error?.code === "MALFORMED_DOCUMENT", JSON.stringify(result));
    assert.ok(a.calls.length === 4 && sameCall(a.calls));
    assert.equal(await objectExists(doc.path), false);
  });
});

describe("TASK 005.7.3: authentication-inclusive deadline and post-claim admission", () => {
  test("time spent authenticating consumes the same processing budget", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Auth budget", LESSON]]));
    const budgetMs = 41_000; // 4.5 s before the claim reserve (finalize 10 + extraction 20 + grace 1.5 + claim 2 + download 3)
    // Slow authentication (5 s): only ~36 s left afterwards, below the 36.5 s reserve, so the
    // download is never started and nothing is claimed.
    let authEndedAfterMs = 0;
    const started = Date.now();
    const slow = await processDocumentAuthenticated(async () => {
      await new Promise((r) => setTimeout(r, 5_000));
      authEndedAfterMs = Date.now() - started;
      return ctx(U);
    }, doc.id, budgetMs);
    assert.ok(authEndedAfterMs >= 5_000);
    assert.ok(slow.ok && slow.data.status === "uploaded" && slow.data.error?.code === "SERVER_BUSY" && slow.data.error.retryable, JSON.stringify(slow));
    assert.equal((await rowOf(doc.id))?.processing_status, "uploaded", "not claimed");
    // Same budget, instant authentication → processed normally.
    const fast = await processDocumentAuthenticated(async () => ctx(U), doc.id, budgetMs);
    assert.ok(fast.ok && fast.data.status === "ready", JSON.stringify(fast));
    console.log(`  41 s budget: 5 s auth → not started (SERVER_BUSY, retryable); instant auth → ready`);
  });

  test("memory rises between admission and worker start (after the claim): extraction still runs, document NOT failed", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Race", LESSON]]));
    // The service's admission check (first read) sees 100 MiB; every later read sees 900 MiB:
    // above admission (768) but below the absolute ceiling (1,280). Before TASK 005.7.3 the
    // worker's own admission check refused here → claimed document failed with TIMEOUT.
    let reads = 0;
    const memory = { ...MEMORY_LIMITS, readRss: () => (reads++ === 0 ? 100 * MiB : 900 * MiB) };
    const result = await processDocument(ctx(U, { memory }), doc.id);
    assert.ok(reads >= 2, "admission and watchdog both read RSS");
    assert.ok(result.ok && result.data.status === "ready", JSON.stringify(result));
    assert.deepEqual(await rowOf(doc.id), { processing_status: "ready", processing_error: null });
    assert.equal(extractionSlotsInUse(), 0);
  });
});

describe("retryable memory-pressure releases and idempotent claims (requires migration 0900)", () => {
  const releaseState = async (id: string) =>
    (await admin.from("source_documents").select("processing_status, processing_error, processing_attempt, memory_release_count").eq("id", id).single()).data;
  const quota = async (U: { db: SupabaseClient }) => JSON.stringify((await U.db.rpc("my_upload_quota")).data);

  const slowBody = () => new TextEncoder().encode("SLOW:3000".padEnd(200, " "));
  const shared = () => phasedMemory({ spike: "extraction" });
  const CLEAN = { processing_error: null, processing_attempt: null };

  test("spike BEFORE the claim → SERVER_BUSY, never claimed, count 0", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, slowBody());
    const run = recorded(U, { workerUrl: FAULT, memory: phasedMemory({ spike: "admission" }) });
    const result = await processDocument(run.context, doc.id);
    assert.ok(result.ok && result.data.status === "uploaded" && result.data.error?.code === "SERVER_BUSY", JSON.stringify(result));
    assert.deepEqual(run.names(), ["extraction.memory_busy"]);
    assert.deepEqual(await releaseState(doc.id), { processing_status: "uploaded", ...CLEAN, memory_release_count: 0 });
    assert.equal(await objectExists(doc.path), true);
  });

  test("spike DURING extraction → released (count 1), object kept, quota unchanged; manual retry → ready", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, slowBody());
    const before = await quota(U);
    const run = recorded(U, { workerUrl: FAULT, memory: shared() });
    const released = await processDocument(run.context, doc.id);
    assert.ok(released.ok && released.data.status === "uploaded" && released.data.error?.code === "SERVER_BUSY" && released.data.error.retryable, JSON.stringify(released));
    assert.deepEqual(run.names(), ["extraction.memory_pressure", "document.memory_release"]);
    assert.equal(run.get("extraction.memory_pressure")?.attribution, "measured");
    assert.equal(run.get("document.memory_release")?.outcome, "released");
    assert.deepEqual(await releaseState(doc.id), { processing_status: "uploaded", ...CLEAN, memory_release_count: 1 });
    assert.equal(await objectExists(doc.path), true);
    assert.equal(await quota(U), before, "quota unchanged");
    const retry = await processDocument(ctx(U, { workerUrl: FAULT }), doc.id);
    assert.ok(retry.ok && retry.data.status === "ready", JSON.stringify(retry));
  });

  test("spike between the claim and the worker baseline → one release, object kept", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, slowBody());
    const run = recorded(U, { workerUrl: FAULT, memory: phasedMemory({ spike: "baseline" }) });
    const result = await processDocument(run.context, doc.id);
    assert.ok(result.ok && result.data.error?.code === "SERVER_BUSY", JSON.stringify(result));
    assert.deepEqual(run.names(), ["extraction.memory_pressure", "document.memory_release"]);
    assert.equal((await releaseState(doc.id))?.memory_release_count, 1);
    assert.equal(await objectExists(doc.path), true);
  });

  test("document-caused (worker ≥ 256 MiB) → permanent LIMITS_EXCEEDED, count 0", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, slowBody());
    const run = recorded(U, { workerUrl: FAULT, memory: phasedMemory({ spike: "extraction", workerBytes: 300 * MiB }) });
    const blamed = await processDocument(run.context, doc.id);
    assert.ok(blamed.ok && blamed.data.status === "failed" && blamed.data.error?.code === "LIMITS_EXCEEDED", JSON.stringify(blamed));
    assert.deepEqual(run.names(), ["extraction.failed"]);
    assert.deepEqual(await releaseState(doc.id), { processing_status: "failed", processing_error: "LIMITS_EXCEEDED", processing_attempt: null, memory_release_count: 0 });
    assert.equal(await objectExists(doc.path), false);
  });

  test("memory pressure three times: never failed; the third waits six hours; file kept", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, slowBody());
    for (let i = 1; i <= 2; i++) {
      const run = recorded(U, { workerUrl: FAULT, memory: shared() });
      const r = await processDocument(run.context, doc.id);
      assert.ok(r.ok && r.data.status === "uploaded" && r.data.error?.code === "SERVER_BUSY", `release ${i}: ${JSON.stringify(r)}`);
      assert.equal(run.get("document.memory_release")?.outcome, "released");
      assert.equal((await releaseState(doc.id))?.memory_release_count, i);
    }
    const run = recorded(U, { workerUrl: FAULT, memory: shared() });
    const third = await processDocument(run.context, doc.id);
    assert.equal(run.get("document.memory_release")?.outcome, "cap_reached");
    assertReturned(third, 6 * 3600);
    assert.equal((await releaseState(doc.id))?.memory_release_count, 2);
    assert.equal(await objectExists(doc.path), true, "file kept");
    const again = await processDocument(ctx(U, { workerUrl: FAULT }), doc.id);
    assert.ok(again.ok && again.data.error?.code === "RETRY_COOLDOWN" && (again.data.retryAfterSeconds ?? 0) > 21_000, JSON.stringify(again));
  });

  /** Wraps the admin client's fetch for one RPC. */
  const adminWith = (rpc: string, wrap: (call: () => Promise<Response>, n: number) => Promise<Response>) => {
    let n = 0;
    const f: typeof fetch = async (input, init) => (String(input instanceof Request ? input.url : input).endsWith(`/rpc/${rpc}`) ? wrap(() => fetch(input, init), (n += 1)) : fetch(input, init));
    return { client: createClient(URL_, SECRET, { ...noPersist, global: { fetch: f } }), calls: () => n };
  };
  const lostReply = async (call: () => Promise<Response>): Promise<Response> => {
    await call(); // committed
    throw new TypeError("fetch failed (reply lost)");
  };

  test("lost claim reply → the same token is recognised → ready", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Lost claim", LESSON]]));
    const a = adminWith("svc_claim_document_attempt", (call, n) => (n === 1 ? lostReply(call) : call()));
    const result = await processDocument(recorded(U, {}, a.client).context, doc.id);
    assert.ok(result.ok && result.data.status === "ready" && a.calls() === 2, JSON.stringify(result));
  });

  test("claim never answers → cancelled or handed back; a late duplicate can't land; retry → ready", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Silent claim", LESSON]]));
    const a = adminWith("svc_claim_document_attempt", lostReply); // commits every time, never answers
    const run = recorded(U, {}, a.client);
    assertReturned(await processDocument(run.context, doc.id), 15);
    assert.equal(run.get("document.returned")?.outcome, "returned");
    const b = await uploadedDoc(U, makePdf([["Never landed", LESSON]]));
    const none = adminWith("svc_claim_document_attempt", async () => { throw new TypeError("fetch failed"); });
    const run2 = recorded(U, {}, none.client);
    assertReturned(await processDocument(run2.context, b.id), 15);
    assert.equal(run2.get("document.returned")?.outcome, "cancelled");
    await waitCooldown(doc.id);
    const retry = await processDocument(ctx(U), doc.id);
    assert.ok(retry.ok && retry.data.status === "ready", JSON.stringify(retry));
  });

  test("lost save reply → already_saved → ready, one extract; save down → handed back, file kept, retry → ready", async () => {
    const U = await makeUser();
    const lost = await uploadedDoc(U, makePdf([["Lost save", LESSON]]));
    const a = adminWith("svc_save_document_attempt", (call, n) => (n === 1 ? lostReply(call) : call()));
    const r1 = await processDocument(recorded(U, {}, a.client).context, lost.id);
    assert.ok(r1.ok && r1.data.status === "ready" && (await extractCount(lost.id)) === 1, JSON.stringify(r1));
    const down = await uploadedDoc(U, makePdf([["Save down", LESSON]]));
    const b = adminWith("svc_save_document_attempt", async () => { throw new TypeError("fetch failed"); });
    assertReturned(await processDocument(recorded(U, {}, b.client).context, down.id), 15);
    assert.equal(await objectExists(down.path), true);
    await waitCooldown(down.id);
    const r2 = await processDocument(ctx(U), down.id);
    assert.ok(r2.ok && r2.data.status === "ready", JSON.stringify(r2));
  });

  test("two tabs at once: one attempt, one extract", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Two tabs", LESSON]]));
    const results = await Promise.all([processDocument(ctx(U), doc.id), processDocument(ctx(U), doc.id)]);
    assert.ok(results.some((r) => r.ok && r.data.status === "ready"), JSON.stringify(results));
    assert.equal(await extractCount(doc.id), 1);
    assert.equal((await admin.from("source_documents").select("processing_epoch").eq("id", doc.id).single()).data?.processing_epoch, 1, "claimed once");
  });

  test("presentation deletion during extraction: nothing saved, nothing restored, no unrelated file touched", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, slowBody());
    const other = await uploadedDoc(U, makePdf([["Other", LESSON]]));
    const presentationId = (await admin.from("source_documents").select("presentation_id").eq("id", doc.id).single()).data?.presentation_id as string;
    const running = processDocument(ctx(U, { workerUrl: FAULT }), doc.id);
    for (let i = 0; i < 60 && (await rowOf(doc.id))?.processing_status !== "processing"; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal((await admin.rpc("svc_begin_presentation_deletion", { p_user_id: U.id, p_presentation_id: presentationId })).error, null);
    await admin.storage.from("source-materials").remove([doc.path]); // file removed while the worker runs
    const result = await running;
    assert.ok(result.ok && result.data.status === "deleting" && result.data.error?.code === "DELETING" && !result.data.error.retryable, JSON.stringify(result));
    assert.equal((await rowOf(doc.id))?.processing_status, "deleting");
    assert.equal(await extractCount(doc.id), 0);
    const again = await processDocument(ctx(U), doc.id);
    assert.ok(again.ok && again.data.status === "deleting", "not retryable");
    assert.equal((await admin.rpc("svc_finish_presentation_deletion", { p_user_id: U.id, p_presentation_id: presentationId })).data, true);
    assert.equal(await objectExists(other.path), true, "another presentation's file is untouched");
  });

  test("file removed during the download by a deletion → deletion wins; no UPLOAD_MISSING", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Race", LESSON]]));
    const presentationId = (await admin.from("source_documents").select("presentation_id").eq("id", doc.id).single()).data?.presentation_id as string;
    const a = adminWith("svc_claim_document_attempt", async (call) => {
      const reply = await call();
      await admin.rpc("svc_begin_presentation_deletion", { p_user_id: U.id, p_presentation_id: presentationId });
      await admin.storage.from("source-materials").remove([doc.path]);
      return reply;
    });
    const result = await processDocument(recorded(U, {}, a.client).context, doc.id);
    assert.ok(result.ok && result.data.status === "deleting", JSON.stringify(result));
    assert.deepEqual(await rowOf(doc.id), { processing_status: "deleting", processing_error: null });
  });

  test("API roles cannot call the release RPC or reset the counter", async () => {
    const U = await makeUser();
    const doc = await uploadedDoc(U, makePdf([["Grants", LESSON]]));
    const call = await U.db.rpc("svc_release_document_processing", { p_user_id: U.id, p_document_id: doc.id, p_attempt: doc.id });
    assert.ok(call.error, "teacher session refused");
    for (const [fn, args] of [
      ["svc_claim_document_attempt", { p_attempt: doc.id, p_expected_epoch: 0 }],
      ["svc_return_document_attempt", { p_attempt: doc.id, p_expected_epoch: 0, p_cause: "infrastructure" }],
      ["svc_save_document_attempt", { p_attempt: doc.id, p_text: "x", p_page_count: 1, p_is_truncated: false, p_extractor_version: "x" }],
    ] as const) assert.ok((await U.db.rpc(fn, { p_user_id: U.id, p_document_id: doc.id, ...args })).error, fn);
    assert.ok((await U.db.from("source_documents").update({ retry_after: null }).eq("id", doc.id).select()).data?.length !== 1, "cooldown not writable");
    const update = await U.db.from("source_documents").update({ memory_release_count: 0 }).eq("id", doc.id).select();
    assert.ok(update.error || (update.data ?? []).length === 0, "no update grant");
  });
});
