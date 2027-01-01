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

import { AlertSources, type Link } from "../src/alert-sources.js";
test("mounts respect distinct objects, shared capacity, missing inode, truncation and new samples", (t) => {
  const engine = setup(t),
    sources = new AlertSources(engine, () => undefined);
  const mount = {
    id: "a",
    source: "s",
    fs: "ext4",
    name: "/data",
    inode_percent: null,
    shared: true,
    used_percent: 96,
    available_bytes: 1,
  } as any;
  const data = {
    items: [mount, { ...mount, id: "b", name: "/data/backup" }],
    truncated: false,
  };
  sources.mounts("one", 1, data, 86400000, "agent");
  assert.deepEqual(
    engine.active().map((a) => a.subject),
    ["a"],
  );
  sources.mounts("one", 2, { items: [], truncated: true }, 86400000, "agent");
  assert.equal(engine.project(engine.active()[0]!, 3).fresh, false);
  sources.mounts(
    "one",
    5,
    { items: [{ ...mount, used_percent: 84 }], truncated: false },
    86400000,
    "agent",
  );
  assert.equal(engine.active().length, 0);
});
test("only established Agents go offline, stale resources do not heal after disconnect", (t) => {
  const engine = setup(t);
  let link: Link | undefined = { session: "first", metrics: true } as Link;
  const sources = new AlertSources(engine, () => link);
  sources.tick(1000);
  assert.equal(engine.active().length, 0);
  engine.db.exec("UPDATE devices SET last_seen=2000");
  for (let i = 2; i <= 187; i += 5) sources.tick(i * 1000);
  assert.equal(engine.active()[0]?.kind, "gap");
  link = undefined;
  for (let i = 192; i <= 312; i += 5) sources.tick(i * 1000);
  assert.equal(engine.active().length, 2);
  link = { session: "other", metrics: true } as Link;
  sources.tick(317000);
  assert.equal(engine.active().length, 1);
  assert.equal(engine.project(engine.active()[0]!, 317001).fresh, false);
});
test("state transitions use accepted check results, not network replay or unknowns", (t) => {
  const e = setup(t),
    inputs = new AlertSources(e, () => undefined);
  inputs.probes("one", "s", "targets_unreachable", 1000, 3000);
  inputs.probes("one", "s", "checking", 2000, 4000);
  assert.equal(e.active().length, 1);
  inputs.probes("one", "s", "healthy", 3000, 5000);
  const report = {
    at: 3500,
    session: "s",
    healthy: 0,
    reason: "HTTP_STATUS_MISMATCH",
    check: { id: "orders", name: "订单", interval_secs: 10, timeout_ms: 500 },
  };
  inputs.health("one", report);
  inputs.health("one", { ...report, at: 3600, healthy: null });
  assert.equal(e.active()[0]?.subject, "orders");
  inputs.health("one", { ...report, healthy: 1, at: 4000, reason: "OK" });
  assert.equal(e.active().length, 0);
});

