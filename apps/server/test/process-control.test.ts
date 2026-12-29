import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { Store } from "../src/store.js";
import { RateLimiter } from "../src/util.js";
import { ProcessSession } from "../src/processes.js";
import {
  registerProcessControl,
  validateOutcome,
} from "../src/process-control.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";
const page = JSON.parse(
  readFileSync(
    new URL(
      "../../../contracts/v1/fixtures/valid/process-result.json",
      import.meta.url,
    ),
    "utf8",
  ),
).body.data;
test("control rechecks authority, confines pins to their connection, commits audit before sending and settles uncertainty without replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "farhelm-signal-"));
  const store = new Store(dir),
    app = Fastify();
  try {
    const user = store.seedUser({
      username: "test",
      role: "admin",
      password: "test-password1",
      deviceScope: "*",
    });
    store.db
      .prepare(
        "INSERT INTO devices(id,name,public_key,created_at) VALUES('one','test','test',1)",
      )
      .run();
    let session = new ProcessSession(true),
      owner = "owner",
      revoked = false;
    const sent: any[] = [];
    function send(type: string, body: any) {
      if (type === "task.assign") {
        assertValid("process-signal", body);
        sent.push(body);
        return true;
      }
      if (type === "agent.processes.prepare")
        assertValid("process-prepare", { v: 1, type, body });
      session.receive({
        request_id: body.request_id,
        data: type === "agent.processes.query" ? page : { ready: true },
      });
      return true;
    }
    const control = registerProcessControl(app, {
      store,
      rate: new RateLimiter(),
      authorize: () => ({
        id: "one",
        owner,
        user: revoked ? { ...user, permissions: [] } : user,
      }),
      online: () => ({ session, send }),
      availableStorage() {},
    });
    const path = "/api/v1/devices/one/processes/" + page.items[0].ref;
    const post = (suffix: string, b: object) =>
      app.inject({
        url: path + suffix,
        method: "POST",
        payload: { v: 1, signal: "Term", ...b },
        headers: { "idempotency-key": "once" },
      });
    const first = (await post("/prepare", {})).json();
    assert.ok(first.confirmation);
    const submit = (pin: any) =>
      post("/terminate", { confirmation: pin.confirmation, reason: "test" });
    owner = "other";
    assert.equal((await submit(first)).statusCode, 409);
    owner = "owner";
    revoked = true;
    assert.equal((await submit(first)).statusCode, 403);
    revoked = false;
    session = new ProcessSession(true);
    assert.equal((await submit(first)).statusCode, 409);
    const expired = (await post("/prepare", {})).json();
    control.tick(Date.now() + 20000);
    assert.equal((await submit(expired)).statusCode, 409);
    const pin = (await post("/prepare", {})).json();
    store.db.exec(
      "CREATE TRIGGER fail_process BEFORE INSERT ON audit WHEN NEW.action='process.signal_requested' BEGIN SELECT RAISE(ABORT,'audit failed'); END",
    );
    assert.equal((await submit(pin)).statusCode, 500);
    assert.equal(sent.length, 0);
    assert.equal(
      store.db.prepare("SELECT count(*) AS n FROM tasks").get()?.n,
      0,
    );
    store.db.exec("DROP TRIGGER fail_process");
    assert.equal((await submit(pin)).statusCode, 200);
    assert.equal((await submit(pin)).statusCode, 200);
    assert.equal(sent.length, 1);
    assert.equal((await post("/prepare", {})).statusCode, 409);
    session = new ProcessSession(true);
    control.tick(Date.now() + 30000);
    assert.equal(store.task(pin.task_id).status, "UNKNOWN");
    assert.equal(sent.length, 1);
    assert.equal((await submit(pin)).json().status, "UNKNOWN");
    assert.equal(sent.length, 1);
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("process outcome validation rejects false success and extra output fields", () => {
  const result = {
    status: "FAILED",
    outcome: "running",
    started_at: 1,
    finished_at: 2,
    audit_complete: true,
  };
  validateOutcome(result);
  for (const bad of [
    { status: "SUCCEEDED" },
    { outcome: "unknown" },
    { stdout: {} },
    { finished_at: 0 },
    { audit_complete: false },
  ])
    assert.throws(() => validateOutcome({ ...result, ...bad }));
});
