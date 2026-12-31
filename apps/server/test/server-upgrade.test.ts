import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { buildServer } from "../src/server.js";
import { runtimeConfig } from "../src/runtime-config.js";
import { base32Decode, totpCode } from "../src/totp.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";

const password = "upgrade-test-password1";
const route = "/system/upgrade";
const tag = "v99.10.0";
const submit = { v: 1, password, target_tag: tag };
const current = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;
const release = (overrides = {}) =>
  Response.json({
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-01-10T01:00:00Z",
    name: "Stable",
    body: "Notes",
    ...overrides,
  });
async function fixture(t: TestContext, enabled = true) {
  const dataDir = mkdtempSync(join(tmpdir(), "fh-server-upgrade-"));
  const dir = join(dataDir, "web-upgrade");
  const status = join(dir, "status.json");
  const request = join(dir, "request.json");
  const calls: { url: string; init?: RequestInit }[] = [];
  let respond = async () => release();
  const { app, store, close } = await buildServer({
    dataDir,
    deviceAccess: "ssh-only",
    webProtocol: "http",
    adminUsername: "admin",
    adminPassword: password,
    webUpgradeEnabled: enabled,
    releaseFetcher: async (url, init) => {
      calls.push({ url: String(url), init });
      return respond();
    },
  });
  t.after(async () => {
    await close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  let token = "";
  async function api(
    path: string,
    body?: object,
    expect: number | number[] = 200,
    auth = token,
  ) {
    const res = await app.inject({
      method: body ? "POST" : "GET",
      url: "/api/v1" + path,
      payload: body,
      headers: auth ? { authorization: "Bearer " + auth } : {},
    });
    assert.ok(
      [expect].flat().includes(res.statusCode),
      path + " " + res.statusCode + " " + res.body,
    );
    assert.equal(res.headers["cache-control"], "no-store");
    return res.json();
  }
  const login = await api("/login", { username: "admin", password });
  token = login.access_token;
  const get = async () =>
    assertValid("system-upgrade-response", await api(route));
  const check = async () =>
    assertValid(
      "system-upgrade-check-response",
      await api(route + "/check", { v: 1 }),
    );
  const audits = async () =>
    (await api("/audit")).audit
      .filter((e: any) => e.action.startsWith("system.upgrade_"))
      .map((e: any) => assertValid("audit", e));
  return {
    dataDir,
    dir,
    status,
    request,
    api,
    check,
    get,
    store,
    calls,
    audits,
    id: login.user.id,
    setReply: (fn: typeof respond) => {
      respond = fn;
    },
  };
}

test("runtime switch defaults off, requires 1 and a writable real directory", async (t) => {
  for (const value of [undefined, "0", "true", "1"]) {
    const { config } = runtimeConfig({
      FLEET_DEVICE_ACCESS: "ssh-only",
      FLEET_WEB_PROTOCOL: "http",
      FLEET_WEB_UPGRADE_ENABLED: value,
    });
    assert.equal(config.webUpgradeEnabled, value === "1");
  }
  const off = await fixture(t, false);
  assert.deepEqual(await off.get(), {
    v: 1,
    current_version: current,
    deployment_mode: "other",
    web_upgrade_enabled: false,
    latest_release: null,
    job: null,
    watcher_stale: false,
  });
  assert.equal(
    (await off.api(route, submit, 409)).error,
    "WEB_UPGRADE_DISABLED",
  );
  assert.equal(off.calls.length, 0);
  const f = await fixture(t);
  symlinkSync(off.dataDir, f.dir);
  assert.equal((await f.get()).web_upgrade_enabled, false);
  assert.equal((await f.api(route, submit, 409)).error, "WEB_UPGRADE_DISABLED");
  assert.ok(!existsSync(join(off.dataDir, "request.json")));
});

test("all three endpoints reject anonymous requests, non-admin users and API tokens", async (t) => {
  const f = await fixture(t);
  f.store.seedUser({
    username: "ops",
    password,
    role: "ops",
    deviceScope: "*",
  });
  const user = (await f.api("/login", { username: "ops", password }))
    .access_token;
  const { secret } = await f.api("/api-tokens", {
    v: 1,
    name: "token",
    permissions: ["devices.read"],
    device_scope: "*",
    expires_at: Date.now() + 3600000,
  });
  for (const [path, body] of [
    [route, undefined],
    [route + "/check", { v: 1 }],
    [route, submit],
  ] as const) {
    await f.api(path, body, 401, "");
    assert.equal((await f.api(path, body, 403, user)).error, "ADMIN_REQUIRED");
    assert.equal(
      (await f.api(path, body, 403, secret)).error,
      "API_TOKEN_ENDPOINT_DENIED",
    );
  }
  assert.equal(f.calls.length, 0);
  assert.ok(!existsSync(f.dir));
});

test("check contacts the fixed official endpoint, bounds notes, caches for GET and filters unpublished releases", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.get()).latest_release, null);
  assert.equal(f.calls.length, 0);
  f.setReply(async () =>
    release({ body: "x".repeat(9000), html_url: "http://example.org" }),
  );
  const result = await f.check();
  const { url, init } = f.calls[0]!;
  assert.equal(
    url,
    "https://api.github.com/repos/chenrgSix/farhelm/releases/latest",
  );
  assert.equal(init?.redirect, "error");
  assert.ok(init?.signal instanceof AbortSignal);
  assert.deepEqual(init?.headers, {
    Accept: "application/vnd.github+json",
    "User-Agent": "farhelm-server",
  });
  assert.equal(result.current_version, current);
  assert.equal(result.latest_release.update_available, true);
  assert.equal(result.latest_release.notes.length, 8192);
  assert.equal(
    result.latest_release.html_url,
    "https://github.com/chenrgSix/farhelm/releases/tag/" + tag,
  );
  assert.deepEqual((await f.get()).latest_release, result.latest_release);
  f.setReply(async () => release({ tag_name: "v" + current }));
  assert.equal((await f.check()).latest_release.update_available, false);
  for (const fetcher of [
    async () => new Response(null, { status: 404 }),
    async () => release({ draft: true }),
    async () => release({ prerelease: true }),
    async () => release({ tag_name: "v99.0.0-rc1" }),
  ]) {
    f.setReply(fetcher);
    assert.deepEqual(await f.check(), {
      v: 1,
      current_version: current,
      latest_release: null,
      no_release: true,
    });
    assert.equal((await f.get()).latest_release, null);
  }
  assert.equal(
    (await f.api(route + "/check", { v: 1 }, 429)).error,
    "RATE_LIMIT",
  );
  assert.equal(f.calls.length, 6);
});

