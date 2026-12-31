import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign, X509Certificate } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { buildServer } from "../../apps/server/dist/server.js";
import { Store } from "../../apps/server/dist/store.js";
import { hash } from "../../apps/server/dist/util.js";
import { initialize } from "../../deploy/server/bootstrap.mjs";
import { issueLocal, waitDevice } from "../../deploy/server/enroll-local.mjs";
import {
  agentBinary,
  assertSeed,
  seedFixture,
} from "./agent-release-fixture.mjs";

const { WebSocket } = createRequire(import.meta.url)(
  "../../apps/server/node_modules/ws",
);
const name = "本机 node-1";
const user = "farhelm-agent";
async function fixture(t, overrides = {}) {
  const data = mkdtempSync(join(os.tmpdir(), "fh-local-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await initialize({
    FLEET_DATA_DIR: data,
    FARHELM_PUBLIC_HOST: "control.example.test",
    FLEET_AGENT_PUBLIC_PORT: "9444",
    FARHELM_MANAGE_LOCAL: "1",
    ...overrides,
  });
  // Only mock the OS account lookup. File ownership, SQLite, TLS, WebSocket
  // and Ed25519 challenges use the real test process and platform.
  t.mock.method(os, "userInfo", () => ({
    username: "farhelm",
    uid: process.geteuid() || 1,
  }));
  return data;
}

test("private CA covers both origins and local issuance is short-lived, hashed and audited", async (t) => {
  const data = await fixture(t, { FLEET_WEB_PROTOCOL: "http" });
  const leaf = new X509Certificate(
    JSON.parse(readFileSync(join(data, "certificates/active.json"))).cert,
  );
  assert.ok(leaf.checkHost("control.example.test"));
  assert.ok(leaf.checkIP("127.0.0.1"));
  const start = Date.now();
  const result = issueLocal(data, name, user);
  assert.equal(result.connect_ip, "127.0.0.1");
  assert.equal(result.server_url, "https://127.0.0.1:9444");
  assert.equal(result.web_url, "http://control.example.test:8443");
  assert.match(result.enrollment_token, /^[\w-]{43}$/);
  assert.ok(
    result.expires_at >= start + 600000 &&
      result.expires_at <= Date.now() + 600000,
  );
  const store = new Store(data);
  t.after(() => store.close());
  const row = store.db.prepare("SELECT * FROM enrollment_tokens").get();
  assert.equal(row.token_hash, hash(result.enrollment_token));
  assert.equal(row.redeemed_device_id, null);
  assert.equal(row.expires_at, result.expires_at);
  const audit = store.db
    .prepare("SELECT * FROM audit WHERE action='enrollment.created'")
    .get();
  assert.equal(audit.actor_id, row.created_by);
  assert.equal(audit.actor_username, "admin");
  assert.deepEqual(JSON.parse(audit.detail_json), {
    expires_at: result.expires_at,
    name,
  });
  assert.equal(
    store.db.prepare("SELECT platform_server_url FROM system_settings").get()
      .platform_server_url,
    "https://control.example.test:9444",
  );
  const config = store.db
    .prepare("SELECT config_json FROM agent_installations")
    .get();
  assert.ok(
    !JSON.stringify([audit, row, config]).includes(result.enrollment_token),
  );
  store.db.exec("UPDATE users SET enabled=0");
  assert.throws(() => issueLocal(data, name, user), /enabled local admin/);
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM enrollment_tokens").get().n,
    1,
  );
});

test("rejects non-service accounts, incomplete installs and current SSH-only deployments", async (t) => {
  const data = await fixture(t);
  const issue = () => issueLocal(data, name, user);
  os.userInfo.mock.mockImplementationOnce(() => ({ username: "root", uid: 0 }));
  assert.throws(issue, /farhelm service account/);
  os.userInfo.mock.mockImplementationOnce(() => ({
    username: "other",
    uid: 123,
  }));
  assert.throws(issue, /farhelm service account/);
  writeFileSync(
    join(data, "deployment.json"),
    JSON.stringify({ settings: { device_access: "ssh-only" } }),
  );
  assert.throws(issue, /ssh-only/);
  writeFileSync(
    join(data, "installation.json"),
    JSON.stringify({ v: 1, complete: false }),
  );
  assert.throws(issue, /incomplete/);
});
test("rejects an SSH-only first boot", async (t) => {
  const data = await fixture(t, {
    FLEET_DEVICE_ACCESS: "ssh-only",
    FLEET_WEB_PROTOCOL: "http",
  });
  assert.throws(() => issueLocal(data, name, user), /ssh-only/);
});
test("control-only certificates are unchanged and cannot be used for loopback enrollment", async (t) => {
  const data = await fixture(t, { FARHELM_MANAGE_LOCAL: "0" });
  assert.throws(() => issueLocal(data, name, user), /127\.0\.0\.1 SAN/);
});