import Fastify from "fastify";
import { RateLimiter } from "../src/util.js";
import { registerAlertApi } from "../src/alert-api.js";
import type { User } from "../src/types.js";
function apiSetup(t: test.TestContext) {
  const e = setup(t),
    app = Fastify();
  const admin = e.store.seedUser({
    username: "owner",
    password: "local-alert-fixture-1",
    role: "admin",
    deviceScope: "*",
  });
  const reader: User = {
    ...e.store.seedUser({
      username: "member",
      password: "local-alert-fixture-2",
      role: "business",
      deviceScope: ["one"],
    }),
    permissions: ["devices.read", "alerts.read", "alerts.handle"],
  };
  let user = admin;
  registerAlertApi(app, new AlertSources(e, () => undefined), {
    access: () => user,
    rate: new RateLimiter(),
    storage() {},
  });
  t.after(async () => {
    await app.close();
  });
  const call = async (
    path: string,
    payload?: any,
    status = 200,
    method?: any,
  ) => {
    const res = await app.inject({
      method: method ?? (payload ? "POST" : "GET"),
      url: "/api/v1" + path,
      payload,
    });
    assert.equal(res.statusCode, status, path + " " + res.body.slice(0, 300));
    const result = res.json();
    if (status === 200 && !payload && !path.startsWith("/alert-")) {
      const route = path.split("?")[0]!;
      assertValid(
        route.endsWith("/alerts")
          ? "alerts"
          : route === "/alerts/overview"
            ? "alert-overview"
            : route === "/notifications"
              ? "alert-inbox"
              : "alert-detail",
        result,
      );
    }
    return result;
  };
  const start = Date.now();
  const sample = (kind: string, subject: string, v: number) =>
    e.sample({
      device: "one",
      kind,
      subject,
      at: start - 1000,
      value: v,
      expires: start + 60000,
    });
  sample("health", "orders", 1);
  sample("capacity", "private", 96);
  return { e, call, reader, admin, use: (u: User) => (user = u) };
}
test("counts, inbox, batch and single-alert access use device and source grants; reads stay personal", async (t) => {
  const { e, call, use, reader, admin } = apiSetup(t);
  const all = await call("/alerts");
  assert.equal(all.total, 2);
  const hidden = all.items.find((i: any) => i.kind === "capacity");
  use(reader);
  const list = await call("/devices/one/alerts?muted=0&fresh=1");
  assert.equal(list.total, 1);
  assert.equal((await call("/alerts?fresh=0&limit=1")).total, 0);
  assert.equal((await call("/alerts?fresh=1&limit=1&page=2")).items.length, 0);
  const item = list.items[0];
  assert.equal(item.kind, "health");
  const start = item.opened_at;
  const window = (t: number) =>
    "/alerts?history=1&event=opened&from=" + t + "&to=" + (t + 1);
  assert.equal((await call(window(start))).total, 1);
  assert.equal((await call(window(start - 1))).total, 0);
  await call("/alerts?event=recovered&to=1234", undefined, 400);
  const overview = await call("/alerts/overview?range=7d");
  assert.equal(overview.active, 1);
  assert.equal(overview.devices, 1);
  assert.equal(overview.devicesList[0].name, "one");
  assert.equal(overview.buckets.at(-1).opened, 1);
  assert.doesNotMatch(JSON.stringify(overview), /private|capacity/);
  await call("/alerts/" + hidden.id, undefined, 404);
  const inbox = await call("/notifications");
  assert.equal(inbox.unread, 1);
  await call("/notifications/read", { v: 1, through: inbox.cursor });
  assert.equal((await call("/notifications")).unread, 0);
  const items = [item, hidden].map(({ id, revision }) => ({ id, revision }));
  await call("/alerts/batch/acknowledge", { v: 1, items }, 404);
  assert.equal(e.active().find((a) => a.id === item.id)?.ack_at, null);
  await call("/alerts/" + item.id + "/acknowledge", {
    v: 1,
    revision: 1,
    note: "investigating",
  });
  use(admin);
  assert.equal((await call("/notifications")).unread, 2);
  await call("/alerts/" + item.id + "/acknowledge", { v: 1, revision: 1 }, 409);
  const after = await call("/alerts/" + item.id + "/events");
  assert.equal(after.events[0].actor, "member");
  use({ ...reader, device_scope: [] });
  assert.equal((await call("/alerts")).total, 0);
  assert.equal((await call("/notifications")).items.length, 0);
  assert.equal((await call("/notifications")).unread, 0);
  assert.equal((await call("/alerts/overview?range=7d")).recent.length, 0);
  use({
    ...admin,
    api_token_id: "x",
    permissions: ["devices.read", "alerts.read"],
  });
  await call("/alert-rules", undefined, 403);
  await call(
    "/alerts/" + item.id + "/comments",
    { v: 1, revision: 2, note: "no" },
    403,
  );
});
test("overlapping silences suppress repeated reminders and recovery, final unmute emits only once", async (t) => {
  const { e, call } = apiSetup(t);
  const body = {
    v: 1,
    scope: "device",
    target: "one",
    ends_at: Date.now() + 600000,
  };
  const a = await call("/alert-silences", body),
    b = await call("/alert-silences", body);
  assert.equal((await call("/alerts?muted=1")).total, 2);
  const cancel = (id: string) =>
    call("/alert-silences/" + id, { v: 1 }, 200, "DELETE");
  const now = Date.now();
  e.sample({
    device: "one",
    kind: "health",
    subject: "orders",
    at: now,
    value: 0,
    expires: now + 60000,
  });
  await cancel(a.id);
  assert.equal((await call("/notifications")).unread, 2);
  await cancel(b.id);
  assert.equal((await call("/notifications")).unread, 3);
  assert.equal(
    (await call("/alerts?history=1&disposition=recovered")).total,
    1,
  );
  assert.equal((await call("/alerts?muted=0")).total, 1);
});
test("an expired silence waits for fresh abnormal evidence, then notifies once", async (t) => {
  const { e, call } = apiSetup(t);
  const item = (await call("/alerts?kind=health")).items[0];
  const end = Date.now() + 30000;
  await call("/alerts/" + item.id + "/silence", {
    v: 1,
    revision: item.revision,
    ends_at: end,
  });
  e.invalidate("one");
  e.maintenance(end + 10);
  assert.equal((await call("/notifications")).unread, 2);
  e.sample({
    device: "one",
    kind: "health",
    subject: "orders",
    value: 1,
    at: end + 100,
    expires: end + 60000,
  });
  e.maintenance(end + 200);
  e.maintenance(end + 300);
  assert.equal((await call("/notifications")).unread, 3);
  assert.equal((await call("/alerts/" + item.id)).events[0].event, "unmuted");
});
test("rule writes check revisions, scope, conflicts and device overrides", async (t) => {
  const { call, reader, use } = apiSetup(t);
  const { id, ...rule } = defaultRule("cpu");
  const body = {
    v: 1,
    rule: {
      ...rule,
      revision: 0,
      target: "one",
      scope: "device",
      trigger_for: 0,
    },
  };
  await call("/alert-rules", body);
  await call("/alert-rules", body, 409);
  await call("/alert-rules/" + id, { v: 1, rule }, 200, "PUT");
  await call("/alert-rules/" + id, { v: 1, rule }, 409, "PUT");
  use({ ...reader, permissions: [...reader.permissions!, "alerts.manage"] });
  assert.equal((await call("/alert-rules")).items.length, 0);
  await call("/alert-rules", body, 403);
  await call(
    "/alert-rules",
    {
      v: 1,
      rule: {
        ...body.rule,
        kind: "health",
        scope: "all",
        target: "",
        warning: 1,
        critical: null,
        recover: 0.5,
        trigger_for: 1,
        recover_for: 1,
      },
    },
    403,
  );
});

