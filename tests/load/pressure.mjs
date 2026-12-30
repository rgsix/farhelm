// Run in a private Linux container with an empty, size-limited tmpfs at
// /pressure. Never create the pressure file on the repository or host disk.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { AlertStore } from "../../apps/server/dist/alert-store.js";
import { buildServer } from "../../apps/server/dist/server.js";
import {
  MetricHistory,
  historyQuery,
} from "../../apps/server/dist/metric-history.js";
import { until } from "./interactive.mjs";

const MiB = 1024 ** 2,
  volume = "/pressure";
assert.ok(
  process.platform === "linux" && process.getuid() !== 0,
  "non-root Linux required",
);
const fs = statfsSync(volume);
assert.ok(
  fs.type === 0x01021994 &&
    fs.blocks * fs.bsize >= 192 * MiB &&
    fs.blocks * fs.bsize <= 320 * MiB,
);
assert.ok(
  readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .some(
      (line) => line.split(" ")[4] === volume && line.includes(" - tmpfs "),
    ),
);
assert.deepEqual(readdirSync(volume), []);
const root = mkdtempSync(volume + "/lab-"),
  output = resolve(".test-output/load");
mkdirSync(output, { recursive: true });
const tls = join(root, "tls"),
  dataDir = join(root, "control"),
  pressure = join(root, "reserve");
