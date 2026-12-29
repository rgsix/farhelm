import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlertStore } from "../src/alert-store.js";
import { Store } from "../src/store.js";
import { defaultRule, parseRule } from "../src/alert-rules.js";

function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "alerts-"));
  const db = new Store(dir);
  db.db.exec(
    "INSERT INTO devices(id,public_key,name,created_at) VALUES('one','test','one',1)",
  );
  t.after(() => {
    db.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return new AlertStore(db);
}
function cpu(
  engine: AlertStore,
  seconds: number,
  value: number | null,
  session = "first",
) {
  const at = seconds * 1000;
  engine.sample({
    device: "one",
    kind: "cpu",
    value,
    session,
    at,
    expires: at + 45000,
  });
}
test("CPU windows use independent clocks, reject duplicates, and escalate the same incident once", (t) => {
  const engine = setup(t);
  cpu(engine, 10, 99);
  cpu(engine, 25, 30);
  for (let i = 40; i < 340; i += 15) cpu(engine, i, 93);
  assert.equal(engine.active().length, 0);
  cpu(engine, 340, 93);
  const first = engine.active()[0]!;
  assert.equal(first.severity, "warning");
  assert.equal(first.first_at, 40000);
  engine.db
    .prepare("UPDATE alerts SET ack_at=1,ack_by='u' WHERE id=?")
    .run(first.id);
  for (let i = 355; i <= 655; i += 15) {
    cpu(engine, i, 99);
    cpu(engine, i, 20);
  }
  assert.equal(engine.active().length, 1);
  const critical = engine.active()[0]!;
  assert.equal(critical.id, first.id);
  assert.equal(critical.ack_at, null);
  assert.equal(critical.severity, "critical");
  cpu(engine, 670, 75);
  cpu(engine, 685, 85);
  for (let i = 700; i <= 805; i += 15) cpu(engine, i, 50);
  assert.equal(engine.active().length, 1);
  cpu(engine, 820, 50);
  assert.equal(engine.active().length, 0);
  assert.deepEqual(
    engine.db
      .prepare("SELECT event FROM alert_events ORDER BY id")
      .all()
      .map((r) => r.event),
    ["opened", "escalated", "observing", "relapsed", "observing", "recovered"],
  );
  assert.equal(
    engine.db.prepare("SELECT count(*) AS n FROM alert_notifications").get()?.n,
    3,
  );
});
test("gaps, reconnects, missing samples and restarts cannot trigger early recovery", (t) => {
  let engine = setup(t);
  for (let i = 15; i <= 300; i += 15) cpu(engine, i, 95);
  cpu(engine, 380, 95);
  assert.equal(engine.active().length, 0);
  for (let i = 395; i <= 680; i += 15) cpu(engine, i, 95);
  const old = engine.active()[0]!;
  cpu(engine, 695, 10);
  cpu(engine, 740, null);
  engine = new AlertStore(engine.store);
  assert.equal(engine.project(old, 741000).fresh, false);
  for (let i = 755; i <= 845; i += 15) cpu(engine, i, 10);
  cpu(engine, 860, 10, "second");
  cpu(engine, 875, 10, "second");
  assert.equal(engine.active()[0]!.id, old.id);
  assert.equal(
    engine.db.prepare("SELECT COUNT(*) AS n FROM alert_notifications").get()?.n,
    1,
  );
});
test("invalid thresholds rejected, a disabled device override closes without healing", (t) => {
  const engine = setup(t);
  const { id, ...base } = defaultRule("capacity");
  assert.throws(() => parseRule({ ...base, revision: 0, recover: 95 }, "x"));
  const rule = parseRule(
    { ...base, revision: 0, scope: "device", target: "one", enabled: false },
    "custom",
  );
  engine.sample({
    device: "one",
    kind: "capacity",
    subject: "data",
    value: 96,
    at: 10,
    expires: 100,
  });
  assert.equal(engine.active().length, 1);
  engine.rules.unshift(rule);
  engine.reconcile(20);
  assert.equal(
    engine.db.prepare("SELECT disposition FROM alerts").get()?.disposition,
    "rule_changed",
  );
});
test("a failed notification write rolls back event and incident, next sample can open", (t) => {
  const e = setup(t);
  e.db.exec(
    "CREATE TRIGGER broken BEFORE INSERT ON alert_notifications BEGIN SELECT RAISE(ABORT,'broken');END;",
  );
  const s = { device: "one", kind: "health", at: 100, expires: 200, value: 1 };
  assert.throws(() => e.sample(s));
  assert.equal(e.active().length, 0);
  e.db.exec("DROP TRIGGER broken");
  e.sample(s);
  assert.equal(e.active().length, 1);
});