import { ServiceMonitor, parseWatch } from "../src/service-monitor.js";
import { ServiceSession } from "../src/service-session.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";
test("service monitoring batches only explicit units, discards late replies and checks consecutive samples", async (t) => {
  const engine = setup(t);
  engine.rules.unshift({
    ...defaultRule("service"),
    id: "test",
    target: "one",
    scope: "device",
    subject: "orders.service",
    trigger_for: 2,
  });
  let req: any;
  const service = new ServiceSession(
    (type, body) => {
      req = body;
      assertValid("service-query", { v: 1, type, body });
      return true;
    },
    false,
    false,
    false,
    true,
  );
  let session: ServiceSession | undefined = service;
  const monitor = new ServiceMonitor(
    engine,
    () => session,
    () => new Map(),
  );
  async function answer(n: number, state: string, disconnect = false) {
    monitor.tick(n * 31000);
    assert.deepEqual(req.query, { kind: "watch", units: ["orders.service"] });
    const b = {
      request_id: req.request_id,
      data: { watch: [{ unit: "orders.service", state, restarts: 0 }] },
    };
    assertValid("service-result", {
      v: 1,
      type: "agent.services.result",
      body: b,
    });
    if (disconnect) session = undefined;
    service.receive(b);
    await new Promise((resolve) => setTimeout(resolve, 5));
    session = service;
  }
  assert.throws(() => parseWatch({ watch: [] }, ["orders.service"]));
  await answer(1, "failed", true);
  await answer(2, "inactive");
  assert.equal(engine.active().length, 0);
  await answer(3, "failed");
  assert.equal(engine.active()[0]!.kind, "service");
  await answer(4, "changing");
  await answer(5, "active");
  assert.equal(engine.active().length, 1);
  await answer(6, "active");
  assert.equal(engine.active().length, 0);
});
test("indexed rules preserve group order, subject specificity and disabled overrides", (t) => {
  const engine = setup(t),
    base = defaultRule("cpu");
  engine.groups.set("one", new Set(["b", "a"]));
  engine.rules.unshift(
    {
      ...base,
      id: "disabled",
      scope: "device",
      target: "one",
      subject: "x",
      enabled: false,
    },
    { ...base, id: "a", scope: "group", target: "a", priority: 20 },
    { ...base, id: "b", scope: "group", target: "b", priority: 10 },
  );
  assert.equal(engine.match("one", "cpu", "x"), undefined);
  assert.equal(engine.match("one", "cpu")?.id, "a");
  engine.groups.get("one")!.delete("a");
  assert.equal(engine.match("one", "cpu")?.id, "b");
  engine.reload();
  assert.equal(engine.match("one", "cpu")?.id, base.id);
});
test("upgrading a pre-index database backfills events once and tracks notification and incident expiry", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "alert-backfill-"));
  let store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const engine = new AlertStore(store);
  store.db.exec(
    "INSERT INTO devices(id,public_key,name,created_at) VALUES('one','test','one',1)",
  );
  for (let i = 10; i <= 340; i += 15) cpu(engine, i, 95);
  const id = engine.active()[0]!.id;
  store.db.exec(
    "DROP TABLE alert_activity_hours;DELETE FROM meta WHERE key='alert_activity_hours_v1';DROP TRIGGER alert_activity_add;DROP TRIGGER alert_activity_notify;DROP TRIGGER alert_activity_expire;DROP TABLE alert_activity;DELETE FROM meta WHERE key='alert_activity_v1'",
  );
  for (let i = 0; i < 2; i++) {
    store.close();
    store = new Store(dir);
    assert.equal(
      store.db
        .prepare(
          "SELECT count(*) n FROM alert_activity WHERE notified=1 AND device_id='one' AND kind='cpu'",
        )
        .get()?.n,
      1,
    );
    assert.equal(
      store.db
        .prepare("SELECT SUM(notifications) n FROM alert_activity_hours")
        .get()?.n,
      1,
    );
  }
  store.db.exec("DELETE FROM alert_notifications");
  assert.equal(
    store.db
      .prepare("SELECT SUM(notifications) n FROM alert_activity_hours")
      .get()?.n,
    0,
  );
  assert.equal(
    store.db.prepare("SELECT notified FROM alert_activity").get()?.notified,
    0,
  );
  store.db.prepare("DELETE FROM alerts WHERE id=?").run(id);
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM alert_activity_hours").get()?.n,
    0,
  );
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM alert_activity").get()?.n,
    0,
  );
});