test("only the redeemed device's live control connection completes enrollment", async (t) => {
  const data = await fixture(t);
  const { cert, key } = JSON.parse(
    readFileSync(join(data, "certificates/active.json")),
  );
  const server = await buildServer({
    dataDir: data,
    tlsCert: cert,
    tlsKey: key,
  });
  t.after(() => server.close());
  await server.app.listen({ host: "127.0.0.1", port: 0 });
  const port = server.app.server.address().port;
  writeFileSync(
    join(data, "deployment.json"),
    JSON.stringify({
      settings: { device_access: "agent-ssh" },
      agent_listener_port: port,
    }),
  );
  const { enrollment_token, server_url } = issueLocal(data, name, user);
  assert.equal(server_url, "https://127.0.0.1:" + port);
  await assert.rejects(
    waitDevice(data, enrollment_token, 0),
    /did not come online/,
  );
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const public_key = publicKey
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
  const post = (action, payload) =>
    server.app.inject({
      method: "POST",
      url: "/api/agent/" + action,
      payload: { v: 1, ...payload },
    });
  async function prove(purpose, extra) {
    const challenge = (
      await post("challenge", { public_key, purpose, ...extra })
    ).json();
    const response = await post(purpose, {
      challenge_id: challenge.challenge_id,
      signature: sign(
        null,
        Buffer.from(challenge.signing_payload, "base64"),
        privateKey,
      ).toString("base64"),
      ...(purpose === "enroll" && { name }),
    });
    assert.equal(response.statusCode, 200);
    return response.json();
  }
  const { device_id } = await prove("enroll", { enrollment_token });
  assert.equal(
    server.store.db
      .prepare("SELECT agent_server_url FROM devices WHERE id=?")
      .get(device_id).agent_server_url,
    server_url,
  );
  const other = generateKeyPairSync("ed25519")
    .publicKey.export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
  assert.equal(
    (
      await post("challenge", {
        purpose: "enroll",
        public_key: other,
        enrollment_token,
      })
    ).statusCode,
    401,
  );
  await assert.rejects(
    waitDevice(data, enrollment_token, 0),
    /did not come online/,
  );
  const { access_token } = await prove("auth", { device_id });
  const ws = new WebSocket(`wss://127.0.0.1:${port}/agent/ws`, {
    ca: readFileSync(join(data, "ca.crt")),
    headers: { authorization: "Bearer " + access_token },
  });
  try {
    await once(ws, "open");
    ws.send(
      JSON.stringify({
        v: 1,
        type: "agent.hello",
        body: {
          agent_version: "0.3.8",
          capabilities: ["terminal.pty.v1", "terminal.policy.v1"],
        },
      }),
    );
    assert.equal(await waitDevice(data, enrollment_token, 3000), device_id);
    await assert.rejects(
      waitDevice(data, issueLocal(data, "other", user).enrollment_token, 0),
      /did not come online/,
    );
  } finally {
    ws.terminate();
  }
});

