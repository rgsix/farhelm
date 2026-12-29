// Isolated Linux container, temporary TLS/state, synthetic processes only.
import assert from "node:assert/strict";
import { verifyFileUI } from "./file-changes-ui.mjs";
import { verifyChanges } from "./file-changes.mjs";
import { chromium, expect } from "@playwright/test";

import { randomUUID, createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildServer } from "../../apps/server/dist/server.js";
import { assertValid } from "../contracts/validate.mjs";
import { startFrontendEntry } from "./platform-entry.mjs";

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
  frontend,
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
  const apiPort = server.app.server.address().port;
  if (process.env.FLEET_FILE_TEST_NGINX === "1")
    frontend = await startFrontendEntry({
      mode: "nginx",
      root: resolve("."),
      temp: root,
      tls,
      apiPort,
    });
  const port = frontend ? Number(new URL(frontend.origin).port) : apiPort;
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
        process.env.FLEET_FILE_TEST_IMAGE || "farhelm-agent-dev:local",
        "-c",
        `
 set -e
 mkdir /tmp/files /tmp/files/archive
 echo hello >'/tmp/files/中文 配置.yaml'
 echo hidden >/tmp/files/.env
 ln -s /tmp/agent-state /tmp/files/linked
 truncate -s $((3 * 1024 * 1024 * 1024 - 131072)) /tmp/files/large.log
 head -c 131069 /dev/zero | tr '\\000' X >>/tmp/files/large.log
 printf end >>/tmp/files/large.log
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
  const actions = [
    "read",
    "preview",
    "download",
    "upload",
    "write",
    "delete",
    "backup",
    "restore",
    "purge",
    "permissions",
  ];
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
  const log = {
    ...obj,
    path: "large.log",
    mode: "tail",
    version: find("large.log").version,
  };
  const tail = await call(base + "/preview", log);
  assert.ok(tail.text.endsWith("end"));
  assert.equal(tail.text.length, 131072);
  await call(base + "/preview", { ...log, mode: "full" }, 409);
  const file = find("中文 配置.yaml");
  const identity = docker("exec", name, "id");
  assert.equal(file.uid, Number(docker("exec", name, "id", "-u")));
  assert.equal(file.gid, Number(docker("exec", name, "id", "-g")));
  const localUser = identity.match(/uid=\d+\(([^)]+)\)/)?.[1];
  const localGroup = identity.match(/gid=\d+\(([^)]+)\)/)?.[1];
  if (localUser) assert.equal(file.user_name, localUser);
  if (localGroup) assert.equal(file.group_name, localGroup);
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
  const taskCount = () =>
    db.prepare("SELECT COUNT(*) n FROM tasks WHERE device_id=?").get(device.id)
      .n;
  const before = taskCount();
  db.exec(
    "CREATE TEMP TRIGGER fail_file_audit BEFORE INSERT ON audit WHEN NEW.action='file.transfer' BEGIN SELECT RAISE(ABORT,'test audit unavailable'); END",
  );
  try {
    await call(transfers, { ...empty, path: "unlogged" }, 500, randomUUID());
    assert.equal(taskCount(), before);
    assert.equal(
      db
        .prepare(
          "SELECT COUNT(*) n FROM file_transfers WHERE status='preparing'",
        )
        .get().n,
      0,
    );
  } finally {
    db.exec("DROP TRIGGER fail_file_audit");
  }
  const zero = await call(
    transfers,
    { ...empty, path: "zero.txt" },
    200,
    randomUUID(),
  );
  await call(transfers + "/" + zero.id + "/commit", {
    v: 1,
    sha256: empty.sha256,
  });
  await waitFor(
    async () => (await call(transfers + "/" + zero.id)).status === "done",
  );
  assert.equal(
    docker("exec", name, "stat", "-c", "%s", "/tmp/files/zero.txt"),
    "0",
  );
  const changing = await call(transfers, {
    ...obj,
    direction: "download",
    path: "check.txt",
    version: stat.entry.version,
    size: buf.length,
  });
  const downloadUrl = transfers + "/" + changing.id;
  await call(downloadUrl + "/chunks/0");
  docker("exec", name, "sh", "-ec", "echo changed >>/tmp/files/check.txt");
  const denied = await call(downloadUrl + "/chunks/1", undefined, 409);
  assert.equal(denied.error, "FILE_CHANGED");
  assert.equal((await call(downloadUrl)).status, "failed");
  console.log(
    "3 GiB log tail, audit rollback, zero-byte upload and source change passed",
  );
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
  await call(transfers, { ...request, revision: 1 }, 409, randomUUID());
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
  const { stdout } = await promisify(execFile)(
    "python3",
    [
      "skills/farhelm-api/scripts/farhelm.py",
      "files",
      device.id,
      "--root",
      root_id,
      "--path",
      file.name,
      "--preview",
      "full",
    ],
    {
      env: {
        ...process.env,
        FARHELM_URL: "https://127.0.0.1:" + port,
        FARHELM_API_TOKEN_FILE: "",
        FARHELM_API_TOKEN: viewer.secret,
        FARHELM_CA_FILE: join(tls, "ca.crt"),
      },
      timeout: 15000,
    },
  );
  assert.equal(assertValid("file-preview", JSON.parse(stdout)).text, "hello\n");
  await call(
    base + "/operations/prepare",
    { v: 1, root_id, revision: 3, plan: { op: "create", path: "denied" } },
    403,
  );
  auth = original;
  await verifyChanges({
    base,
    call,
    put,
    root_id,
    waitFor,
    docker,
    name,
    db,
    server,
  });
  assertValid("file-transfer", up);
  assertValid("file-stat", stat);
  assertValid("tasks-response", await call("/tasks"));
  for (const a of (await call("/audit")).audit) assertValid("audit", a);
  console.log("scoped tokens and file contracts passed");
  browser = await chromium.launch();
  const ui = await browser.newPage({
    ignoreHTTPSErrors: true,
    acceptDownloads: true,
    viewport: { width: 1440, height: 960 },
  });
  const errors = [];
  ui.on("pageerror", (e) => errors.push(e.message));
  ui.setDefaultTimeout(9000);
  await ui.goto(
    "https://127.0.0.1:" + port + "/#/devices/" + device.id + "/files",
  );
  await ui.getByLabel("账号", { exact: true }).fill("admin");
  await ui.getByLabel("密码", { exact: true }).fill(password);
  const button = (name) => ui.getByRole("button", { name, exact: true });
  await button("登录 →").click();
  const panel = ui.locator(".explorer");
  const shot = async (suffix) => {
    if (process.env.FLEET_FILE_TEST_SHOTS)
      await ui.screenshot({
        path: process.env.FLEET_FILE_TEST_SHOTS + "-" + suffix + ".png",
        fullPage: true,
      });
  };
  try {
    await expect(panel.locator("tbody")).toContainText("中文 配置.yaml");
    await expect(panel.locator('input[type="file"]')).toBeHidden();
    await shot("1440");
    await panel
      .locator("button.entry")
      .filter({ hasText: "中文 配置.yaml" })
      .click();
    await expect(ui.locator(".cm-content")).toContainText("hello");
    await button("搜索内容").click();
    await expect(ui.locator(".cm-search")).toBeVisible();
    await button("关闭文件详情").click();
    await panel.locator("button.entry").filter({ hasText: "archive" }).click();
    await expect(panel).toContainText("此目录没有可见项目");
    await panel.getByRole("button", { name: "上一级" }).click();
    await panel.getByLabel("搜索当前目录").fill("yaml");
    await panel.getByLabel("搜索当前目录").press("Enter");
    await expect(panel.locator("tbody tr")).toHaveCount(1);
    await panel.getByLabel("搜索当前目录").fill("");
    await panel.getByLabel("搜索当前目录").press("Enter");
    await expect(panel.locator("tbody")).toContainText("large.log");
    await ui.setViewportSize({ width: 390, height: 844 });
    await expect(panel.getByLabel("排序依据")).toBeVisible();
    await shot("390");
    assert.equal(
      await ui.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    await panel
      .locator("button.entry")
      .filter({ hasText: "中文 配置.yaml" })
      .click();
    await expect(ui.locator(".cm-content")).toContainText("hello");
    await button("关闭文件详情").click();
    await ui.setViewportSize({ width: 1440, height: 960 });
    await button("目录授权").click();
    await button("调整授权").click();
    await expect(ui.getByLabel("主机绝对路径")).toHaveValue("/tmp/files");
    await button("检查并保存").click();
    await expect(panel.locator("tbody")).toContainText("large.log");
    console.log(
      "desktop, mobile, editor preview, navigation and directory grants passed",
    );
    const picker = panel.locator('input[type="file"]');
    const pixel = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    await picker.setInputFiles([
      {
        name: "check.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("new data"),
      },
      { name: "sample.png", mimeType: "image/png", buffer: pixel },
    ]);
    await button("自动改名").click();
    await button("开始上传").click();
    await expect(panel.locator("tbody")).toContainText("check (1).txt");
    await expect(panel.locator("tbody")).toContainText("sample.png");
    await panel
      .locator("button.entry")
      .filter({ hasText: "sample.png" })
      .click();
    await expect(ui.locator(".picture img")).toBeVisible();
    await expect
      .poll(() => ui.locator(".picture img").evaluate((e) => e.naturalWidth))
      .toBe(1);
    await button("关闭文件详情").click();
    const saved = ui.waitForEvent("download");
    await button("下载 check (1).txt").click();
    const download = await saved;
    assert.equal(readFileSync(await download.path(), "utf8"), "new data");
    await expect(panel.locator(".queue")).toContainText("队列已结束");
    await shot("queue");
    await verifyFileUI({ ui, panel, button, shot, docker, name, picker });
    console.log(
      "browser multi-file upload, safe rename, image and verified download passed",
    );
    assert.deepEqual(errors, []);
  } catch (e) {
    await shot("failed");
    console.error(errors);
    throw e;
  }
  await browser.close();
  browser = undefined;
  const inFlight = await call(
    transfers,
    { ...request, path: "disconnect.txt" },
    200,
    randomUUID(),
  );
  await put(
    "/transfers/" + inFlight.id + "/chunks/0",
    buf.subarray(0, 1048576),
  );
  docker("rm", "-f", name);
  started = false;
  await waitFor(
    async () => !(await call("/devices/" + device.id)).control_online,
  );
  await waitFor(
    () =>
      db
        .prepare("SELECT status FROM file_transfers WHERE id=?")
        .get(inFlight.id)?.status === "failed",
  );
  const savedRoot = (await call(base + "/settings")).roots[0];
  await put("/settings", {
    v: 1,
    id: savedRoot.id,
    revision: savedRoot.revision,
    remove: true,
  });
  assert.deepEqual((await call(base + "/settings")).roots, []);
  console.log("in-flight disconnect and offline grant removal passed");
} finally {
  await browser?.close();
  if (started) docker("rm", "-f", name);
  await frontend?.close();
  await server?.app.close();
  rmSync(root, { recursive: true, force: true });
}
