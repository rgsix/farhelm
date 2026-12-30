import { once } from "node:events";
import ssh2 from "ssh2";
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { buildServer } from "../src/server.js";
import {
  base32Decode,
  base32Encode,
  totpCode,
  verifyTotp,
  otpAuthUri,
} from "../src/totp.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";

test("RFC 4648 and RFC 6238 SHA1 vectors, skew and monotonic replay protection", () => {
  const bytes = Buffer.from("12345678901234567890");
  assert.equal(base32Encode(Buffer.from("foobar")), "MZXW6YTBOI");
  assert.equal(base32Decode("MZXW6YTBOI======").toString(), "foobar");
  assert.throws(() => base32Decode("AB0"));
  assert.match(otpAuthUri("me@example.com", "A"), /me%40example.com\?secret=A/);
  for (const [seconds, code] of [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ] as const) {
    const step = Math.floor(seconds / 30);
    for (const delta of [-1, 0, 1])
      assert.equal(
        verifyTotp(bytes, code, seconds * 1000 + delta * 30000, null),
        step,
      );
    assert.equal(verifyTotp(bytes, code, seconds * 1000, step), null);
    assert.equal(verifyTotp(bytes, code, seconds * 1000 + 60000, null), null);
  }
  assert.equal(verifyTotp(bytes, "2870820", 59000, null), null);
});

const root = mkdtempSync(join(tmpdir(), "farhelm-totp-"));
execFileSync("bash", ["../../deploy/dev/generate-tls.sh", join(root, "tls")], {
  stdio: "ignore",
});
after(() => rmSync(root, { recursive: true, force: true }));
const password = "totp-test-password1";
const current = { v: 1, current_password: password };
async function fixture(t: TestContext, ssh = false) {
  const server = await buildServer({
    dataDir: mkdtempSync(join(root, "data-")),
    tlsCert: join(root, "tls/server.crt"),
    tlsKey: join(root, "tls/server.key"),
    adminUsername: "admin",
    adminPassword: password,
    ...(ssh ? { ssh: { host: "127.0.0.1", port: 0 } } : {}),
  });
  t.after(async () => {
    await server.app.close();
  });
  if (ssh) await server.app.listen({ host: "127.0.0.1", port: 0 });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const db = server.store.db;
  let admin = "";
  async function api(path: string, body?: any, auth = admin) {
    const r = await server.app.inject({
      method: body ? "POST" : "GET",
      url: "/api/v1" + path,
      payload: body,
      headers: auth ? { authorization: "Bearer " + auth } : {},
    });
    assert.equal(r.headers["cache-control"], "no-store");
    return r.json();
  }
  const login = (username = "admin") =>
    api("/login", { username, password }, "");
  const direct = await login();
  assertValid("login-response", direct);
  assert.equal(direct.user.totp_enabled, false);
  assert.deepEqual(Object.keys(direct).sort(), ["access_token", "user"]);
  admin = direct.access_token;
  async function enroll(auth = admin) {
    const setup = await api("/me/totp/setup", current, auth);
    assertValid("totp-setup-response", setup);
    assert.equal((await api("/me/totp", undefined, auth)).enabled, false);
    const code = () =>
      totpCode(base32Decode(setup.secret), Math.floor(Date.now() / 30000));
    assert.equal(
      (await api("/me/totp/enable", { v: 1, code: "bad" }, auth)).error,
      "INVALID_TOTP_CODE",
    );
    const enabled = await api("/me/totp/enable", { v: 1, code: code() }, auth);
    assertValid("totp-enable-response", enabled);
    const stored = JSON.stringify(db.prepare("SELECT * FROM user_totp").all());
    for (const value of [setup.secret, ...enabled.recovery_codes])
      assert.ok(!stored.includes(value));
    return { code, codes: enabled.recovery_codes, secret: setup.secret };
  }
  const finish = (c: any, code: string) =>
    api("/login/totp", { v: 1, challenge_token: c.challenge_token, code }, "");
  return { api, login, enroll, finish, admin, db, server, id: direct.user.id };
}

