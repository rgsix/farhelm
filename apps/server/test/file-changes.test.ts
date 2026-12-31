import test from "node:test";
import assert from "node:assert/strict";
import { changePlan, needed } from "../src/file-changes.js";
import { FileSession } from "../src/file-session.js";

test("only explicitly typed plans can reach the file mutation dispatcher", () => {
  const version = "1".repeat(64);
  const src = { version, path: "a" };
  for (const plan of [
    { ...src, op: "move", to: "a/sub" },
    { ...src, op: "rename", to: "sub/new" },
    { ...src, op: "copy", to: "../b" },
    { ...src, op: "delete" },
    { ...src, op: "chmod", mode: 4095 },
    { ...src, op: "chgrp", gid: -1 },
    { ...src, op: "chmod", mode: 0o640, gid: 1 },
    { ...src, op: "create" },
    { ...src, op: "edit" },
    {
      ...src,
      op: "replace",
      certificate: "key",
      size: 1,
      digest: version,
      stage: "00000000-0000-4000-8000-000000000000",
    },
    { op: "constructor", path: "a" },
    { op: "purge", path: "a", record: "bad", trash: true },
    {
      op: "restore",
      path: "a",
      record: "00000000-0000-4000-8000-000000000000",
      trash: true,
    },
  ])
    assert.throws(() => changePlan(plan));
  assert.deepEqual(needed({ op: "edit" }), ["write", "preview"]);
  assert.deepEqual(needed({ op: "replace" }), ["write", "upload"]);
  assert.deepEqual(needed({ op: "copy" }), ["write", "download"]);
  assert.deepEqual(needed({ op: "restore", with_permissions: true }), [
    "restore",
    "write",
    "permissions",
  ]);
  assert.deepEqual(needed(changePlan({ ...src, op: "move", to: "other/b" })), [
    "write",
    "delete",
  ]);
});
test("publication requires a one-use release after durable authorization audit", async () => {
  let id = "",
    ok = false;
  const s = new FileSession((v) => {
    id = String(v.request_id);
    return true;
  }, true);
  const pending = s.request(
    { kind: "apply" },
    () => {},
    Buffer.from("task"),
    0,
    () => {
      if (!ok) throw Error("audit failed");
    },
  );
  assert.throws(() => s.exchange(id), /audit failed/);
  ok = true;
  assert.equal(s.exchange(id)?.toString(), "task");
  assert.throws(() => s.exchange(id));
  s.receive({ request_id: id, result: { applied: true } });
  assert.equal((await pending).data.applied, true);
});
