import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { classifyRpcFailure } from "../rpc-errors.ts";

describe("classifyRpcFailure: permanent needs an explicit match", () => {
  test("only a rejected text is the document's problem", () => {
    for (const code of ["22021", "22P05", "22001", "23514"]) assert.equal(classifyRpcFailure({ code }, 400), "data", code);
  });
  test("connection, lock, deadlock, timeout and gateway problems are transient", () => {
    for (const [code, status] of [["", 0], ["", undefined], ["", 503], ["", 429], ["", 504], ["08006", 503], ["57P01", 503], ["57P03", 503], ["53300", 503], ["40P01", 500], ["40001", 500], ["55P03", 500], ["57014", 500], ["PGRST000", 503], ["PGRST003", 504]] as const) {
      assert.equal(classifyRpcFailure({ code }, status), "transient", `${code}/${status}`);
    }
  });
  test("read-only or full database, fair use, missing function and keys: unavailable, not worth repeating now", () => {
    for (const [code, status] of [["25006", 405], ["53100", 503], ["", 402], ["PGRST202", 404], ["42883", 404], ["42501", 403], ["", 401]] as const) {
      assert.equal(classifyRpcFailure({ code }, status), "unavailable", `${code}/${status}`);
    }
  });
  test("anything else is unknown, which is never treated as the document's fault", () => {
    for (const [code, status] of [["XX000", 500], ["23505", 409], ["23503", 409], ["22023", 400], ["PGRST999", 400]] as const) assert.equal(classifyRpcFailure({ code }, status), "unknown", code);
  });
});