test("password alone gives no session, challenges expire or burn after five errors, and concurrent codes cannot replay", async (t) => {
  const { api, login, enroll, finish, db } = await fixture(t);
  const { code, codes, secret } = await enroll();
  const challenge = await login();
  assertValid("login-response", challenge);
  assert.equal(challenge.mfa_required, true);
  assert.equal(challenge.access_token, undefined);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM user_sessions").get()!.n,
    1,
  );
  assert.equal((await finish(challenge, code())).error, "INVALID_TOTP_CODE");
  for (let i = 0; i < 4; i++)
    assert.equal((await finish(challenge, "bad")).error, "INVALID_TOTP_CODE");
  assert.equal(
    (await finish(challenge, codes[0])).error,
    "MFA_CHALLENGE_EXPIRED",
  );
  const expired = await login();
  t.mock.timers.tick(300000);
  assert.equal(
    (await finish(expired, codes[0])).error,
    "MFA_CHALLENGE_EXPIRED",
  );
  const a = await login(),
    b = await login();
  const results = await Promise.all([finish(a, code()), finish(b, code())]);
  const success = results.findIndex((r) => !!r.access_token);
  assert.ok(success >= 0);
  assertValid("login-totp-response", results[success]);
  assert.equal(results[success].user.totp_enabled, true);
  assert.equal(results[1 - success].error, "INVALID_TOTP_CODE");
  assert.equal(
    (await finish([a, b][success], codes[0])).error,
    "MFA_CHALLENGE_EXPIRED",
  );
  assert.ok((await finish([a, b][1 - success], codes[0])).access_token);
  assert.equal(
    (await finish(await login(), codes[0])).error,
    "INVALID_TOTP_CODE",
  );
  const status = await api("/me/totp");
  assertValid("totp-status", status);
  assert.equal(status.recovery_remaining, 7);
  const audit = (await api("/audit")).audit;
  for (const event of audit) assertValid("audit", event);
  assert.ok(
    audit.some(
      (e: any) =>
        e.action === "user.login" && e.detail.method === "recovery_code",
    ),
  );
  const details = JSON.stringify(
    db.prepare("SELECT detail_json FROM audit").all(),
  );
  for (const value of [
    secret,
    ...codes,
    challenge.challenge_token,
    password,
    code(),
  ])
    assert.ok(!details.includes('"' + value + '"'));
});

test("setup requires password and same session, rotation requires a fresh TOTP, disable can use recovery", async (t) => {
  const { api, login, enroll, finish, db } = await fixture(t);
  const wrong = { v: 1, current_password: "wrong" };
  assert.equal(
    (await api("/me/totp/setup", wrong)).error,
    "CURRENT_PASSWORD_INCORRECT",
  );
  const setup = await api("/me/totp/setup", current);
  const oldCode = totpCode(
    base32Decode(setup.secret),
    Math.floor(Date.now() / 30000),
  );
  assert.equal(
    (
      await api(
        "/me/totp/enable",
        { v: 1, code: oldCode },
        (await login()).access_token,
      )
    ).error,
    "TOTP_SETUP_EXPIRED",
  );
  t.mock.timers.tick(600000);
  assert.equal(
    (await api("/me/totp/enable", { v: 1, code: oldCode })).error,
    "TOTP_SETUP_EXPIRED",
  );
  const { code, codes } = await enroll();
  assert.equal(
    (await api("/me/totp/setup", current)).error,
    "TOTP_ALREADY_ENABLED",
  );
  t.mock.timers.tick(30000);
  for (const op of ["disable", "recovery-codes"])
    assert.equal(
      (await api("/me/totp/" + op, { ...wrong, code: code() })).error,
      "CURRENT_PASSWORD_INCORRECT",
    );
  const rotate = "/me/totp/recovery-codes";
  assert.equal(
    (await api(rotate, { ...current, code: codes[0] })).error,
    "INVALID_TOTP_CODE",
  );
  const rotated = await api(rotate, { ...current, code: code() });
  assertValid("totp-recovery-codes-response", rotated);
  assert.equal(
    (await finish(await login(), codes[0])).error,
    "INVALID_TOTP_CODE",
  );
  assert.equal(
    (await api("/me/totp/disable", { ...current, code: code() })).error,
    "INVALID_TOTP_CODE",
  );
  assertValid(
    "totp-disable-response",
    await api("/me/totp/disable", {
      ...current,
      code: rotated.recovery_codes[0],
    }),
  );
  assert.equal(db.prepare("SELECT * FROM user_totp").get(), undefined);
  assert.ok((await login()).access_token);
  const events = (await api("/audit")).audit;
  for (const event of events) assertValid("audit", event);
  for (const action of [
    "user.totp_enabled",
    "user.totp_recovery_rotated",
    "user.totp_disabled",
  ])
    assert.ok(events.some((e: any) => e.action === action));
});

test("admin reset checks revision, revokes sessions and challenges, and is audited even for self", async (t) => {
  const { api, login, enroll, finish, server, id } = await fixture(t);
  const target = server.store.seedUser({
    username: "second",
    password,
    role: "business",
    deviceScope: [],
  });
  const auth = (await login("second")).access_token;
  const { codes } = await enroll(auth);
  const challenge = await login("second");
  const path = "/users/" + target.id + "/totp/reset";
  assert.equal((await api(path, { v: 1 }, auth)).error, "ADMIN_REQUIRED");
  const access = await api("/access");
  assertValid("access-management-response", access);
  const row = access.users.find((u: any) => u.id === target.id);
  assert.equal(row.totp_enabled, true);
  assert.equal(
    (await api(path, { v: 1, revision: row.revision - 1 })).error,
    "ACCESS_REVISION_CONFLICT",
  );
  assertValid(
    "totp-reset-response",
    await api(path, { v: 1, revision: row.revision }),
  );
  assert.equal((await api("/me", undefined, auth)).error, "SESSION_INVALID");
  assert.equal(
    (await finish(challenge, codes[0])).error,
    "MFA_CHALLENGE_EXPIRED",
  );
  assert.ok((await login("second")).access_token);
  await enroll();
  assertValid(
    "totp-reset-response",
    await api("/users/" + id + "/totp/reset", { v: 1 }),
  );
  assert.equal((await api("/me")).error, "SESSION_INVALID");
  const events = (await api("/audit", undefined, (await login()).access_token))
    .audit;
  for (const e of events) assertValid("audit", e);
  assert.equal(
    events.filter((e: any) => e.action === "user.totp_reset").length,
    2,
  );
});

