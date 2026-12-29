import { test } from "node:test";
import assert from "node:assert/strict";
import { FileSession } from "../src/file-session.js";
import { hash } from "../src/util.js";
import { relative } from "../src/file-policy.js";
import { utf8, raster } from "../src/files.js";
import { validateFileOutcome } from "../src/file-transfers.js";

test("file exchange binds bytes to a single pending request and rechecks grants before release", async () => {
  let current = "",
    allowed = true;
  const s = new FileSession((body) => {
    current = String(body.request_id);
    return true;
  });
  const guard = () => {
    if (!allowed) throw Error("revoked");
  };
  const read = s.request({ kind: "preview" }, guard, undefined, 3);
  const bytes = Buffer.from("abc");
  assert.throws(() => s.exchange(current + "x", bytes));
  assert.throws(() => s.exchange(current, Buffer.from("long")));
  s.exchange(current, bytes);
  assert.throws(() => s.exchange(current, bytes));
  allowed = false;
  s.receive({ request_id: current, result: { sha256: hash(bytes) } });
  await assert.rejects(read, /revoked/);
  allowed = true;
  const wrong = s.request({ kind: "preview" }, guard, undefined, 3);
  s.exchange(current, bytes);
  s.receive({ request_id: current, result: { sha256: hash("def") } });
  await assert.rejects(wrong, /FILE_INTEGRITY/);
  const write = s.request({ kind: "block" }, guard, bytes);
  assert.deepEqual(s.exchange(current), bytes);
  assert.throws(() => s.exchange(current));
  s.close();
  await assert.rejects(write, /AGENT_OFFLINE/);
});
test("file paths and untrusted display formats stay bounded", () => {
  for (const bad of [
    "..",
    "a/../b",
    "/root",
    "a\\b",
    "a//b",
    "\u202E",
    "a".repeat(256),
  ])
    assert.throws(() => relative(bad));
  assert.equal(relative("logs/示例 1.yml"), "logs/示例 1.yml");
  const text = Buffer.from("期".repeat(50000));
  assert.equal(utf8(text.subarray(0, 131072), "head"), "期".repeat(43690));
  assert.equal(utf8(text.subarray(-131072), "tail"), "期".repeat(43690));
  assert.throws(() => utf8(Buffer.from([0, 1]), "full"));
  assert.throws(() => raster(Buffer.from("<svg onload='run()'></svg>")));
  const img = Buffer.alloc(32);
  img.write("GIF89a");
  img.writeUInt16LE(300, 6);
  img.writeUInt16LE(240, 8);
  assert.equal(raster(img), "image/gif");
  img.writeUInt16LE(65000, 6);
  assert.throws(() => raster(img));
});
test("file receipt never treats an uncertain commit as successful", () => {
  const p = {
    file_result: "UNKNOWN",
    status: "UNKNOWN",
    audit_complete: false,
    started_at: 1,
    finished_at: 2,
  };
  validateFileOutcome(p);
  assert.throws(() => validateFileOutcome({ ...p, status: "SUCCEEDED" }));
  assert.throws(() => validateFileOutcome({ ...p, audit_complete: true }));
});