test("global event counts follow live kind grants, revocations and visibility changes", async (t) => {
  const { e, call, reader, admin, use } = apiSetup(t);
  const counts = async (expected: number) => {
    const history = await call("/alerts/overview?range=7d");
    assert.equal(
      history.buckets.reduce(
        (sum: number, b: { opened: number }) => sum + b.opened,
        0,
      ),
      expected,
    );
    assert.equal(history.recent.length, expected);
    assert.equal((await call("/notifications")).unread, expected);
  };
  await counts(2);
  use({ ...reader, device_scope: "*" });
  await counts(1);
  e.store.db.exec("UPDATE devices SET revoked_at=1 WHERE id='one'");
  await counts(0);
  use(admin);
  await counts(0);
  e.store.db.exec("UPDATE devices SET revoked_at=NULL WHERE id='one'");
  await counts(2);
  use({ ...admin, device_scope: [] });
  await counts(0);
  use(admin);
  e.store.db.exec("DELETE FROM devices WHERE id='one'");
  await counts(0);
});

test("full hours and both partial edges agree with the scoped timeline and inbox", async (t) => {
  const { e, call, admin, use } = apiSetup(t);
  const hour = 3600000,
    day = 24 * hour;
  const now = Math.floor(Date.now() / hour) * hour + 1589000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const db = e.store.db;
  const id = e.active().find((a) => a.kind === "health")!.id;
  db.exec("DELETE FROM alert_events");
  const insert = db.prepare(
    "INSERT INTO alert_events(alert_id,at,event,note,severity) VALUES(?,?,?,'','warning')",
  );
  const notify = db.prepare(
    "INSERT INTO alert_notifications(id,at) VALUES(?,?)",
  );
  const from = now - 7 * day;
  const whole = Math.ceil(from / hour) * hour;
  for (const at of [
    from - 1,
    from,
    whole - 1,
    whole,
    whole + 1,
    whole + 11 * hour,
    whole + 22 * hour,
    whole + 23 * hour,
    from + day - 1,
    from + day,
    now - 1,
  ]) {
    for (const event of ["opened", "recovered"]) {
      const row = insert.run(id, at, event);
      notify.run(row.lastInsertRowid, at);
    }
  }
  for (const end of [now, Math.ceil(now / hour) * hour]) {
    t.mock.timers.setTime(end);
    for (const range of ["24h", "7d", "30d"]) {
      const route = "/alerts/overview?range=" + range;
      use(admin);
      const global = (await call(route)).buckets;
      const inbox = await call("/notifications");
      use({ ...admin, device_scope: ["one"] });
      assert.deepEqual(global, (await call(route)).buckets);
      assert.deepEqual(inbox, await call("/notifications"));
      if (end === now && range === "7d") {
        assert.equal(global[0].opened, 8);
        assert.equal(global[1].recovered, 1);
        assert.equal(global[6].opened, 1);
      }
    }
    db.exec(
      "DELETE FROM alert_notifications WHERE id=(SELECT MAX(id) FROM alert_notifications)",
    );
  }
});

