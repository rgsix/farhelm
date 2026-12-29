import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { assertValid } from "../../../tests/contracts/validate.mjs";
import { Requests } from "../src/platform-monitor.js";
import { buildServer } from "../src/server.js";

test("minute histograms are bounded, merge errors and age out", () => {
  const requests = new Requests();
  for (let i = 0; i < 100; i++)
    requests.add("GET /x", i + 1, i === 0 ? 503 : 200, 0);
  requests.add("GET /x", 900, 429, 60000);
  const [one] = requests.read(1, 60000),
    [all] = requests.read(5, 60000);
  assert.equal(one!.requests, 1);
  assert.equal(all!.requests, 101);
  assert.equal(all!.errors, 1);
  assert.equal(all!.limited, 1);
  assert.equal(all!.p95_ms, 100);
  assert.deepEqual(requests.read(60, 61 * 60000), []);
  for (let i = 0; i < 200; i++) requests.add(String(i), 5, 200, 60000);
  assert.equal(requests.read(1, 60000).length, 129);
});
test("platform diagnostics require an interactive administrator and exclude URL values", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "fh-status-"));
  execFileSync(
    "bash",
    ["../../deploy/dev/generate-tls.sh", join(root, "tls")],
    { stdio: "ignore" },
  );
  const password = "test-platform-login1";
  const { app, store } = await buildServer({
    dataDir: join(root, "data"),
    tlsCert: join(root, "tls/server.crt"),
    tlsKey: join(root, "tls/server.key"),
    adminUsername: "admin",
    adminPassword: password,
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  store.seedUser({
    username: "reader",
    password,
    role: "ops",
    deviceScope: [],
  });
  const login = async (username: string) => ({
    authorization:
      "Bearer " +
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/login",
          payload: { username, password },
        })
      ).json().access_token,
  });
  const url = "/api/v1/settings/platform-status";
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal(
    (await app.inject({ url, headers: await login("reader") })).statusCode,
    403,
  );
  const headers = await login("admin");
  for (const query of [
    "?minutes=2",
    "?minutes=5&minutes=1",
    "?token=private-value",
  ])
    assert.equal(
      (await app.inject({ url: url + query, headers })).statusCode,
      400,
    );
  await app.inject({ url: "/api/v1/devices/private-id/network", headers });
  await app.inject({ url: "/private-path", headers });
  const res = await app.inject({ url: url + "?minutes=1440", headers });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.doesNotMatch(res.body, /private-|Bearer|test-platform/);
  const data = res.json();
  assert.ok(data.storage.fleet > 0);
  assert.ok(data.routes.length >= 2);
  assert.equal(data.devices.online, 0);
  assertValid("platform-status", data);
});