const report = {
  start: new Date().toISOString(),
  state: "running",
  revision: process.env.FLEET_LOAD_REVISION ?? "unknown",
  capacity: fs.blocks * fs.bsize,
  platform: process.platform + " " + process.arch,
};
const file = join(
  output,
  "pressure-" + report.start.replaceAll(":", "-") + ".json",
);
function save() {
  writeFileSync(file, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
}
function available() {
  const s = statfsSync(root);
  return s.bavail * s.bsize;
}
function fill(limit) {
  const fd = openSync(pressure, "a", 0o600);
  const block = Buffer.alloc(MiB, 42);
  try {
    for (let n = 0; n < 320 && available() > limit * MiB; n++)
      assert.equal(writeSync(fd, block), MiB);
  } finally {
    closeSync(fd);
  }
  assert.ok(available() > (limit - 2) * MiB && available() <= limit * MiB);
  return available();
}

const history = new MetricHistory(root),
  t = Math.floor(Date.now() / 15000) * 15000 - 600000;
function append(n) {
  history.append({
    device: "load",
    kind: "host",
    id: "",
    name: "",
    at: t + n * 15000,
    ms: 15000,
    values: { cpu_percent: n },
  });
}
const query = () =>
  history.read(
    historyQuery("load", "host", { range: "15m", metrics: "cpu_percent" }),
  );
let server, db;
try {
  save();
  const password = randomUUID();
  execFileSync("bash", ["deploy/dev/generate-tls.sh", tls], {
    stdio: "ignore",
  });
  server = await buildServer({
    dataDir,
    tlsCert: join(tls, "server.crt"),
    tlsKey: join(tls, "server.key"),
    adminUsername: "admin",
    adminPassword: password,
  });
  const control = server.store.db,
    app = server.app;
  control.exec(
    "INSERT INTO devices(id,public_key,name,created_at) VALUES('local-device','local','local',1)",
  );
  const auth = (
    await app.inject({
      method: "POST",
      url: "/api/v1/login",
      payload: { username: "admin", password },
    })
  ).json().access_token;
  const headers = {
    authorization: "Bearer " + auth,
    "idempotency-key": randomUUID(),
  };
  const command = () =>
    app.inject({
      method: "POST",
      url: "/api/v1/commands",
      headers,
      payload: {
        v: 1,
        device_id: "local-device",
        argv: ["/bin/true"],
        cwd: "/tmp",
        timeout_ms: 5000,
        max_output_bytes: 1024,
        ttl_seconds: 60,
      },
    });
  const countTasks = () =>
    control.prepare("SELECT count(*) n FROM tasks").get().n;
  append(1);
  await query();
  db = new DatabaseSync(join(root, "metrics.sqlite"));
  db.exec("PRAGMA busy_timeout=2000");
  const present = (n) =>
    !!db
      .prepare("SELECT 1 FROM samples WHERE grain=15000 AND at=?")
      .get(t + n * 15000);
  assert.ok(present(1));

  // Make the Worker wait on real SQLite write locks, with queued reads behind it.
  const waits = [];
  for (let i = 2; i <= 5; i++) {
    db.exec("BEGIN IMMEDIATE");
    append(i);
    const before = performance.now();
    const work = Promise.allSettled(Array.from({ length: 32 }, query));
    assert.equal(history.status.pending, 16);
    const devices = await app.inject({
      method: "GET",
      url: "/api/v1/devices",
      headers: { authorization: headers.authorization },
    });
    assert.equal(devices.statusCode, 200);
    const control_ms = Math.round(performance.now() - before);
    await sleep(350);
    db.exec("ROLLBACK");
    const results = await work;
    assert.ok(present(i));
    assert.equal(
      results.filter(
        (r) => r.status === "rejected" && r.reason.statusCode === 503,
      ).length,
      16,
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 16);
    waits.push({
      control_ms,
      history_ms: Math.round(performance.now() - before),
    });
  }
  report.contention = {
    waits,
    reads: 128,
    busy: history.status.busy,
    dropped: history.status.dropped,
  };
  assert.equal(history.status.dropped, 0);
  save();

  db.exec("BEGIN IMMEDIATE");
  append(6);
  const failed = assert.rejects(query(), { statusCode: 503 });
  await sleep(100);
  await history.worker.terminate();
  db.exec("ROLLBACK");
  await failed;
  assert.equal(history.status.unconfirmed, 1);
  assert.equal(history.state, "degraded");
  await assert.rejects(query(), { statusCode: 503 });
  await sleep(5200);
  append(7);
  await query();
  assert.ok(present(7));
  assert.equal(history.state, "ok");
  report.worker = {
    unconfirmed: history.status.unconfirmed,
    failures: history.status.failures,
    recovered: history.state,
  };
  save();

  report.history_free = fill(96);
  append(8);
  await query();
  assert.equal(history.state, "degraded");
  assert.equal(history.status.dropped, 1);
  assert.ok(!present(8));
  report.control_free = fill(48);
  report.reserve_http = (await command()).statusCode;
  assert.equal(report.reserve_http, 507);
  assert.equal(countTasks(), 0);
  unlinkSync(pressure);
  append(9);
  await query();
  assert.ok(present(9));
  assert.equal(history.state, "degraded"); // the recent gap must remain visible
  db.exec(
    "CREATE TRIGGER reject_sample BEFORE INSERT ON samples BEGIN SELECT RAISE(ABORT,'history write failed'); END",
  );
  append(10);
  await query();
  assert.ok(!present(10));
  assert.equal(history.status.dropped, 2);
  db.exec("DROP TRIGGER reject_sample");
  append(11);
  await query();
  assert.ok(present(11));
  report.history_write = {
    rolled_back: !present(10),
    next_written: present(11),
  };

  // Use the production evaluator and the same SQLite store. Keep the input
  // deterministic and separate from the live HTTPS failure/recovery cycles.
  const alerts = new AlertStore(server.store);
  const alertRows = () =>
    control
      .prepare(
        "SELECT (SELECT COUNT(*) FROM alerts WHERE kind='health') AS incidents, (SELECT COUNT(*) FROM alert_events) AS events, (SELECT COUNT(*) FROM alert_notifications) AS notifications",
      )
      .get();
  const at = Date.now();
  const health = (offset, value) =>
    alerts.guard(() =>
      alerts.sample({
        device: "local-device",
        kind: "health",
        subject: "fault",
        at: at + offset,
        expires: at + 60000,
        value,
      }),
    );
  control.exec(
    "CREATE TEMP TRIGGER reject_notification BEFORE INSERT ON alert_notifications BEGIN SELECT RAISE(ABORT,'notification failed'); END",
  );
  health(0, 1);
  assert.equal(server.store.activity.alert_failures, 1);
  assert.ok(alerts.degraded);
  assert.deepEqual(
    { ...alertRows() },
    { incidents: 0, events: 0, notifications: 0 },
  );
  control.exec("DROP TRIGGER reject_notification");
  health(1, 1);
  health(2, 1);
  assert.equal(alerts.active().length, 1);
  health(3, 0);
  assert.equal(alerts.active().length, 0);
  report.alert_write = {
    failures: server.store.activity.alert_failures,
    ...alertRows(),
    recovered: control
      .prepare(
        "SELECT count(*) n FROM alerts WHERE kind='health' AND disposition='recovered'",
      )
      .get().n,
  };
  assert.deepEqual(report.alert_write, {
    failures: 1,
    incidents: 1,
    events: 2,
    notifications: 2,
    recovered: 1,
  });
  control.exec(
    "CREATE TEMP TRIGGER fault BEFORE INSERT ON audit WHEN NEW.action='task.created' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END",
  );
  report.audit_http = (await command()).statusCode;
  assert.equal(report.audit_http, 500);
  assert.equal(countTasks(), 0);
  control.exec("DROP TRIGGER fault;PRAGMA query_only=ON");
  try {
    report.readonly_http = (await command()).statusCode;
    assert.equal(report.readonly_http, 500);
    assert.equal(countTasks(), 0);
  } finally {
    control.exec("PRAGMA query_only=OFF");
  }
  const retry = await command();
  assert.equal(retry.statusCode, 200);
  assert.equal((await command()).json().task_id, retry.json().task_id);
  report.persisted_tasks = countTasks();
  assert.equal(report.persisted_tasks, 1);
  assert.equal(
    control
      .prepare("SELECT COUNT(*) n FROM audit WHERE action='task.created'")
      .get().n,
    1,
  );
  save();
  await until(() => history.state === "ok" && !alerts.degraded, 65000, 250);
  report.final = {
    state: history.state,
    dropped: history.status.dropped,
    unconfirmed: history.status.unconfirmed,
    written: history.status.written,
  };
  assert.ok(present(1) && present(7) && !present(8) && present(9));
  report.state = "completed";
} catch (e) {
  report.state = "failed";
  throw e;
} finally {
  save();
  db?.close();
  await history.close();
  await server?.close();
  rmSync(root, { recursive: true, force: true });
}
