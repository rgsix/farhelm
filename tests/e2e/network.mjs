// Isolated Linux container, temporary TLS/state, loopback fixtures only.
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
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

const root = mkdtempSync(join(tmpdir(), "farhelm-net-test-")),
  tls = join(root, "tls");
const binary = resolve(
  process.env.FLEET_TEST_AGENT_BINARY ||
    ".dev/linux-target/debug/farhelm-agent",
);
const name = "farhelm-net-" + randomUUID();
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
  if (process.env.FLEET_TEST_NETWORK_NGINX === "1")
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
        "FLEET_DEVICE_NAME=network-test",
        "-e",
        "FLEET_ENROLLMENT_TOKEN",
        "--entrypoint",
        "/bin/sh",
        process.env.FLEET_TEST_NETWORK_IMAGE || "farhelm-agent-dev:local",
        "-c",
        `
 set -e
 python3 - <<'FIXTURE' &
import os,socket,http.server
class Handler(http.server.BaseHTTPRequestHandler):
 def do_GET(self):
  self.send_response(500)
  self.end_headers()
  self.wfile.write(b'private-response')
 def log_message(self,*args):pass
udp=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
udp.bind(('127.0.0.1',19091))
if socket.has_ipv6:
 try:
  ipv6=socket.socket(socket.AF_INET6)
  ipv6.bind(('::1',19092))
  ipv6.listen()
  open('/tmp/ipv6','w').close()
 except OSError:pass
server=http.server.ThreadingHTTPServer(('127.0.0.1',19090),Handler)
if os.fork()==0:server.serve_forever()
client=socket.create_connection(('127.0.0.1',19090))
os.wait()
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
  const path = "/devices/" + device.id,
    base = path + "/network";
  const overview = await waitFor(async () => {
    const page = assertValid(
      "network-overview",
      await call(base + "/overview"),
    );
    return page.status === "current" && page;
  });
  assert.ok(overview.details.links.length);
  assert.ok(overview.details.routes.some((r) => r.family === 4));
  assert.ok(overview.details.source);
  const list = assertValid("network-sockets", await call(base + "/listeners"));
  const row = list.items.find((r) => r.port === 19090);
  assert.ok(row && row.owners.length >= 2, "shared descriptor");
  assert.equal(row.scope, "loopback");
  assert.ok(list.items.some((r) => r.port === 19091 && r.protocol === "udp"));
  if (
    docker(
      "exec",
      name,
      "sh",
      "-c",
      "test -f /tmp/ipv6 && echo yes || echo no",
    ) === "yes"
  )
    assert.ok(list.items.some((r) => r.port === 19092 && r.family === 6));
  assert.deepEqual(
    (await call(base + "/listeners/" + row.ref + "?snapshot=" + list.snapshot))
      .items,
    [row],
  );
  assert.ok(
    (await call(base + "/connections/summary?port=19090")).counts.ESTABLISHED,
  );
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
          interval_secs: 60,
          timeout_ms: 3000,
          failure_threshold: 1,
          probe: { kind: "http", url, expected_status: 200, body_contains: "" },
        },
      ],
    },
    200,
    "PUT",
  );
  await call(
    path + "/network-probes",
    {
      v: 1,
      config: {
        revision: 0,
        enabled: true,
        interval_secs: 60,
        timeout_ms: 3000,
        failure_threshold: 1,
        targets: [
          url,
          "https://127.0.0.1:19090/",
          "https://host.docker.internal:" + port + "/",
        ],
      },
    },
    200,
    "PUT",
  );
  await waitFor(
    async () => (await call(path + "/network-probes")).applied_revision === 1,
  );
  const diag = async (kind, target) =>
    assertValid(
      "network-diagnostics",
      await call(base + "/diagnostics", { v: 1, kind, target, revision: 1 }),
    ).items[0];
  const health = await diag("health", check);
  assert.equal(health.stages.find((r) => r.stage === "http")?.status, 500);
  assert.equal(health.stages.at(-1).reason, "HTTP_STATUS_MISMATCH");
  assert.ok(!JSON.stringify(health).includes("private-response"));
  assert.equal((await diag("probe", "0")).stages.at(-1).ok, true);
  assert.equal((await diag("probe", "1")).stages.at(-1).reason, "TLS_FAILED");
  await call(
    base + "/diagnostics",
    { v: 1, kind: "health", target: check, revision: 2 },
    409,
  );
  await call(
    base + "/diagnostics",
    { v: 1, kind: "probe", target: "0", revision: 1, url },
    400,
  );
  const secure = await diag("probe", "2");
  assert.equal(secure.stages.find((s) => s.stage === "dns")?.ok, true);
  assert.ok(
    secure.stages.find((s) => s.stage === "tls")?.expires_at > Date.now(),
  );
  const events = assertValid(
    "network-timeline",
    await call(base + "/timeline"),
  );
  assert.ok(events.items.some((e) => e.source === "health"));
  await sleep(1700);
  const peers = assertValid(
    "network-sockets",
    await call(base + "/connections/peers"),
  );
  assert.ok(
    peers.ranked.some((r) => r.label === "127.0.0.1" && r.port === 19090),
  );
  const viewer = await call("/api-tokens", {
    v: 1,
    name: "network-inspection",
    permissions: ["devices.read", "network.inspect"],
    device_scope: [device.id],
    expires_at: Date.now() + 3600000,
  });
  for (const [cmd, contract, ...options] of [
    ["network", "network-overview"],
    ["listeners", "network-sockets", "--port", "19090"],
    ["connections", "network-sockets", "--summary"],
    ["network-history", "metric-history", "--range", "24h"],
  ]) {
    const { stdout } = await promisify(execFile)(
      "python3",
      ["skills/farhelm-api/scripts/farhelm.py", cmd, device.id, ...options],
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
    if (cmd === "listeners") {
      assert.equal(result.total, 1);
      assert.equal(result.items[0].ownership, "hidden");
      assert.deepEqual(result.items[0].owners, []);
    }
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
  await ui.goto(
    "https://127.0.0.1:" + port + "/#/devices/" + device.id + "/network",
  );
  await ui.getByLabel("账号", { exact: true }).fill("admin");
  await ui.getByLabel("密码", { exact: true }).fill(password);
  const button = (name) => ui.getByRole("button", { name, exact: true });
  await button("登录 →").click();
  const nav = ui.getByRole("navigation", { name: "网络页面" });
  const go = async (name) =>
    nav.getByRole("button", { name, exact: true }).click();
  const shot = async (tag) => {
    await ui.waitForTimeout(500);
    const overflow = await ui.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(overflow <= 1, tag + " overflow " + overflow);
    if (process.env.FLEET_NETWORK_SCREENSHOTS) {
      mkdirSync(".test-output", { recursive: true });
      await ui.screenshot({
        path: ".test-output/v036-" + tag + ".png",
        fullPage: true,
      });
    }
  };
  await expect(ui.getByText("本地端口排行")).toBeVisible();
  await shot("1440");
  await go("监听端口");
  const listener = ui
    .locator("button.net-line")
    .filter({ hasText: "127.0.0.1:19090" });
  await listener.click();
  await shot("listeners");
  await ui
    .locator(".net-inset button")
    .filter({ hasText: "PID" })
    .first()
    .click();
  await expect(ui.locator(".inspector")).toContainText("复制 PID");
  await ui.goBack();
  await listener.click();
  await ui.getByText("查看本地端口 19090 连接").click();
  await expect(ui.getByLabel("本地端口", { exact: true })).toHaveValue("19090");
  await expect(
    ui.locator(".net-chip").filter({ hasText: "ESTABLISHED" }),
  ).toBeVisible();
  await go("网络诊断");
  await button("运行诊断").click();
  await expect(
    ui.locator(".net-inset").filter({ hasText: "已收到 HTTP 响应" }).first(),
  ).toBeVisible();
  await expect(
    ui.getByText("HTTP 响应 · 已收到", { exact: true }).first(),
  ).toBeVisible();
  await shot("diagnostics");
  const [download] = await Promise.all([
    ui.waitForEvent("download"),
    button("导出摘要").click(),
  ]);
  const summary = readFileSync(await download.path(), "utf8");
  assert.match(summary, /HTTP_RESPONSE 500/);
  assert.doesNotMatch(
    summary,
    /127\.0\.0\.1|19090|private-response|host\.docker\.internal/,
  );
  assert.ok(!summary.includes(check));
  await download.delete();
  await ui.setViewportSize({ width: 390, height: 844 });
  for (const [title, selector, tag] of [
    ["网络概览", ".net-cards", "390"],
    ["网卡", ".inventory-grid", "links390"],
    ["监听端口", "button.net-line", "listen390"],
    ["连接统计", ".net-chip", "connections390"],
    ["网络诊断", ".net-inset", "diagnostics390"],
    ["探测配置", ".probe-section", "probes390"],
    ["事件记录", ".network-inline", "records390"],
  ]) {
    await go(title);
    await expect(ui.locator(selector).first()).toBeVisible();
    await shot(tag);
  }
  await go("网卡");
  await expect(ui).toHaveURL(/interfaces$/);
  await ui.reload();
  await expect(ui.locator(".inventory-grid")).toBeVisible();
  await waitFor(
    async () =>
      assertValid(
        "metric-history",
        await call(base + "/history?range=15m"),
      ).series.some((s) => s.metric === "active_opens" && s.delta >= 0),
    25000,
  );
  assert.deepEqual(problems, []);
  const log = await call("/audit");
  for (const a of log.audit.filter((a) =>
    ["device.network_requested", "network.diagnostic"].includes(a.action),
  ))
    assertValid("audit", a);
  console.log(
    "PASS",
    build.version,
    build.arch,
    "non-root network snapshots, diagnostics, history, browser and audit",
  );
} finally {
  await browser?.close();
  if (started) docker("rm", "-f", name);
  await frontend?.close();
  await server?.app.close();
  rmSync(root, { recursive: true, force: true });
}
