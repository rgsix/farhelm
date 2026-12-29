// Isolated Linux container, temporary TLS/state, synthetic processes only.
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildServer } from "../../apps/server/dist/server.js";
import { assertValid } from "../contracts/validate.mjs";

const root = mkdtempSync(join(tmpdir(), "farhelm-files-test-")),
  tls = join(root, "tls");
const binary = resolve(
  process.env.FLEET_TEST_AGENT_BINARY ||
    ".dev/linux-target/debug/farhelm-agent",
);
const name = "farhelm-files-" + randomUUID();
const docker = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
let server,
  auth,
  browser,
  started = false;
const password = randomUUID();
async function call(path, payload, status = 200, key, method) {
  const response = await server.app.inject({
    method: method ?? (payload ? "POST" : "GET"),
    url: "/api/v1" + path,
    payload,
    headers: {
      ...(Buffer.isBuffer(payload)
        ? { "content-type": "application/octet-stream" }
        : {}),
      ...(auth ? { authorization: "Bearer " + auth } : {}),
      ...(key ? { "idempotency-key": key } : {}),
    },
  });
  const data = response.headers["content-type"]?.includes("octet-stream")
    ? response.rawPayload
    : response.json();
  assert.equal(response.statusCode, status, path + " " + (data.error || ""));
  return data;
}
async function waitFor(read, ms = 18000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await sleep(250);
  }
  throw new Error("observation timed out");
}
try {
  execFileSync("bash", ["deploy/dev/generate-tls.sh", tls], {
    stdio: "ignore",
  });
  server = await buildServer({
    dataDir: join(root, "data"),
    tlsCert: join(tls, "server.crt"),
    tlsKey: join(tls, "server.key"),
    adminUsername: "admin",
    adminPassword: password,
    testMode: true,
    webDist: resolve("apps/web/dist"),
  });
  await server.app.listen({ host: "0.0.0.0", port: 0 });
  const port = server.app.server.address().port;
  auth = (await call("/login", { username: "admin", password })).access_token;
  const grant = await call("/enrollment-tokens", { v: 1, ttl_seconds: 600 });
  const env = {
    ...process.env,
    FLEET_ENROLLMENT_TOKEN: grant.enrollment_token,
  };
  try {
    execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--init",
        "-d",
        "--name",
        name,
        "--mount",
        "type=bind,source=" +
          binary +
          ",target=/usr/local/bin/farhelm-agent,readonly",
        "--mount",
        "type=bind,source=" + tls + "/ca.crt,target=/tmp/ca.crt,readonly",
        "-e",
        "FLEET_SERVER_URL=https://host.docker.internal:" + port,
        "-e",
        "FLEET_CA_CERT=/tmp/ca.crt",
        "-e",
        "FLEET_STATE_DIR=/tmp/agent-state",
        "-e",
        "FLEET_DEVICE_NAME=files-test",
        "-e",
        "FLEET_ENROLLMENT_TOKEN",
        "--entrypoint",
        "/bin/sh",
        "farhelm-agent-dev:local",
        "-c",
        `
 set -e
 mkdir /tmp/files /tmp/files/archive
 echo hello >'/tmp/files/中文 配置.yaml'
 echo hidden >/tmp/files/.env
 ln -s /tmp/agent-state /tmp/files/linked
 truncate -s 3G /tmp/files/large.log
 mkfifo /tmp/files/pipe
 exec /usr/local/bin/farhelm-agent
 `,
      ],
      { env, stdio: "pipe" },
    );
    started = true;
  } catch {
    throw new Error("could not start disposable Linux test container");
  }
  assert.notEqual(docker("exec", name, "id", "-u"), "0");
  const device = await waitFor(async () =>
    (await call("/devices")).devices.find((d) => d.control_online),
  );
  const build = JSON.parse(
    docker("exec", name, "/usr/local/bin/farhelm-agent", "--build-info"),
  );
  assert.equal(device.agent_version, build.version);

  const base = "/devices/" + device.id + "/files",
    db = server.store.db;
  const actor = db
    .prepare("SELECT id FROM users WHERE username='admin'")
    .get().id;
  const put = (p, b, s = 200) => call(base + p, b, s, undefined, "PUT");
  const actions = ["read", "preview", "download", "upload"];
  const profile = {
    v: 1,
    name: "授权目录",
    path: "/tmp/files",
    revision: 0,
    actions,
    grants: [{ kind: "user", id: actor, actions }],
  };
  assert.deepEqual((await call(base + "/roots")).roots, []);
  await put("/settings", { ...profile, path: "/tmp/agent-state" }, 409);
  const root_id = (await put("/settings", profile)).id;
  await put("/settings", { ...profile, path: "/tmp/files/archive" }, 409);
  const obj = { v: 1, root_id, path: "" };
  const list = assertValid("file-list", await call(base + "/list", obj));
  const find = (n) => list.entries.find((e) => e.name === n);
  assert.equal(find("linked").kind, "link");
  assert.equal(find("pipe").kind, "blocked");
  assert.equal(find(".env"), undefined);
  assert.equal(find("large.log").size, 3 * 1024 ** 3);
  const file = find("中文 配置.yaml");
  const query = {
    ...obj,
    path: file.name,
    mode: "full",
    version: file.version,
  };
  assert.equal((await call(base + "/preview", query)).text, "hello\n");
  await call(base + "/stat", { ...obj, path: "../agent-state" }, 400);
  await call(base + "/list", { ...obj, path: "linked" }, 409);
  await put("/favorites", { ...obj, path: "archive", favorite: true });
  assert.equal((await call(base + "/favorites")).favorites.length, 1);
  console.log(
    "root grants, listing, sensitive files, special nodes and HTTPS preview passed",
  );
  const buf = Buffer.alloc(1024 * 1024 + 67, 52),
    hash = (b) => createHash("sha256").update(b).digest("hex");
  const request = {
    ...obj,
    direction: "upload",
    path: "check.txt",
    size: buf.length,
    sha256: hash(buf),
  };
  const transfers = base + "/transfers";
  const key = randomUUID();
  const up = await call(transfers, request, 200, key);
  assert.equal((await call(transfers, request, 200, key)).id, up.id);
  const url = "/transfers/" + up.id;
  await put(url + "/chunks/1", buf.subarray(1048576), 409);
  await put(url + "/chunks/0", buf.subarray(0, 1048576));
  await put(url + "/chunks/0", buf.subarray(0, 1048576));
  await put(url + "/chunks/1", buf.subarray(1048576));
  assert.equal(
    docker("exec", name, "ls", "-a", "/tmp/files").includes("check.txt"),
    false,
  );
  const commit = { v: 1, sha256: request.sha256 };
  await call(base + url + "/commit", commit);
  await waitFor(async () => (await call(base + url)).status === "done");
  assert.equal(
    docker("exec", name, "stat", "-c", "%a", "/tmp/files/check.txt"),
    "600",
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) n FROM events WHERE task_id=?").get(up.id).n,
    3,
  );
  const stat = await call(base + "/stat", { ...obj, path: "check.txt" });
  const down = await call(transfers, {
    ...obj,
    direction: "download",
    path: "check.txt",
    version: stat.entry.version,
    size: buf.length,
  });
  const get = transfers + "/" + down.id;
  assert.deepEqual(
    Buffer.concat([
      await call(get + "/chunks/0"),
      await call(get + "/chunks/1"),
    ]),
    buf,
  );
  assert.equal((await call(get + "/commit", commit)).status, "done");
  console.log(
    "ordered blocks, replays, SHA-256, download and durable receipts passed",
  );
  const empty = { ...request, path: "empty", size: 0, sha256: hash("") };
  const conflict = await call(transfers, empty, 200, randomUUID());
  docker("exec", name, "sh", "-c", "echo original >/tmp/files/empty");
  await call(
    transfers + "/" + conflict.id + "/commit",
    { v: 1, sha256: empty.sha256 },
    409,
  );
  assert.equal(docker("exec", name, "cat", "/tmp/files/empty"), "original");
  const cancel = await call(
    transfers,
    { ...empty, path: "cancel" },
    200,
    randomUUID(),
  );
  await call(transfers + "/" + cancel.id + "/cancel", { v: 1 });
  const pending = await call(
    transfers,
    { ...request, path: "blocked.txt" },
    200,
    randomUUID(),
  );
  await put("/settings", { ...profile, id: root_id, revision: 1, grants: [] });
  await put(
    "/transfers/" + pending.id + "/chunks/0",
    buf.subarray(0, 1048576),
    403,
  );
  await call(base + "/preview", query, 403);
  assert.deepEqual((await call(base + "/favorites")).favorites, []);
  await put("/settings", { ...profile, id: root_id, revision: 2 });
  console.log("concurrent name conflict, cancellation and revocation passed");
  const tokenConfig = {
    v: 1,
    name: "files-test",
    device_scope: [device.id],
    expires_at: Date.now() + 3600000,
  };
  await call(
    "/api-tokens",
    {
      ...tokenConfig,
      permissions: ["devices.read", "files.read", "files.upload"],
    },
    403,
  );
  const viewer = await call("/api-tokens", {
    ...tokenConfig,
    permissions: ["devices.read", "files.read", "files.preview"],
  });
  const original = auth;
  auth = viewer.secret;
  const visible = assertValid("file-roots", await call(base + "/roots"));
  assert.deepEqual(visible.roots[0].actions, ["read", "preview"]);
  assertValid("file-preview", await call(base + "/preview", query));
  await call(transfers, empty, 403, randomUUID());
  auth = original;
  assertValid("file-transfer", up);
  assertValid("file-stat", stat);
  assertValid("tasks-response", await call("/tasks"));
  for (const a of (await call("/audit")).audit) assertValid("audit", a);
  console.log("scoped tokens and file contracts passed");
} finally {
  await browser?.close();
  if (started) docker("rm", "-f", name);
  await server?.app.close();
  rmSync(root, { recursive: true, force: true });
}
