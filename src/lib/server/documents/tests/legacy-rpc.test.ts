import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Migration 0800 keeps the legacy, unscoped RPCs only for OLD app instances during a rollout.
 * Application code must never call them (nor the unguarded legacy deletion start): every
 * post-claim write is token-scoped, pre-claim failures use expected-state checks, recovery uses
 * the observed token, and maintenance deletion uses an expected status.
 */
const LEGACY = [
  "svc_start_document_processing", "svc_save_document_extract", "svc_fail_document", "svc_begin_document_deletion",
  // replaced by the epoch-based, idempotent versions of migration 0900
  "svc_claim_document_processing", "svc_save_document_extract_attempt",
];
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "tests" || entry.name === "node_modules" ? [] : sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.i?test\.ts$/.test(entry.name) ? [full] : [];
  });
}

test("application code never calls a legacy (unscoped) processing RPC", () => {
  const files = sourceFiles(SRC);
  assert.ok(files.some((f) => f.endsWith(path.join("server", "documents", "service.ts"))), `scanned ${SRC}`);
  const hits: string[] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const name of LEGACY) {
      // An RPC call names the function as a string literal; comments mentioning it are fine.
      if (new RegExp(`["'\`]${name}["'\`]`).test(text)) hits.push(`${path.relative(SRC, file)}: ${name}`);
    }
  }
  assert.deepEqual(hits, []);
});
