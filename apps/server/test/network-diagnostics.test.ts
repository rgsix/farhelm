import test from "node:test";
import assert from "node:assert/strict";
import {
  diagnosticTarget,
  DiagnosticSession,
  parseStages,
} from "../src/network-diagnostics.js";
import type { User } from "../src/types.js";
const admin: User = {
  id: "1",
  role: "admin",
  username: "admin",
  device_scope: "*",
};
const settings = {
  revision: 2,
  enabled: true,
  interval_secs: 30,
  timeout_ms: 1000,
  failure_threshold: 2,
  targets: ["tcp://127.0.0.1:8000", "http://localhost/"],
};
const request = { v: 1, kind: "probe", target: "0", revision: 2 };
test("only live configured targets can be diagnosed, including via authorized tokens", () => {
  const validate = (p: object, u = admin) =>
    diagnosticTarget({ ...request, ...p }, u, settings, {
      revision: 2,
      checks: [],
    });
  assert.equal(validate({}).target, "0");
  for (const p of [
    { target: "5" },
    { revision: 1 },
    { url: "http://localhost" },
    { target: "localhost" },
    { kind: "health" },
  ])
    assert.throws(() => validate(p));
  assert.throws(() => validate({}, { ...admin, api_token_id: "token" }));
  assert.equal(
    validate(
      {},
      {
        ...admin,
        api_token_id: "token",
        permissions: ["devices.read", "network.inspect", "network.diagnose"],
      },
    ).target,
    "0",
  );
  assert.throws(() =>
    validate({}, { ...admin, permissions: ["network.inspect"] }),
  );
});
test("diagnostics do not replay ambiguous requests or accept arbitrary report text", async () => {
  let sent = 0;
  const s = new DiagnosticSession(() => {
    sent++;
    return true;
  });
  const plan = diagnosticTarget(request, admin, settings, {
    revision: 2,
    checks: [],
  });
  const p = s.run("a", plan);
  assert.throws(() => s.run("b", plan));
  s.receive({ request_id: "b", state: "changed", stages: [] });
  s.close();
  assert.equal((await p).state, "unknown");
  assert.equal(sent, 1);
  const stage = {
    stage: "tcp",
    ok: true,
    duration_ms: 2,
    status: null,
    reason: "OK",
  };
  assert.throws(() => parseStages([stage, stage]));
  assert.throws(() => parseStages([{ ...stage, body: "secret" }]));
  assert.throws(() => parseStages([{ ...stage, reason: "secret" }]));
});
test("only matching stages can finish a configured HTTP check", async () => {
  const plan = diagnosticTarget({ ...request, target: "1" }, admin, settings, {
    revision: 2,
    checks: [],
  });
  let id = "run";
  const s = new DiagnosticSession((data) => {
    assert.deepEqual(data, {
      request_id: id,
      kind: id === "run" ? "probe" : "health",
      target: "1",
      revision: 2,
    });
    return true;
  });
  const pending = s.run("run", plan);
  const submit = (stages: unknown[]) =>
    s.receive({ request_id: id, state: "complete", stages });
  const dns = {
    stage: "dns",
    ok: true,
    reason: "OK",
    duration_ms: 1,
    status: null,
  };
  const tcp = { ...dns, stage: "tcp" },
    http = { ...dns, stage: "http", status: 500, reason: "HTTP_RESPONSE" };
  assert.throws(() => submit([dns]));
  assert.throws(() => submit([dns, tcp]));
  assert.throws(() => submit([dns, http]));
  assert.throws(() =>
    submit([dns, { ...tcp, ok: false, reason: "TLS_FAILED" }]),
  );
  assert.throws(() => submit([dns, tcp, { ...http, reason: "OK" }]));
  assert.throws(() => submit([dns, tcp, http, { ...dns, stage: "health" }]));
  submit([dns, tcp, http]);
  assert.equal((await pending).stages[2]!.status, 500);
  id = "business";
  const check = s.run(id, {
    ...plan,
    kind: "health",
    phases: [...plan.phases, "health"],
    expected: 200,
  });
  assert.throws(() => submit([dns, tcp, http, { ...dns, stage: "health" }]));
  submit([
    dns,
    tcp,
    http,
    { ...dns, stage: "health", ok: false, reason: "HTTP_STATUS_MISMATCH" },
  ]);
  assert.equal((await check).stages.at(-1)!.ok, false);
});