test("API tokens stay scoped, password changes invalidate outstanding challenges, forced changes follow MFA", async (t) => {
  const { api, login, enroll, finish, db, id } = await fixture(t);
  const grant = await api("/api-tokens", {
    v: 1,
    name: "test",
    permissions: ["devices.read"],
    device_scope: "*",
    expires_at: Date.now() + 3600000,
  });
  assert.ok(grant.secret);
  const { codes } = await enroll();
  assert.equal((await api("/me", undefined, grant.secret)).totp_enabled, true);
  assert.equal(
    (await api("/me/totp", undefined, grant.secret)).error,
    "API_TOKEN_ENDPOINT_DENIED",
  );
  assert.equal(
    (await api("/me/totp/setup", current, grant.secret)).error,
    "API_TOKEN_ENDPOINT_DENIED",
  );
  db.prepare("UPDATE users SET must_change_password=1 WHERE id=?").run(id);
  const stale = await login();
  const challenge = await login();
  assert.equal(challenge.mfa_required, true);
  const session = await finish(challenge, codes[0]);
  assert.equal(session.user.must_change_password, true);
  assert.equal(
    (await api("/me/totp", undefined, session.access_token)).error,
    "PASSWORD_CHANGE_REQUIRED",
  );
  assert.equal(
    (
      await api(
        "/me/password",
        { ...current, new_password: "New-password2" },
        session.access_token,
      )
    ).ok,
    true,
  );
  assert.equal((await finish(stale, codes[1])).error, "MFA_CHALLENGE_EXPIRED");
  assert.equal(
    (await api("/login", { username: "admin", password: "New-password2" }, ""))
      .mfa_required,
    true,
  );
});

test("failure to persist the login audit rolls back both session issuance and recovery-code consumption", async (t) => {
  const { api, login, enroll, finish, db } = await fixture(t);
  const { codes } = await enroll();
  const challenge = await login();
  db.exec(
    "CREATE TEMP TRIGGER reject_login BEFORE INSERT ON audit WHEN NEW.action='user.login' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END",
  );
  assert.equal((await finish(challenge, codes[0])).error, "INTERNAL_ERROR");
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM user_sessions").get()!.n,
    1,
  );
  assert.equal((await api("/me/totp")).recovery_remaining, 8);
  db.exec("DROP TRIGGER reject_login");
  assertValid("login-totp-response", await finish(challenge, codes[0]));
  assert.equal((await api("/me/totp")).recovery_remaining, 7);
});

test("separate challenges share an account limit and management throttling is independent", async (t) => {
  const { api, login, enroll, finish } = await fixture(t);
  const { codes } = await enroll();
  for (let i = 0; i < 3; i++) {
    const challenge = await login();
    for (let j = 0; j < 5; j++)
      assert.equal((await finish(challenge, "bad")).error, "INVALID_TOTP_CODE");
  }
  const challenge = await login();
  assert.equal((await finish(challenge, codes[0])).error, "RATE_LIMIT");
  assert.equal((await api("/me/totp")).recovery_remaining, 8);
  t.mock.timers.tick(60001);
  assert.ok((await finish(challenge, codes[0])).access_token);
});

test("the password-only SSH gateway cannot create a session for an enrolled account", async (t) => {
  const { server, enroll, db } = await fixture(t, true);
  await enroll();
  const client = new ssh2.Client();
  // Authentication rejection can be followed by a socket reset during shutdown.
  const closed = new Promise<void>((resolve) =>
    client.once("close", () => resolve()),
  );
  client.on("error", () => {});
  try {
    const ready = once(client, "ready");
    client.connect({
      host: "127.0.0.1",
      port: server.ssh!.info().port,
      username: "admin",
      password,
      readyTimeout: 5000,
    });
    await assert.rejects(ready, /authentication/);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM user_sessions").get()!.n,
      1,
    );
    const denied = db
      .prepare(
        "SELECT detail_json FROM audit WHERE action='authorization.denied' ORDER BY id DESC LIMIT 1",
      )
      .get();
    assert.equal(
      JSON.parse(String(denied?.detail_json)).reason,
      "MFA_REQUIRED",
    );
  } finally {
    client.end();
    await closed;
  }
});