test("strict input validation, no arbitrary upstream, stable 502 for network and HTTP errors", async (t) => {
  const f = await fixture(t);
  for (const path of [route, route + "/check"]) {
    assert.equal(
      (await f.api(path, { v: 1, url: "https://example.org" }, 400)).error,
      "UNKNOWN_FIELD",
    );
    assert.equal(
      (await f.api(path, { v: 2 }, 400)).error,
      "UNSUPPORTED_VERSION",
    );
  }
  assert.equal(f.calls.length, 0);
  for (const reply of [
    async () => {
      throw Error("sensitive-network-info");
    },
    async () => new Response(null, { status: 500 }),
  ]) {
    f.setReply(reply);
    assert.deepEqual(await f.api(route + "/check", { v: 1 }, 502), {
      v: 1,
      error: "RELEASE_CHECK_FAILED",
    });
  }
  await f.api(route, submit, 502);
  assert.ok(!existsSync(f.dir));
});

test("only a strictly newer official tag may be submitted, including after a cache expiry", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const target_tag of [
    "main",
    "v1.2.3-beta",
    "--skip-backup",
    "v1.0.0/../a",
    "v01.2.3",
  ])
    assert.equal(
      (await f.api(route, { ...submit, target_tag }, 400)).error,
      "INVALID_UPGRADE_TARGET",
    );
  await f.api(route, submit, 429);
  t.mock.timers.tick(61000);
  for (const target_tag of ["v" + current, "v0.0.0"])
    assert.equal(
      (await f.api(route, { ...submit, target_tag }, 409)).error,
      "UPGRADE_NOT_NEWER",
    );
  assert.equal(f.calls.length, 0);
  await f.check();
  assert.equal(
    (await f.api(route, { ...submit, target_tag: "v99.9.0" }, 409)).error,
    "UPGRADE_TARGET_MISMATCH",
  );
  assert.equal(f.calls.length, 1);
  t.mock.timers.tick(600001);
  f.setReply(async () => release({ tag_name: "v99.11.0" }));
  assert.equal(
    (await f.api(route, submit, 409)).error,
    "UPGRADE_TARGET_MISMATCH",
  );
  assert.equal(f.calls.length, 2);
  assert.ok(!existsSync(f.request));
});

test("interactive password, fresh TOTP only and denial audits omit credentials", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  assert.equal(
    (await f.api(route, { ...submit, password: "wrong-pass" }, 401)).error,
    "INVALID_CREDENTIALS",
  );
  const setup = await f.api("/me/totp/setup", {
    v: 1,
    current_password: password,
  });
  const code = () =>
    totpCode(base32Decode(setup.secret), Math.floor(Date.now() / 30000));
  const activated = await f.api("/me/totp/enable", { v: 1, code: code() });
  assert.equal((await f.api(route, submit, 400)).error, "TOTP_CODE_REQUIRED");
  for (const totp_code of [activated.recovery_codes[0], code(), "bad"])
    assert.equal(
      (await f.api(route, { ...submit, totp_code }, 401)).error,
      "INVALID_TOTP_CODE",
    );
  assert.ok(!existsSync(f.dir));
  t.mock.timers.tick(61000);
  const totp_code = code();
  const accepted = await f.api(route, { ...submit, totp_code });
  assertValid("system-upgrade-queued", accepted);
  rmSync(f.dir, { recursive: true });
  assert.equal(
    (await f.api(route, { ...submit, totp_code }, 401)).error,
    "INVALID_TOTP_CODE",
  );
  const events = await f.audits();
  assert.equal(
    events.filter((e: any) => e.action === "system.upgrade_denied").length,
    6,
  );
  assert.equal(
    events.filter((e: any) => e.action === "system.upgrade_requested").length,
    1,
  );
  for (const secret of [
    password,
    "wrong-pass",
    setup.secret,
    activated.recovery_codes[0],
    totp_code,
  ])
    assert.ok(!JSON.stringify(events).includes(JSON.stringify(secret)));
});

