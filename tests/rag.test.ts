import { test } from "node:test";
import assert from "node:assert/strict";
import { allChunkIds, search } from "../src/rag.js";

test("chunks have unique, citable ids", () => {
  const ids = allChunkIds();
  assert.ok(ids.length >= 10, `expected at least 10 chunks, got ${ids.length}`);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[a-z-]+#[a-z0-9-]+$/);
});

test("retention questions retrieve the retention policy first", () => {
  assert.equal(search("discount to stop cancellation")[0]?.id.split("#")[0], "retention-policy");
});

test("router questions retrieve troubleshooting", () => {
  assert.equal(search("router offline no internet")[0]?.id.split("#")[0], "troubleshooting");
});

test("results are ranked, limited to k, and only include matches", () => {
  const r = search("plan", 2);
  assert.ok(r.length <= 2);
  for (let i = 1; i < r.length; i++) assert.ok(r[i - 1].score >= r[i].score);
  assert.deepEqual(search("zzzz qqqq"), []);
});
