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
