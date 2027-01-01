import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import { Store } from "../src/store.js";
import { RateLimiter, fail } from "../src/util.js";
import { ServiceSession } from "../src/service-session.js";
import { registerServices } from "../src/services.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";

function sample(name: string) {
  return JSON.parse(
    readFileSync(
      new URL(
        "../../../contracts/v1/fixtures/valid/" + name + ".json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}
test("service control defaults, device-wide restrictions and live confirmation use the same policy", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "farhelm-default-services-")),
    store = new Store(dir),
    app = Fastify();
  t.after(async () => {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const admin = store.seedUser({
    username: "admin",
    password: "test-password1",
    role: "admin",
    deviceScope: "*",
  });
  const member = store.seedUser({
    username: "worker",
    password: "test-password1",
    role: "business",
    deviceScope: ["one"],
  });
  member.permissions = ["devices.read", "services.read", "services.restart"];
  store.db.exec(
    "INSERT INTO devices(id,name,public_key,created_at) VALUES('one','one','one',0)",
  );
  const { v, device_id, source, favorite, can_logs, binding, ...detail } =
    sample("service-detail");
  const revision = "e".repeat(64);
  const session = new ServiceSession((type, b: any) => {
    assert.equal(type, "agent.services.query");
    const data =
      b.query.kind === "prepare"
        ? { ready: true }
        : {
            ...detail,
            unit: b.query.unit,
            actions: ["start", "stop", "restart", "reload"],
            revision,
            blocked: "",
          };
    queueMicrotask(() => session.receive({ request_id: b.request_id, data }));
    return true;
  }, true);
  let user = admin;
  registerServices(app, {
    store,
    rate: new RateLimiter(),
    upgrading: () => false,
    availableStorage() {},
    access: () => ({ id: "one", user, owner: user.id }),
    health: { snapshot: () => ({ revision: 0, checks: [] }) } as any,
    session: () => session,
    sshRead: async () => {
      throw Error("unexpected SSH");
    },
  });
  const base = "/api/v1/devices/one/services",
    unit = base + "/orders.service";
  const actions = async () => (await app.inject({ url: unit })).json().actions;
  const all = ["start", "stop", "restart", "reload"];
  assert.deepEqual(await actions(), all);
  user = {
    ...admin,
    api_token_id: "machine",
    permissions: ["devices.read", "services.read"],
  };
  assert.deepEqual(await actions(), []);
  const prepare = () =>
    app.inject({
      method: "POST",
      url: unit + "/prepare",
      payload: { v: 1, revision, operation: "reload" },
    });
  assert.equal((await prepare()).statusCode, 403);
  user = member;
  assert.deepEqual(await actions(), ["restart", "reload"]);
  const pin = await prepare();
  assert.equal(pin.statusCode, 200, pin.body);
  const rule = {
    v: 1,
    revision: 0,
    grants: [{ kind: "user", id: member.id, actions: ["restart"] }],
  };
  const settings = () =>
    app.inject({
      method: "PUT",
      url: base + "/settings",
      payload: { ...rule, unit: "other.service" },
    });
  assert.equal((await settings()).statusCode, 403);
  user = admin;
  assert.equal((await settings()).statusCode, 200);
  user = member;
  assert.deepEqual(await actions(), []);
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: unit + "/control",
        headers: { "idempotency-key": "stale" },
        payload: {
          v: 1,
          operation: "reload",
          reason: "stale",
          confirmation: pin.json().confirmation,
        },
      })
    ).statusCode,
    403,
  );
  user = admin;
  assert.equal(
    (
      await app.inject({
        method: "PUT",
        url: unit + "/authorizations",
        payload: rule,
      })
    ).statusCode,
    200,
  );
  assert.deepEqual(await actions(), all);
  user = member;
  assert.deepEqual(await actions(), ["restart"]);
  assert.equal((await prepare()).statusCode, 403);
  assert.equal(store.db.prepare("SELECT count(*) n FROM tasks").get()?.n, 0);
  // Removing one rule while another unit still constrains the member succeeds without confirmation.
  user = admin;
  assert.equal(
    (
      await app.inject({
        method: "PUT",
        url: unit + "/authorizations",
        payload: { v: 1, revision: 1, grants: [] },
      })
    ).statusCode,
    200,
  );
  // Removing the last remaining unit rule for a non-admin requires explicit confirmation.
  const blocked = await app.inject({
    method: "PUT",
    url: base + "/settings",
    payload: { v: 1, unit: "other.service", revision: 1, grants: [] },
  });
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().message, "SERVICE_POLICY_RESTORES_DEFAULT");
  assert.equal(
    (
      await app.inject({
        method: "PUT",
        url: base + "/settings",
        payload: {
          v: 1,
          unit: "other.service",
          revision: 1,
          grants: [],
          confirm_restore_default: true,
        },
      })
    ).statusCode,
    200,
  );
  user = member;
  assert.deepEqual(await actions(), ["restart", "reload"]);
});