test("concurrent submissions publish one private queue after audit, unclaimed jobs go stale and can be replaced", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const original = f.store.audit.bind(f.store);
  const spy = t.mock.method(
    f.store,
    "audit",
    (...args: Parameters<typeof f.store.audit>) => {
      if (args[0] === "system.upgrade_requested")
        assert.ok(!existsSync(f.request) && !existsSync(f.status));
      return original(...args);
    },
  );
  const results = await Promise.all(
    [1, 2].map(() => f.api(route, submit, [200, 409])),
  );
  spy.mock.restore();
  assert.equal(
    results.filter((r) => r.error === "UPGRADE_ALREADY_IN_PROGRESS").length,
    1,
  );
  const { job } = assertValid(
    "system-upgrade-queued",
    results.find((r) => r.job),
  );
  assert.deepEqual(JSON.parse(readFileSync(f.status, "utf8")), job);
  const request = assertValid(
    "system-upgrade-trigger",
    JSON.parse(readFileSync(f.request, "utf8")),
  );
  assert.deepEqual(request, {
    request_id: job.request_id,
    target_tag: tag,
    requested_at: job.requested_at,
    requested_by: f.id,
  });
  assert.deepEqual(readdirSync(f.dir).sort(), ["request.json", "status.json"]);
  assert.equal(statSync(f.dir).mode & 0o777, 0o700);
  for (const path of [f.status, f.request])
    assert.equal(statSync(path).mode & 0o777, 0o600);
  const audit = await f.audits();
  assert.equal(audit.length, 1);
  assert.deepEqual(audit[0].detail, {
    request_id: job.request_id,
    from_version: current,
    target_tag: tag,
  });
  const status = await f.get();
  assert.equal(status.deployment_mode, "native-systemd");
  assert.deepEqual(status.job, job);
  assert.equal(status.watcher_stale, false);
  t.mock.timers.tick(45001);
  assert.equal((await f.get()).watcher_stale, true);
  await f.api(route, submit, 409);
  t.mock.timers.tick(255000);
  const replacement = await f.api(route, submit);
  assert.notEqual(replacement.job.request_id, job.request_id);
  rmSync(f.request);
  writeFileSync(
    f.status,
    JSON.stringify({ ...replacement.job, state: "building" }),
  );
  t.mock.timers.tick(300001);
  assert.equal((await f.get()).watcher_stale, false);
  await f.api(route, submit, 409);
});

test("corrupt and linked status is ignored, audit or storage failures never publish requests", async (t) => {
  const f = await fixture(t);
  mkdirSync(f.dir);
  for (const data of [
    "{",
    "{}",
    JSON.stringify({ v: 1, state: "queued", secret: password }),
    "x".repeat(5000),
  ]) {
    writeFileSync(f.status, data);
    assert.equal((await f.get()).job, null);
  }
  rmSync(f.status);
  symlinkSync(join(f.dataDir, "fleet.sqlite"), f.status);
  assert.equal((await f.get()).job, null);
  const trigger =
    "CREATE TRIGGER reject_upgrade BEFORE INSERT ON audit WHEN NEW.action='system.upgrade_requested' BEGIN SELECT RAISE(ABORT,'deny'); END";
  f.store.db.exec(trigger);
  assert.equal(
    (await f.api(route, submit, 503)).error,
    "AUDIT_STORAGE_FAILURE",
  );
  assert.ok(!existsSync(f.request));
  f.store.db.exec("DROP TRIGGER reject_upgrade");
  mkdirSync(f.request);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 301000 });
  assert.equal(
    (await f.api(route, submit, 503)).error,
    "UPGRADE_STORAGE_FAILURE",
  );
  assert.equal((await f.get()).job.state, "failed");
});

test("a revoked session cannot publish after an asynchronous release lookup", async (t) => {
  const f = await fixture(t);
  f.setReply(async () => {
    f.store.db.exec("DELETE FROM user_sessions");
    return release();
  });
  assert.equal((await f.api(route, submit, 401)).error, "SESSION_INVALID");
  assert.ok(!existsSync(f.dir));
});
