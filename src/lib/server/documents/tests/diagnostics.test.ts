import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { classifyOutcome, formatEvent, formatTrace, operationName, tracedFetch, type TraceEntry } from "./diagnostics.ts";

const e = (event: string) => ({ event, fields: {} });
const internal = { ok: false, error: { code: "INTERNAL_ERROR", retryable: true } } as const;
const data = (status: string, error?: { code: string; retryable: boolean }, cleanupPending?: boolean) => ({ ok: true, data: { status, error, cleanupPending } }) as const;

describe("test diagnostics", () => {
  test("outcomes are told apart; INTERNAL_ERROR is never a success", () => {
    assert.equal(classifyOutcome(data("ready"), []), "success");
    assert.equal(classifyOutcome(data("failed", { code: "LIMITS_EXCEEDED", retryable: false }), []), "permanent_extraction_failure");
    assert.equal(classifyOutcome(data("failed", { code: "LIMITS_EXCEEDED", retryable: false }, true), []), "cleanup_pending");
    assert.equal(classifyOutcome(data("uploaded", { code: "STORAGE_UNAVAILABLE", retryable: true }), []), "retryable_infrastructure_failure");
    assert.equal(classifyOutcome(internal, [e("document.handback_not_recorded")]), "failed_handback");
    assert.equal(classifyOutcome(internal, [e("document.fail_not_recorded")]), "failed_handback");
    assert.equal(classifyOutcome(internal, [e("document.handback_unconfirmed")]), "ambiguous_database_outcome");
    assert.equal(classifyOutcome(internal, [e("document.read_failed")]), "ambiguous_database_outcome");
    assert.equal(classifyOutcome(internal, []), "unexplained");
  });

  test("names and traces contain no ids, paths, keys or bodies", async () => {
    const id = "3a3c3c10-1bac-4c9e-9e4f-9a70982a5340";
    const base = "https://x.supabase.co";
    assert.equal(operationName(`${base}/rest/v1/rpc/svc_return_document_attempt`, "POST"), "rpc svc_return_document_attempt");
    assert.equal(operationName(`${base}/rest/v1/source_documents?id=eq.${id}`, "GET"), "read source_documents");
    assert.equal(operationName(`${base}/storage/v1/object/source-materials/${id}/${id}.pdf`, "GET"), "storage download");
    assert.equal(operationName(`${base}/storage/v1/object/info/source-materials/${id}`, "GET"), "storage exists");
    const trace: TraceEntry[] = [];
    const f = tracedFetch(trace, async () => new Response(JSON.stringify({ code: "40P01", message: `secret ${id}` }), { status: 500 }));
    await f(`${base}/rest/v1/rpc/svc_x`, { method: "POST", headers: { apikey: "sb_secret_abc" }, body: id });
    await tracedFetch(trace, async () => { throw new TypeError(`fetch failed ${id}`); })(`${base}/rest/v1/rpc/svc_x`, { method: "POST" }).catch(() => {});
    const text = trace.map(formatTrace).join() + formatEvent({ event: "record.failed", fields: { documentId: id, operation: "return", attempt: 2, sqlstate: "40P01" } });
    assert.match(text, /rpc svc_x #1: 500 40P01/);
    assert.match(text, /TypeError/);
    assert.ok(!text.includes(id) && !/secret/.test(text), text);
  });

  test("a download that dies in the middle of its body is recorded", async () => {
    const trace: TraceEntry[] = [];
    const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new Uint8Array(3)), pull: (c) => c.error(new DOMException("slow", "TimeoutError")) });
    const response = await tracedFetch(trace, async () => new Response(body))("https://x.supabase.co/storage/v1/object/source-materials/a.pdf");
    await assert.rejects(response.arrayBuffer());
    assert.equal(trace[0].failure, "body: TimeoutError");
  });
});