test("installer validates local arguments before sudo or platform checks", () => {
  const installer = resolve(import.meta.dirname, "../../install.sh");
  const run = (...args) =>
    spawnSync("bash", [installer, ...args], { encoding: "utf8" });
  assert.equal(spawnSync("bash", ["-n", installer]).status, 0);
  const help = run("--help");
  assert.equal(help.status, 0);
  for (const flag of [
    "--manage-local",
    "--local-device-name",
    "--local-agent-user",
    "--local-stacks-dir",
    "--local-agent-docker",
    "--agent-binary",
  ])
    assert.ok(help.stdout.includes(flag));
  for (const [flag, value] of [
    ["--ssh-only-http"],
    ["--local-agent-user", "root"],
    ["--local-agent-user", "farhelm"],
    ["--local-agent-user", "0"],
    ["--local-device-name", "bad\nname"],
    ["--local-device-name", " "],
    ["--local-device-name", "a".repeat(129)],
    ["--local-stacks-dir", "/var/lib/farhelm-certs"],
    ["--local-stacks-dir", "/var/lib/farhelm-certs/stacks"],
    ["--local-stacks-dir", "/var/lib"],
    ...["/", "relative", "/a/../b", "/./", "//", "/bad\npath"].map((path) => [
      "--local-stacks-dir",
      path,
    ]),
  ]) {
    const result = run("--manage-local", flag, ...(value ? [value] : []));
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(flag), result.stderr);
  }
  assert.match(run("--local-agent-docker").stderr, /require --manage-local/);
  const script = readFileSync(installer, "utf8");
  assert.match(script, /^local_certs=\/var\/lib\/farhelm-certs$/m);
  assert.match(
    script,
    /for path in .*"\$local_certs".*; do\s+\[\[ ! -e \$path && ! -L \$path/,
  );
  assert.match(
    script,
    /install -d -o "\$local_user" -g "\$group" -m 700 "\$local_certs"/,
  );
});

// Exercise the installed-Server branch in a private tree. Skip the Linux
// preflight/privilege escalation and simulate systemd and account management.
function nativeInstaller(t) {
  const root = mkdtempSync(join(os.tmpdir(), "fh-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "var/lib/farhelm");
  const prefix = join(root, "opt/farhelm");
  const input = join(root, "input");
  const script = join(root, "install.sh");
  for (const dir of [
    "var/lib/farhelm",
    "opt/farhelm/current/deploy/server",
    "opt/farhelm/current/apps/server/resources",
    "opt/farhelm/runtime/bin",
    "run/lock",
    "etc/systemd/system",
    "etc/farhelm",
  ])
    mkdirSync(join(root, dir), { recursive: true });
  symlinkSync(process.execPath, join(prefix, "runtime/bin/node"));
  writeFileSync(join(prefix, "installed"), "");
  writeFileSync(join(data, "ca.crt"), "fixture");
  writeFileSync(
    join(prefix, "current/apps/server/resources/seed-agent-release.mjs"),
    seedFixture,
  );
  writeFileSync(join(prefix, "current/deploy/server/healthcheck.mjs"), "");
  writeFileSync(
    join(prefix, "current/deploy/server/enroll-local.mjs"),
    `
    if (process.argv[2] === "--issue")
      console.log(JSON.stringify({
        enrollment_token: "x".repeat(43), server_url:"https://127.0.0.1:8444", web_url:"https://localhost:8443"
      }));
  `,
  );
  const shell = readFileSync(
    resolve(import.meta.dirname, "../../install.sh"),
    "utf8",
  );
  const mocks = `
uname() { echo arm64; }
flock() { :; }
getent() { return 1; }
useradd() { :; }
chgrp() { :; }
id() { if [[ $2 == farhelm ]]; then echo 123; else echo 124; fi; }
systemctl() { if [[ $1 == show ]]; then echo not-found; fi; }
runuser() {
  [[ $1 == -u && $2 == farhelm && $3 == -- ]] || return 1
  shift 3; "$@"
}
install() {
  local args=()
  while (($#)); do
    case "$1" in -o|-g) shift 2;; *) args+=("$1"); shift;; esac
  done
  command install "\${args[@]}"
}
`;
  const isolated =
    shell.slice(0, shell.indexOf("[[ $(uname -s)")) +
    mocks +
    shell.slice(
      shell.indexOf("prefix=/opt/farhelm;"),
      shell.indexOf("[[ ! -e $prefix ||"),
    );
  writeFileSync(
    script,
    isolated.replaceAll(
      /\/(opt\/farhelm|var\/lib\/farhelm|etc\/farhelm|etc\/systemd|usr\/local\/bin|run\/farhelm-enroll|run\/lock)/g,
      root + "$&",
    ),
  );
  function install(bytes, ...args) {
    writeFileSync(input, bytes);
    const result = spawnSync(
      "bash",
      [script, "--agent-binary", input, ...args],
      {
        encoding: "utf8",
        timeout: 10000,
      },
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result;
  }
  return { data, prefix, install };
}

test("managed installation publishes the running architecture and a live offline Server discovers it without a list request", async (t) => {
  const { data, prefix, install } = nativeInstaller(t);
  const tls = await fixture(t);
  const { cert, key } = JSON.parse(
    readFileSync(join(tls, "certificates/active.json")),
  );
  const server = await buildServer({
    dataDir: data,
    tlsCert: cert,
    tlsKey: key,
    agentReleaseAutoSync: false,
    agentInstall: {
      distDir: join(data, "agent-dist"),
      publicUrl: "https://localhost",
    },
  });
  t.after(() => server.close());
  const bytes = agentBinary("aarch64");
  install(bytes, "--manage-local", "--local-device-name", "test");
  assert.deepEqual(readFileSync(join(prefix, "agent/farhelm-agent")), bytes);
  const manifest = assertSeed(data, "aarch64", bytes);
  const release = server.store.db.prepare(
    "SELECT * FROM agent_releases WHERE arch='aarch64'",
  );
  await t.waitFor(() => assert.equal(release.get()?.sha256, manifest.sha256), {
    timeout: 3000,
  });
  assert.equal(release.get().source, "directory");
  assert.equal(
    server.store.db
      .prepare(
        "SELECT count(*) n FROM audit WHERE action='agent.release_imported'",
      )
      .get().n,
    1,
  );
});

test("binary-only install seeds packages without a service and preserves equal/newer builds and unreadable build info", (t) => {
  const { data, prefix, install } = nativeInstaller(t);
  const bytes = agentBinary("aarch64");
  install(bytes);
  assert.equal(existsSync(join(prefix, "agent")), false);
  assertSeed(data, "aarch64", bytes);
  for (const input of [
    agentBinary("aarch64", "1.9.9"),
    agentBinary("aarch64", "1.10.0", 1),
    agentBinary("aarch64", "invalid"),
    agentBinary("aarch64").subarray(0, 64),
    agentBinary("x86_64"),
  ]) {
    install(input);
    assertSeed(data, "aarch64", bytes);
  }
  const newer = agentBinary("aarch64", "1.11.0");
  install(newer);
  assertSeed(data, "aarch64", newer, "1.11.0");
});
