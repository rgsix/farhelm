// Isolated Linux container, temporary TLS/state, loopback fixtures only.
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
import { startFrontendEntry } from "./platform-entry.mjs";
import { buildServer } from "../../apps/server/dist/server.js";
import { assertValid } from "../contracts/validate.mjs";

const root = mkdtempSync(join(tmpdir(), "farhelm-alerts-test-")),
  tls = join(root, "tls");
const binary = resolve(
  process.env.FLEET_TEST_AGENT_BINARY ||
    ".dev/linux-target/debug/farhelm-agent",
);
const name = "farhelm-alerts-" + randomUUID();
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
async function call(path, payload, status = 200, method) {
  const response = await server.app.inject({
    method: method ?? (payload ? "POST" : "GET"),
    url: "/api/v1" + path,
    payload,
    headers: {
      ...(auth ? { authorization: "Bearer " + auth } : {}),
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
  const apiPort = server.app.server.address().port;
  if (process.env.FLEET_TEST_ALERTS_NGINX === "1")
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
        "FLEET_DEVICE_NAME=alerts-test",
        "-e",
        "FLEET_ENROLLMENT_TOKEN",
        "--entrypoint",
        "/bin/sh",
        process.env.FLEET_TEST_ALERTS_IMAGE || "farhelm-agent-dev:local",
        "-c",
        `
 set -e
 python3 - <<'FIXTURE' &
import os,http.server
class Check(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if os.path.isfile('/tmp/healthy') else 500)
        self.end_headers()
    def log_message(self,*args): pass
http.server.HTTPServer(("127.0.0.1",19090),Check).serve_forever()
FIXTURE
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
  const path = "/devices/" + device.id;
  const check = randomUUID(),
    url = "http://127.0.0.1:19090/";
  await call(
    path + "/health-checks",
    {
      v: 1,
      revision: 0,
      checks: [
        {
          id: check,
          name: "订单接口",
          enabled: true,
          interval_secs: 5,
          timeout_ms: 3000,
          failure_threshold: 1,
          probe: { kind: "http", url, expected_status: 200, body_contains: "" },
        },
      ],
    },
    200,
    "PUT",
  );

  const item = await waitFor(async () =>
    (await call(path + "/alerts?kind=health")).items.find(
      (i) => i.subject === check,
    ),
  );
  assert.equal(item.severity, "critical");
  assert.equal(item.label, "订单接口");
  assert.doesNotMatch(JSON.stringify(item), /127\.0\.0\.1/);
  const detail = "/alerts/" + item.id;
  assertValid("alert-inbox", await call("/notifications"));
  const original = auth;
  const viewer = await call("/api-tokens", {
    v: 1,
    name: "alert-read",
    permissions: ["devices.read", "alerts.read"],
    device_scope: [device.id],
    expires_at: Date.now() + 3600000,
  });

  auth = viewer.secret;
  await call(detail + "/acknowledge", { v: 1, revision: item.revision }, 403);
  await call("/alert-rules", undefined, 403);
  auth = original;
  for (const [cmd, contract, ...options] of [
    ["alerts", "alerts", "--device", device.id, "--severity", "critical"],
    ["alert", "alert-detail", item.id],
    ["alert-overview", "alert-overview", "--range", "7d"],
  ]) {
    const { stdout } = await promisify(execFile)(
      "python3",
      ["skills/farhelm-api/scripts/farhelm.py", cmd, ...options],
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
    const result = assertValid(contract, JSON.parse(stdout));

    if (cmd === "alerts") assert.ok(result.items.some((i) => i.id === item.id));
    if (cmd === "alert") assert.equal(result.alert.id, item.id);
    if (cmd === "alert-overview") assert.ok(result.critical >= 1);
  }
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
  await ui.goto("https://127.0.0.1:" + port + "/#/alerts");
  await ui.getByLabel("账号", { exact: true }).fill("admin");
  await ui.getByLabel("密码", { exact: true }).fill(password);
  const button = (name) => ui.getByRole("button", { name, exact: true });
  await button("登录 →").click();
  const nav = ui.getByRole("navigation", { name: "告警页面" });
  const go = async (name) =>
    nav.getByRole("button", { name, exact: true }).click();
  const shot = async (tag) => {
    await ui.waitForTimeout(500);
    const overflow = await ui.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(overflow <= 1, tag + " overflow " + overflow);
    if (process.env.FLEET_ALERT_SCREENSHOTS) {
      mkdirSync(".test-output", { recursive: true });
      await ui.screenshot({
        path: ".test-output/v037-" + tag + ".png",
        fullPage: true,
      });
    }
  };

  await expect(ui.getByText("告警趋势")).toBeVisible();
  await shot("1440");
  await button("通知中心").click();
  await ui
    .locator(".bell-item")
    .filter({ hasText: "订单接口" })
    .first()
    .click();
  await expect(ui).toHaveURL(new RegExp(item.id + "$"));
  const drawer = ui.getByRole("dialog", { name: "告警详情" });
  await expect(drawer).toContainText("订单接口");
  await expect(drawer).toContainText("未确认");
  await button("确认接手").click();
  await ui.getByPlaceholder(/记录处理进度/).fill("正在排查");
  await button("提交").click();
  await expect(drawer).toContainText("正在排查");
  await button("临时静默").click();
  await button("提交").click();
  await expect(drawer).toContainText("静默中");
  await ui.setViewportSize({ width: 390, height: 844 });
  await shot("drawer");
  await ui.goBack();
  await expect(drawer).toHaveCount(0);
  await go("当前告警");
  await expect(
    ui.locator(".ac-row").filter({ hasText: "订单接口" }),
  ).toBeVisible();
  await shot("390");
  await go("告警规则");
  await button("新建规则").click();
  const form = ui.getByRole("dialog", { name: "告警规则编辑" });
  await form.getByLabel("规则名称").fill("测试设备 CPU");
  await shot("rule");
  await button("保存规则").click();
  await expect(form).toHaveCount(0);
  await expect(ui.getByText("测试设备 CPU", { exact: true })).toBeVisible();
  await go("静默管理");
  await expect(ui.getByText(/单条告警/).first()).toBeVisible();
  await shot("silence");
  docker("exec", name, "touch", "/tmp/healthy");
  const healed = await waitFor(async () =>
    (await call("/alerts?history=1&kind=health")).items.find(
      (i) => i.id === item.id,
    ),
  );
  assert.equal(healed.status, "recovered");
  const log = assertValid("alert-detail", await call(detail));
  assert.equal(log.events[0].event, "recovered");
  assert.equal(
    (await call("/notifications")).items.filter((n) => n.alert_id === item.id)
      .length,
    1,
  );
  await go("告警历史");
  await expect(
    ui.locator(".ac-row").filter({ hasText: "订单接口" }),
  ).toContainText("已恢复");
  await ui.goto(
    "https://127.0.0.1:" + port + "/#/devices/" + device.id + "/alerts",
  );
  await go("告警历史");
  await expect(ui.getByText("订单接口", { exact: true })).toBeVisible();
  assert.deepEqual(problems, []);
  console.log(
    "PASS: Linux non-root, HTTP 500 → 200, scoped CLI, notification, acknowledgement, silence, rule, history, device, 1440/390",
  );
} finally {
  await browser?.close();
  if (started) docker("rm", "-f", name);
  await frontend?.close();
  await server?.app.close();
  rmSync(root, { recursive: true, force: true });
}
