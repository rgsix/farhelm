import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { buildServer } from "../src/server.js";

async function fixture(t: test.TestContext, agent = false) {
  const dataDir = mkdtempSync(join(tmpdir(), "farhelm-rate-"));
  if (agent)
    execFileSync(
      "bash",
      ["../../deploy/dev/generate-tls.sh", join(dataDir, "tls")],
      { stdio: "ignore" },
    );
  const s = await buildServer({
    dataDir,
    ...(agent
      ? {
          tlsCert: join(dataDir, "tls/server.crt"),
          tlsKey: join(dataDir, "tls/server.key"),
        }
      : { deviceAccess: "ssh-only" as const, webProtocol: "http" as const }),
    adminUsername: "admin",
    adminPassword: "RateLimit123",
  });
  t.after(async () => {
    await s.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return s.app;
}

test("IP-rejected HTTP traffic does not exhaust the global budget", async (t) => {
  const app = await fixture(t);
  for (let i = 0; i < 10001; i++) {
    const r = await app.inject({ url: "/healthz", remoteAddress: "192.0.2.1" });
    assert.equal(r.statusCode, i < 1000 ? 200 : 429);
  }
  assert.equal(
    (await app.inject({ url: "/healthz", remoteAddress: "192.0.2.2" }))
      .statusCode,
    200,
  );
});

test("malformed and IP-rejected logins leave capacity for another source", async (t) => {
  const app = await fixture(t);
  for (let i = 0; i < 101; i++) {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/login",
      payload: {},
      remoteAddress: "192.0.2.1",
    });
    assert.equal(r.statusCode, 400);
  }
  for (let i = 0; i < 101; i++) {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/login",
      payload: { username: `missing-${i}`, password: "wrong" },
      remoteAddress: "192.0.2.1",
    });
    assert.equal(r.statusCode, i < 20 ? 401 : 429);
  }
  const r = await app.inject({
    method: "POST",
    url: "/api/v1/login",
    payload: { username: "admin", password: "RateLimit123" },
    remoteAddress: "192.0.2.2",
  });
  assert.equal(r.statusCode, 200);
});

test("username-rejected logins do not consume the global password budget", async (t) => {
  const app = await fixture(t);
  for (let i = 0; i < 101; i++) {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/login",
      payload: { username: "missing", password: "wrong" },
      remoteAddress: `192.0.2.${i + 1}`,
    });
    assert.equal(r.statusCode, i < 10 ? 401 : 429);
  }
  const r = await app.inject({
    method: "POST",
    url: "/api/v1/login",
    payload: { username: "admin", password: "RateLimit123" },
    remoteAddress: "192.0.2.200",
  });
  assert.equal(r.statusCode, 200);
});

test("authentication bursts get spaced retry hints without sharing IP budgets", async (t) => {
  const app = await fixture(t, true);
  const request = (purpose = "auth", remoteAddress = "192.0.2.2") =>
    app.inject({
      method: "POST",
      url: "/api/agent/challenge",
      remoteAddress,
      payload: { v: 1, purpose },
    });
  for (let i = 0; i < 60; i++) assert.equal((await request()).statusCode, 400);
  const first = await request();
  assert.equal(first.statusCode, 429);
  assert.equal(first.json().error, "RATE_LIMIT");
  const delay = Number(first.headers["retry-after"]);
  assert.ok(delay >= 1 && delay <= 30);
  for (let i = 0; i < 8; i++) await request();
  assert.ok(Number((await request()).headers["retry-after"]) > delay);
  assert.equal((await request("auth", "192.0.2.3")).statusCode, 400);
  for (let i = 0; i < 60; i++)
    assert.equal((await request("enroll")).statusCode, 400);
  assert.equal((await request("enroll")).statusCode, 429);
});
