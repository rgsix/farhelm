import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ServiceSession,
  serviceRow,
  serviceUnit,
  serviceDetail,
} from "../src/service-session.js";
import { servicePolicy } from "../src/service-policy.js";
import { serviceState } from "../src/services.js";
import { rolePermissions } from "../src/permissions.js";
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(
        "../../../contracts/v1/fixtures/valid/" + name + ".json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
const data = fixture("service-result").body.data;
test("system service identity, counters and exited services are distinct from failures", () => {
  for (const u of [
    "*",
    "*.service",
    "-x.service",
    "a.service\nb",
    "a..service",
    "/root/x.service",
    "x.socket",
    "service@*.service",
  ])
    assert.throws(() => serviceUnit(u));
  assert.equal(serviceUnit("worker@2.service"), "worker@2.service");
  assert.equal(
    serviceState({ ...serviceRow(data.items[0]), sub: "exited" }),
    "exited",
  );
  assert.throws(() => serviceRow({ ...data.items[0], environment: "hidden" }));
  assert.throws(() => serviceRow({ ...data.items[0], pid: -1 }));
  const { v, device_id, source, favorite, can_logs, binding, ...raw } =
    fixture("service-detail");
  assert.deepEqual(serviceDetail(raw, raw.unit), raw);
  assert.throws(() => serviceDetail(raw, "other.service"));
});
test("concurrent readers share inventory and connection changes invalidate pages and in-flight reads", async () => {
  const sent: any[] = [];
  const s = new ServiceSession((_, body) => {
    sent.push(body);
    return true;
  });
  const a = s.inventory(),
    b = s.inventory();
  assert.equal(sent.length, 1);
  s.receive({ request_id: sent[0].request_id, data });
  assert.equal(await a, await b);
  assert.equal(await s.inventory(data.snapshot), await a);
  assert.throws(() => s.inventory("other"));
  const c = s.detail(data.items[0].unit);
  s.close();
  await assert.rejects(c);
  assert.throws(() => s.inventory(data.snapshot));
  s.receive({ request_id: sent[1].request_id, data });
});
test("service defaults respect device-wide grants and intersect explicit API token rights", () => {
  const admin = {
    id: "1",
    role: "admin",
    group_ids: ["g"],
    role_ids: ["admin"],
  };
  const operator = {
    id: "2",
    role: "ops",
    role_ids: ["maintainer"],
    group_ids: ["team"],
    permissions: ["services.manage"],
  };
  const grants: any[] = [];
  const p = servicePolicy({
    store: {
      db: {
        prepare: () => ({
          get: () => admin,
          all: (id: string) =>
            id === "one"
              ? [
                  {
                    unit: "web.service",
                    revision: 1,
                    grants_json: JSON.stringify(grants),
                  },
                ]
              : [],
        }),
      },
      user: () => admin,
    },
  } as any);
  const actions = (u: any, unit = "web.service", device = "one") => [
    ...p.effective(u, device)(unit).actions,
  ];
  const all = ["start", "stop", "restart", "reload"];
  const limited = { ...operator, permissions: ["services.restart"] };
  assert.deepEqual(actions(admin), all);
  assert.deepEqual(actions(operator), all);
  assert.deepEqual(actions(limited), ["restart", "reload"]);
  assert.deepEqual(
    actions({ ...operator, permissions: ["services.read"] }),
    [],
  );
  assert.deepEqual(actions({ ...admin, api_token_id: "token" }), []);
  const machine = {
    ...admin,
    api_token_id: "token",
    permissions: ["services.manage", "logs.read"],
  };
  assert.deepEqual(actions(machine), all);
  grants.push({ kind: "role", id: "admin", actions: ["start", "logs"] });
  assert.deepEqual(actions(admin), [...all, "logs"]);
  assert.deepEqual(actions(machine), ["start", "logs"]);
  assert.deepEqual(actions(machine, "other.service"), []);
  assert.deepEqual(
    actions({ ...machine, permissions: ["services.restart", "logs.read"] }),
    ["logs"],
  );
  assert.deepEqual(actions(operator), all);
  for (const [kind, id] of [
    ["user", "2"],
    ["role", "maintainer"],
    ["group", "team"],
  ]) {
    grants.push({ kind, id, actions: ["stop", "reload"] });
    assert.deepEqual(actions(operator), ["stop", "reload"]);
    assert.deepEqual(actions(limited), ["reload"]);
    assert.deepEqual(actions(operator, "other.service"), []);
    assert.deepEqual(actions(operator, "other.service", "two"), all);
    assert.deepEqual(actions({ ...operator, permissions: [] }), []);
    assert.deepEqual(actions(admin, "other.service"), all);
    grants.pop();
  }
  for (const role of ["ops", "auditor", "business"] as const)
    assert.ok(
      !rolePermissions(role).some(
        (p) => p.startsWith("services.") || p === "logs.read",
      ),
    );
});
test("fail closed on a missing read audit or duplicate page rows", async () => {
  const s = new ServiceSession((_, b: any) => {
    queueMicrotask(() =>
      s.receive({
        request_id: b.request_id,
        data: { ...data, total: 2, items: [...data.items, ...data.items] },
      }),
    );
    return true;
  });
  let attempts = 0;
  assert.throws(() =>
    s.audit("a", () => {
      throw Error();
    }),
  );
  for (let i = 0; i < 2; i++)
    s.audit("a", () => {
      attempts++;
    });
  assert.equal(attempts, 1);
  await assert.rejects(s.inventory());
});
import { logPage, logText, logRange } from "../src/service-logs.js";
test("journal ranges and fields are bounded and raw data is never reflected", () => {
  const now = 1800000000000;
  assert.throws(() =>
    logRange({ range: "custom", from: "1", to: String(now) }, now),
  );
  assert.throws(() => logRange({ priority: "8" }, now));
  assert.equal(logRange({}, now).from, now - 900000);
  assert.equal(logText("token=abc"), "[redacted]");
  assert.equal(logText("ok\n\x1b\u202e"), "ok\n");
  const { entries } = fixture("service-logs");
  const range = logRange({ from: "0", to: "1000", range: "custom" }, now);
  assert.throws(() =>
    logPage(
      { entries, more: false, first: "a", last: "b", raw: "secret" },
      range,
    ),
  );
  assert.throws(() =>
    logPage(
      { entries: [...entries, ...entries], more: false, first: "a", last: "b" },
      range,
    ),
  );
  assert.deepEqual(
    logPage({ entries, more: false, first: "a", last: "b" }, range).entries,
    entries,
  );
});
import { validateServiceOutcome } from "../src/service-control.js";
import {
  businessState,
  verificationResults,
} from "../src/service-verification.js";
test("an operation receipt cannot claim success with an incomplete audit or malformed observation", () => {
  const r = fixture("service-outcome");
  validateServiceOutcome(r);
  for (const delta of [
    { status: "FAILED" },
    { service_result: "unknown" },
    { audit_complete: false },
    { verified: null },
    { started_at: r.finished_at + 1 },
    { stdout: {} },
  ])
    assert.throws(() => validateServiceOutcome({ ...r, ...delta }));
});
test("fresh, ordered probe results must match task, run, configuration and selected check IDs", () => {
  const check = { id: "tcp", name: "API", probe: { kind: "tcp" } };
  const result = {
    check_id: "tcp",
    healthy: true,
    reason: "OK",
    duration_ms: 12,
  };
  const raw = {
    task_id: "task",
    run_id: "new",
    revision: 2,
    results: [result],
  };
  const parse = (r: typeof raw) =>
    verificationResults(r, "task", "new", 2, [check]);
  const data = parse(raw);
  assert.equal(businessState(data), "passed");
  for (const changes of [
    { run_id: "old" },
    { task_id: "other" },
    { revision: 1 },
    { results: [result, result] },
    { results: [{ ...result, check_id: "another" }] },
  ])
    assert.throws(() => parse({ ...raw, ...changes }));
  assert.equal(
    businessState([{ kind: "systemd", healthy: true }]),
    "unverified",
  );
  assert.equal(businessState([{ kind: "http", healthy: null }]), "unverified");
  assert.equal(
    businessState([...data, { kind: "http", healthy: false }]),
    "unhealthy",
  );
});
import {
  serviceCommand,
  parseServices,
  sshDetail,
  sshLogs,
} from "../src/ssh-services.js";
test("SSH collection uses exact literal names and fixed read-only operations", () => {
  const unit = "orders.service";
  for (const name of [
    "--help.service",
    "*.service",
    "ok;id.service",
    "foo.service\nbar.service",
  ])
    assert.throws(() => serviceCommand({ kind: "detail", unit: name }));
  assert.throws(() => serviceCommand({ kind: "logs", unit, priority: 8 }));
  assert.ok(!serviceCommand({ kind: "detail", unit }).includes("ExecStart"));
  assert.match(
    serviceCommand({ kind: "logs", unit, priority: 7 }),
    /--reverse -n 100/,
  );
  const stream = [3, 2, 1]
    .map((n) =>
      JSON.stringify({
        _SYSTEMD_UNIT: unit,
        __REALTIME_TIMESTAMP: String(n * 1000),
        MESSAGE: "log " + n,
      }),
    )
    .join("\n");
  assert.deepEqual(
    sshLogs(unit, stream, 0, 5).entries.map((r) => r.at),
    [1, 2, 3],
  );
  const sample = parseServices(
    JSON.stringify([
      { unit, active: "active", sub: "running", load: "loaded" },
    ]) +
      "\n" +
      JSON.stringify([
        { unit_file: unit, state: "enabled" },
        { unit_file: "old.service", state: "disabled" },
      ]),
  );
  assert.equal(sample.items.length, 2);
  assert.equal(sample.items[1]?.load, "unloaded");
  const detail = sshDetail(
    unit,
    "124.2 99.0\nId=orders.service\nMainPID=44\nActiveState=active\nEnvironment=secret",
  );
  assert.deepEqual(detail.actions, []);
  assert.equal(detail.blocked, "ssh");
  assert.ok(!JSON.stringify(detail).includes("secret"));
  assert.throws(() =>
    sshLogs(
      unit,
      JSON.stringify({ UNIT: unit, _PID: "99", MESSAGE: "other" }),
      0,
      200,
    ),
  );
  assert.equal(
    sshLogs(
      unit,
      JSON.stringify({
        _SYSTEMD_UNIT: unit,
        _PID: "99",
        __REALTIME_TIMESTAMP: "1000",
        MESSAGE: "password=demo",
      }),
      0,
      200,
    ).entries[0]?.text,
    "[redacted]",
  );
});