test("unit grants are rechecked after asynchronous reads; confirmations are session-bound and durable audit precedes delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "farhelm-units-")),
    store = new Store(dir),
    app = Fastify();
  try {
    const actor = store.seedUser({
      username: "operator",
      password: "test-password1",
      role: "business",
      deviceScope: ["one"],
    });
    store.db.exec(
      "INSERT INTO devices(id,name,public_key,created_at) VALUES('one','one','one',0)",
    );
    const grants = [
      { kind: "user", id: actor.id, actions: ["logs", "restart", "stop"] },
    ];
    store.db
      .prepare(
        "INSERT INTO service_authorizations VALUES('one','orders.service',1,?)",
      )
      .run(JSON.stringify(grants));
    const { v, device_id, source, favorite, can_logs, binding, ...raw } =
      sample("service-detail");
    const revision = "f".repeat(64);
    Object.assign(raw, { revision, blocked: "", actions: ["restart", "stop"] });
    let owner = "owner",
      allowed = true,
      late: undefined | (() => void);
    const sent: unknown[] = [];
    function open() {
      const s = new ServiceSession(
        (type, b: any) => {
          if (type === "task.assign") {
            assertValid("service-control", b);
            sent.push(b);
            return true;
          }
          assertValid("service-query", { v: 1, type, body: b });
          const data =
            b.query.kind === "prepare"
              ? { ready: true }
              : b.query.kind === "logs"
                ? { entries: [], more: false, first: null, last: null }
                : { ...raw };
          const result = { request_id: b.request_id, data };
          assertValid("service-result", {
            v: 1,
            type: "agent.services.result",
            body: result,
          });
          setTimeout(() => {
            late?.();
            late = undefined;
            s.receive(result);
          }, 10);
          return true;
        },
        true,
        true,
        true,
      );
      return s;
    }
    let session = open();
    const control = registerServices(app, {
      store,
      rate: new RateLimiter(),
      upgrading: () => false,
      availableStorage() {},
      access() {
        if (!allowed) fail(403, "PERMISSION_DENIED");
        return {
          id: "one",
          user: {
            ...actor,
            permissions: [
              "devices.read",
              "services.read",
              "services.restart",
              "logs.read",
            ],
          },
          owner,
        };
      },
      health: { snapshot: () => ({ revision: 0, checks: [] }) } as any,
      session: () => session,
      sshRead: async () => {
        throw Error("no automatic SSH fallback");
      },
    });
    const path = "/api/v1/devices/one/services/orders.service";
    const post = (suffix: string, extra: object) =>
      app.inject({
        method: "POST",
        url: path + suffix,
        headers: { "idempotency-key": "one" },
        payload: { v: 1, operation: "restart", ...extra },
      });
    const prepare = async () => {
      const r = await post("/prepare", { revision });
      assert.equal(r.statusCode, 200);
      return r.json();
    };
    const submit = (pin: any) =>
      post("/control", { reason: "check", confirmation: pin.confirmation });
    const read = await app.inject({ url: path });
    assert.deepEqual(read.json().actions, ["restart"]);
    assert.equal(
      (await post("/prepare", { operation: "stop", revision })).statusCode,
      403,
    );
    late = () => (allowed = false);
    assert.equal((await app.inject({ url: path })).statusCode, 403);
    allowed = true;
    late = () =>
      store.db.exec("UPDATE service_authorizations SET revision=revision+1");
    assert.equal((await app.inject({ url: path + "/logs" })).statusCode, 409);
    const first = await prepare();
    owner = "other";
    assert.equal((await submit(first)).statusCode, 409);
    owner = "owner";
    session = open();
    assert.equal((await submit(first)).statusCode, 409);
    const expired = await prepare();
    control.tick(Date.now() + 31000);
    assert.equal((await submit(expired)).statusCode, 409);
    const pin = await prepare();
    raw.revision = "a".repeat(64);
    assert.equal((await submit(pin)).statusCode, 409);
    raw.revision = revision;
    store.db.exec(
      "CREATE TRIGGER fail_service BEFORE INSERT ON audit WHEN NEW.action='service.requested' BEGIN SELECT RAISE(ABORT,'audit failed'); END",
    );
    assert.equal((await submit(pin)).statusCode, 500);
    assert.equal(store.db.prepare("SELECT count(*) n FROM tasks").get()?.n, 0);
    assert.equal(sent.length, 0);
    store.db.exec("DROP TRIGGER fail_service");
    const both = await Promise.all([submit(pin), submit(pin)]);
    for (const response of both) {
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().task_id, pin.task_id);
    }
    assert.equal(sent.length, 1);
    assert.equal((await post("/prepare", { revision })).statusCode, 409);
    control.tick(Date.now() + 500);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0], sent[1]);
    allowed = false;
    control.tick(Date.now() + 1000);
    allowed = true;
    control.tick(Date.now() + 71000);
    assert.equal((await submit(pin)).json().status, "UNKNOWN");
    assert.equal(sent.length, 2);
    const record = store.taskView(store.task(pin.task_id));
    assertValid("task-detail", record);
    assert.equal(record.result.service_result, "unknown");
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("late snapshots cannot replace a refresh after a completed operation", async () => {
  const replies: any[] = [];
  const s = new ServiceSession((type, body) => {
    replies.push(body);
    return true;
  });
  const before = s.inventory();
  s.invalidate();
  const after = s.inventory();
  const data = sample("service-result").body.data;
  s.receive({ request_id: replies[0].request_id, data });
  await assert.rejects(before);
  assert.equal(s.inventory(), after);
  s.receive({ request_id: replies[1].request_id, data });
  assert.equal((await after).snapshot, data.snapshot);
});