test("manual resolution rolls back with audit and reopens only on new evidence", async (t) => {
  const { e, call, use, reader } = apiSetup(t);
  use({ ...reader, api_token_id: "ops" });
  const row = (await call("/alerts")).items[0],
    path = "/alerts/" + row.id + "/resolve";
  const body = { v: 1, revision: row.revision };
  e.db.exec(
    "CREATE TRIGGER fail_resolve BEFORE INSERT ON audit WHEN NEW.action='alert.action' BEGIN SELECT RAISE(ABORT,'failure'); END",
  );
  await call(path, body, 500);
  assert.ok(e.freshIds(Date.now()).includes(row.id));
  assert.equal((await call("/alerts")).items[0].revision, row.revision);
  e.db.exec("DROP TRIGGER fail_resolve");
  await call(path, body);
  assert.equal((await call("/alerts/overview")).recovered, 0);
  const sample = (at: number) =>
    e.sample({
      device: "one",
      kind: "health",
      subject: "orders",
      value: 1,
      at,
      expires: at + 60000,
    });
  sample(row.last_at);
  assert.equal((await call("/alerts")).total, 0);
  sample(Date.now() + 10);
  const next = await call("/alerts");
  assert.equal(next.total, 1);
  assert.notEqual(next.items[0].id, row.id);
});
