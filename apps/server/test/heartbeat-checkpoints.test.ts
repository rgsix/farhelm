import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeartbeatCheckpoints } from "../src/heartbeat-checkpoints.js";
import { Store } from "../src/store.js";
test("checkpoints batch heartbeats without replaying a stale or revoked session", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fh-beats-")),
    store = new Store(dir),
    cp = new HeartbeatCheckpoints(store);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { db } = store;
  const read = (id: string) =>
    db.prepare("SELECT last_seen FROM devices WHERE id=?").get(id)!.last_seen;
  for (const id of ["one", "two", "three"]) {
    db.prepare(
      "INSERT INTO devices(id,public_key,name,created_at) VALUES(?,?,?,?)",
    ).run(id, id, id, 1);
    const due = cp.open(id, "1", 20, () => {});
    for (let at = 50; at <= 500; at += 50) cp.beat(id, at, due);
  }
  cp.flush(800);
  assert.equal(read("one"), 20);
  const count = store.activity.transactions;
  assert.deepEqual(cp.flush(2600), ["one", "two"]);
  assert.deepEqual(cp.flush(2601), []);
  assert.equal(store.activity.transactions, count + 1);
  assert.equal(read("one"), 500);
  assert.equal(read("two"), 500);
  assert.equal(read("three"), 20);
  cp.open("three", "2", 2700, () => {});
  cp.beat("one", 400, 3000);
  cp.beat("two", 900, 3000);
  db.exec("UPDATE devices SET revoked_at=1100 WHERE id='two'");
  cp.flush(Infinity);
  assert.equal(read("one"), 500);
  assert.equal(read("two"), 500);
  assert.equal(read("three"), 2700);
  cp.beat("three", 4000, 9000);
  db.exec(
    "CREATE TRIGGER reject_update BEFORE UPDATE ON devices BEGIN SELECT RAISE(ABORT,'failed'); END",
  );
  assert.throws(() => cp.flush(Infinity));
  db.exec("DROP TRIGGER reject_update");
  cp.flush(5000, "three");
  assert.equal(read("three"), 4000);
});
