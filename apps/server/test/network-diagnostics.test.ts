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
test("only live configured targets can be diagnosed, never via Token", () => {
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
  const p = s.run("a", request);
  assert.throws(() => s.run("b", request));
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
