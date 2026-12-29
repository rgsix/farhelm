// Isolated Linux container, temporary TLS/state, synthetic processes only.
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildServer } from "../../apps/server/dist/server.js";
import { assertValid } from "../contracts/validate.mjs";

const root = mkdtempSync(join(tmpdir(), "farhelm-process-test-")),
  tls = join(root, "tls");
const binary = resolve(
  process.env.FLEET_TEST_AGENT_BINARY ||
    ".dev/linux-target/debug/farhelm-agent",
);
const name = "farhelm-process-" + randomUUID();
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
async function call(path, payload, status = 200, key) {
  const response = await server.app.inject({
    method: payload ? "POST" : "GET",
    url: "/api/v1" + path,
    payload,
    headers: {
      ...(auth ? { authorization: "Bearer " + auth } : {}),
      ...(key ? { "idempotency-key": key } : {}),
    },
  });
  const data = response.json();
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
        "FLEET_DEVICE_NAME=process-test",
        "-e",
        "FLEET_ENROLLMENT_TOKEN",
        "--entrypoint",
        "/bin/sh",
        "farhelm-agent-dev:local",
        "-c",
        `
 set -e
 /bin/sleep 180 & echo $! >/tmp/normal
 (trap '' TERM; exec /bin/sleep 180) & echo $! >/tmp/stubborn
 /bin/sleep 180 & echo $! >/tmp/sibling
 (trap '' TERM; exec /bin/sleep 180) & echo $! >/tmp/web
 /usr/local/bin/farhelm-agent &
 wait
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
  const base = "/devices/" + device.id + "/processes";
  const page = await call(base);
  assertValid("device-processes", page);
  const summary = assertValid(
    "device-processes",
    await call(base + "/summary?snapshot=" + page.snapshot),
  );
  assert.equal(summary.visible, page.visible);
  assert.deepEqual(summary.counts, page.counts);
  assert.deepEqual(summary.items, []);
  assert.ok(page.items.some((p) => p.blocked === "agent"));
  assert.ok(!JSON.stringify(page).includes(grant.enrollment_token));
  const pick = (kind) => {
    const pid = +docker("exec", name, "cat", "/tmp/" + kind);
    const row = page.items.find((r) => r.pid === pid);
    assert.ok(row, kind);
    assert.equal(row.blocked, null, "fixture target unavailable");
    return row;
  };
  const normal = pick("normal"),
    stubborn = pick("stubborn"),
    sibling = pick("sibling");
  const detail = await call(
    base + "/" + normal.ref + "/relations?snapshot=" + page.snapshot,
  );
  assert.equal(detail.items[0].pid, normal.pid);
  assert.equal(detail.parent.pid, normal.ppid);
  assert.equal(detail.parent.blocked, "agent", "protect the launch shell");
  const viewer = await call("/api-tokens", {
    v: 1,
    name: "process-inspection",
    permissions: ["devices.read", "processes.read"],
    device_scope: [device.id],
    expires_at: Date.now() + 3600000,
  });
  const inspect = async (...args) => {
    const { stdout } = await promisify(execFile)(
      "python3",
      [
        "skills/farhelm-api/scripts/farhelm.py",
        "processes",
        device.id,
        ...args,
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
    return assertValid("device-processes", JSON.parse(stdout));
  };
  const filtered = await inspect("--q", String(normal.pid), "--limit", "20");
  assert.deepEqual(
    filtered.items.map((row) => row.ref),
    [normal.ref],
  );
  const pinned = await inspect(
    "--ref",
    normal.ref,
    "--snapshot",
    filtered.snapshot,
  );
  assert.equal(pinned.parent.pid, normal.ppid);
  assert.equal(pinned.snapshot, filtered.snapshot);
  await call(
    base + "/" + page.items.find((p) => p.blocked === "agent").ref + "/prepare",
    { v: 1, signal: "Term" },
    409,
  );
  await call(
    base + "/" + stubborn.ref + "/prepare",
    { v: 1, signal: "Kill", previous: randomUUID() },
    404,
  );
  async function submit(row, signal, previous) {
    const path = base + "/" + row.ref;
    const pin = await call(path + "/prepare", { v: 1, signal, previous });
    assert.equal(pin.row.pid, row.pid);
    const input = {
      v: 1,
      signal,
      confirmation: pin.confirmation,
      reason: "isolated test",
      ...(signal === "Kill" ? { confirm_pid: row.pid } : {}),
    };
    if (signal === "Kill")
      await call(
        path + "/terminate",
        { ...input, confirm_pid: row.pid + 1 },
        400,
        randomUUID(),
      );
    const key = randomUUID();
    const result = await call(path + "/terminate", input, 200, key);
    assert.equal(
      (await call(path + "/terminate", input, 200, key)).task_id,
      result.task_id,
    );
    await call(path + "/terminate", { ...input, reason: "conflict" }, 409, key);
    const outcome = await waitFor(
      async () => (await call(path + "/operations/" + result.task_id)).result,
    );
    const task = await call("/tasks/" + result.task_id);
    assertValid("task-response", task);
    assert.equal(task.last_seq, 3);
    assert.equal(task.action, "process.signal");
    console.log(signal, row.pid, outcome.outcome);
    return { outcome: outcome.outcome, id: result.task_id };
  }
  server.testHooks.dropNextAck("finished");
  assert.equal((await submit(normal, "Term")).outcome, "exited");
  const first = await submit(stubborn, "Term");
  assert.equal(first.outcome, "running");
  assert.equal((await submit(stubborn, "Kill", first.id)).outcome, "exited");
  assert.equal(
    docker("exec", name, "cat", "/proc/" + sibling.pid + "/comm"),
    "sleep",
  );
  await call(
    base + "/" + normal.ref + "/prepare",
    { v: 1, signal: "Term" },
    409,
  );
  const webRow = pick("web");
  browser = await chromium.launch({
    headless: true,
    ...(process.env.FLEET_CHROMIUM_BIN
      ? { executablePath: process.env.FLEET_CHROMIUM_BIN }
      : {}),
  });
  const ui = await browser.newPage({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 980 },
  });
  ui.setDefaultTimeout(10000);
  const problems = [];
  ui.on("pageerror", (e) => problems.push(e.message));
  await ui.goto(
    "https://127.0.0.1:" + port + "/#/devices/" + device.id + "/performance",
  );
  await ui.getByLabel("账号", { exact: true }).fill("admin");
  await ui.getByLabel("密码", { exact: true }).fill(password);
  const button = (name) => ui.getByRole("button", { name, exact: true });
  await button("登录 →").click();
  await button("查看当前进程 · 按内存").click();
  await expect(ui.locator(".head .rss")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await ui
    .locator(".processes .record")
    .filter({
      has: ui.locator(".pid", { hasText: new RegExp("^" + webRow.pid + "$") }),
    })
    .click();
  await expect(ui.locator(".inspector")).toContainText(
    "复制 PID " + webRow.pid,
  );
  mkdirSync(".test-output", { recursive: true });
  for (const width of [1440, 390]) {
    await ui.setViewportSize({ width, height: 940 });
    assert.ok(
      await ui
        .locator(".processes")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      "processes fit " + width,
    );
    await ui
      .locator(".processes")
      .screenshot({ path: ".test-output/processes-" + width + ".png" });
  }
  await button("请求结束").click();
  await expect(button("确认发送")).toBeDisabled();
  await ui
    .getByLabel("操作原因", { exact: true })
    .fill("isolated browser test");
  await button("确认发送").click();
  await expect(button("强制结束")).toBeVisible({ timeout: 14000 });
  await button("强制结束").click();
  await ui.getByLabel("操作原因", { exact: true }).fill("stubborn fixture");
  const confirm = ui.getByLabel("输入 PID " + webRow.pid + " 确认");
  await confirm.fill(String(webRow.pid + 1));
  await expect(button("确认强制结束")).toBeDisabled();
  await confirm.fill(String(webRow.pid));
  await button("确认强制结束").click();
  await expect(ui.locator(".processes")).toContainText("已核验原进程退出", {
    timeout: 12000,
  });
  await button("查看最新性能 ›").click();
  await expect(ui).toHaveURL(/performance$/);
  assert.deepEqual(problems, []);
  const log = await call("/audit");
  for (const a of log.audit.filter(
    (a) => a.action.startsWith("process.") || a.action.startsWith("task."),
  ))
    assertValid("audit", a);
  assert.equal(
    log.audit.filter((a) => a.action === "process.signal_requested").length,
    5,
  );
  assertValid("tasks-response", await call("/tasks"));
  console.log(
    "PASS",
    "Agent",
    build.version,
    build.arch,
    "on",
    docker("exec", name, "uname", "-m"),
    "bounded process inspection, single-target signals, retries and audit",
  );
} finally {
  await browser?.close();
  if (started) docker("rm", "-f", name);
  await server?.app.close();
  rmSync(root, { recursive: true, force: true });
}
