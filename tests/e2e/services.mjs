// Requires a disposable, isolated systemd VM with a deliberate test marker. Never runs on the host.
import { checkFileLimits, editServiceFile } from "./service-files.mjs";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { spawn, execFile, execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildServer } from "../../apps/server/dist/server.js";
import { assertValid } from "../contracts/validate.mjs";
const machine = process.env.FLEET_TEST_SYSTEMD_MACHINE;
assert.match(machine ?? "", /^fh-v033-verify-[a-z0-9-]+$/);
const args = (admin = false) => [
  "run",
  "-m",
  machine,
  "-w",
  "/tmp",
  ...(admin ? ["-u", "root"] : []),
  "--",
];
function vm(command, input, admin = false) {
  return execFileSync("orb", [...args(admin), "sh", "-ec", command], {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}
assert.equal(vm("cat /tmp/.fh-v033-disposable"), "farhelm-test-v033");
assert.equal(vm("id -un"), "fleet");
assert.equal(vm("cat /proc/1/comm"), "systemd");
const prefix = "fh33-" + randomUUID().slice(0, 8),
  unit = prefix + ".service",
  guarded = prefix + "-denied.service",
  failed = prefix + "-failed.service",
  once = prefix + "-once.service";
const dir = "/tmp/" + prefix,
  root = mkdtempSync(join(tmpdir(), "farhelm-systemd-")),
  tls = join(root, "tls");
const password = randomUUID();
const testFiles = process.env.FLEET_TEST_SERVICE_FILES === "1";
let auth,
  server,
  agent,
  browser,
  mounted = false;
async function call(path, payload, status = 200, key, method) {
  const response = await server.app.inject({
    method: method ?? (payload ? "POST" : "GET"),
    url: "/api/v1" + path,
    payload,
    headers: {
      ...(auth ? { authorization: "Bearer " + auth } : {}),
      ...(key ? { "idempotency-key": key } : {}),
    },
  });
  const data = response.json();
  assert.equal(
    response.statusCode,
    status,
    path + " " + (data.error ?? "") + " HTTP " + response.statusCode,
  );
  return data;
}
const put = (path, body, status = 200) =>
  call(path, { v: 1, ...body }, status, undefined, "PUT");
async function waitFor(fn, ms = 18000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const item = await fn();
    if (item) return item;
    await sleep(250);
  }
  throw Error("observation timed out");
}
try {
  vm("mkdir -m700 " + dir);
  const admin = (command, input) => vm(command, input, true);
  const write = (name, body) => admin("cat >/etc/systemd/system/" + name, body);
  admin(
    "mkdir -m755 /run/" +
      prefix +
      " && printf healthy > /run/" +
      prefix +
      "/index.html",
  );
  write(
    unit,
    `[Unit]
Description=Orders test
[Service]
Type=simple
User=nobody
ExecStartPre=/usr/bin/seq 1 126
ExecStartPre=/usr/bin/echo password=demo-value
ExecStartPre=/usr/bin/echo orders-ready
ExecStart=/usr/bin/python3 -m http.server 38991 --bind 127.0.0.1 --directory /run/${prefix}
ExecReload=/usr/bin/echo reloaded-orders
`,
  );
  write(guarded, "[Service]\nUser=nobody\nExecStart=/bin/sleep 120\n");
  write(failed, "[Service]\nUser=nobody\nExecStart=/bin/false\n");
  write(
    once,
    "[Service]\nType=oneshot\nUser=nobody\nRemainAfterExit=yes\nExecStart=/bin/true\n",
  );
  admin(
    "cat >/etc/polkit-1/rules.d/49-" + prefix + ".rules",
    `polkit.addRule(function(action,subject){
 if(subject.user=="fleet" && action.id=="org.freedesktop.systemd1.manage-units" && action.lookup("unit")=="${unit}" &&
 ["start","stop","restart","try-restart","reload"].indexOf(action.lookup("verb"))>=0)return polkit.Result.YES;
});`,
  );
  admin(
    "systemctl daemon-reload;systemctl start " +
      once +
      " " +
      failed +
      " || true",
  );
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
  vm(
    "cat >" + dir + "/agent;chmod 700 " + dir + "/agent",
    readFileSync(
      resolve(
        process.env.FLEET_TEST_AGENT_BINARY ||
          ".dev/linux-target/debug/farhelm-agent",
      ),
    ),
  );
  vm("cat >" + dir + "/ca.crt", readFileSync(join(tls, "ca.crt")));
  if (testFiles) {
    vm("mkdir " + dir + "/limits");
    admin(
      "mount -t tmpfs -o size=40M,nr_inodes=128,uid=$(id -u fleet),mode=0700 tmpfs " +
        dir +
        "/limits",
    );
    mounted = true;
  }
  const launch = `cd ${dir}; ${testFiles ? "export FLEET_FILE_VAULT=" + dir + "/limits/vault;" : ""}  read -r FLEET_ENROLLMENT_TOKEN; export FLEET_ENROLLMENT_TOKEN FLEET_SERVER_URL=https://host.docker.internal:${port} FLEET_CA_CERT=${dir}/ca.crt FLEET_STATE_DIR=${dir}/state FLEET_DEVICE_NAME=service-test; echo $$ >pid; exec ./agent`;
  agent = spawn("orb", [...args(), "sh", "-ec", launch], {
    stdio: ["pipe", "ignore", "pipe"],
  });
  agent.stdin.end(grant.enrollment_token + "\n");
  agent.stderr.resume();
  const device = await waitFor(async () =>
    (await call("/devices")).devices.find((d) => d.control_online),
  );
  const db = server.store.db;
  const base = "/devices/" + device.id,
    path = base + "/services",
    url = path + "/" + unit;
  const configFile = testFiles
    ? await checkFileLimits({ vm, admin, dir, base, unit, call, put, waitFor })
    : undefined;
  const list = assertValid(
    "device-services",
    await call(path + "?q=" + prefix),
  );
  assert.equal(list.total, 4);
  assert.equal(list.items[0].unit, failed);
  assert.equal(list.items.find((i) => i.unit === once).state, "exited");
  assert.equal(
    (await call(path + "?q=" + prefix + "&snapshot=" + list.snapshot)).snapshot,
    list.snapshot,
  );
  await put(url + "/favorite", { favorite: true });
  assert.equal((await call(path + "?favorite=true")).items[0].unit, unit);
  assert.deepEqual((await call(path + "/" + once)).actions, []);
  assert.equal(
    (await call(path + "/systemd-journald.service")).blocked,
    "protected",
  );
  const before = assertValid("service-detail", await call(url));
  assert.deepEqual(before.actions, []);
  await call(url + "/logs", undefined, 403);
  const grants = [
    {
      kind: "role",
      id: "admin",
      actions: ["logs", "start", "restart", "stop", "reload"],
    },
  ];
  const grantPath = url + "/authorizations";
  await put(grantPath, { revision: 0, grants });
  await put(path + "/" + guarded + "/authorizations", { revision: 0, grants });
  const initial = await call(url);
  assert.deepEqual(
    initial.actions,
    ["start"],
    "inactive unit: " + initial.blocked,
  );
  const prepare = async (operation, u = url) =>
    call(u + "/prepare", {
      v: 1,
      operation,
      revision: (await call(u)).revision,
    });
  const body = (p) => ({
    v: 1,
    operation: p.operation,
    confirmation: p.confirmation,
    reason: "check orders",
    ...(p.operation === "stop" ? { confirm_unit: unit } : {}),
  });
  const stale = await prepare("start");
  await put(grantPath, { revision: 1, grants: [] });
  await call(url + "/control", body(stale), 403, randomUUID());
  await put(grantPath, { revision: 2, grants });
  await call(url + "/control", body(stale), 409, randomUUID());
  console.log(
    "service inventory, protected units, exact grants and revocation passed",
  );
  const checkId = randomUUID(),
    httpId = randomUUID(),
    stateId = randomUUID();
  const http = {
    id: httpId,
    name: "Orders HTTP",
    enabled: true,
    interval_secs: 60,
    timeout_ms: 2000,
    failure_threshold: 3,
    probe: {
      kind: "http",
      url: "http://127.0.0.1:38991/",
      expected_status: 200,
      body_contains: "healthy",
    },
  };
  const state = {
    ...http,
    id: stateId,
    name: "Orders unit",
    probe: { kind: "systemd", unit },
  };
  const config = await put(base + "/health-checks", {
    revision: 0,
    checks: [
      {
        id: checkId,
        name: "Orders TCP",
        enabled: true,
        interval_secs: 60,
        timeout_ms: 1500,
        failure_threshold: 3,
        probe: { kind: "tcp", host: "127.0.0.1", port: 38991 },
      },
      http,
      state,
    ],
  });
  await put(url + "/bindings", {
    revision: 0,
    health_revision: config.revision,
    ids: [checkId, httpId, stateId],
  });
  async function control(operation, u = url) {
    const pin = await prepare(operation, u),
      key = randomUUID();
    if (operation === "stop")
      await call(
        u + "/control",
        { ...body(pin), confirm_unit: "x.service" },
        400,
        key,
      );
    const action = await call(u + "/control", body(pin), 200, key);
    assert.equal(
      (await call(u + "/control", body(pin), 200, key)).task_id,
      action.task_id,
    );
    await call(u + "/control", { ...body(pin), reason: "changed" }, 409, key);
    const final = await waitFor(async () => {
      const r = await call(u + "/verifications/" + action.task_id);
      return (
        r.result &&
        !["waiting", "checking"].includes(r.verification.status) &&
        r
      );
    }, 39000);
    assertValid("task-response", await call("/tasks/" + action.task_id));
    assertValid("service-outcome", final.result);
    console.log(
      operation,
      final.result.service_result,
      final.result.active,
      final.verification.status,
      final.verification.reason,
    );
    return final;
  }
  const denied = await control("start", path + "/" + guarded);
  assert.equal(denied.result.service_result, "failed");
  const start = await control("start");
  assert.equal(start.result.service_result, "done");
  assert.equal(start.verification.status, "passed");
  const firstRun = start.verification.attempts[0].results;
  assert.deepEqual(
    firstRun.map((r) => r.kind),
    ["tcp", "http", "systemd"],
  );
  assert.ok(firstRun.every((r) => r.healthy === true));
  const journal = assertValid("service-logs", await call(url + "/logs"));
  assert.equal(journal.entries.length, 100);
  assert.ok(journal.previous);
  const older = assertValid(
    "service-logs",
    await call(url + "/logs?cursor=" + journal.previous),
  );
  assert.ok(older.entries.some((e) => e.text === "1"));
  const all = [...older.entries, ...journal.entries];
  assert.equal(new Set(all.map((e) => e.id)).size, all.length);
  // Exclude the startup burst mid-second. Closing the journal pipe at this
  // boundary must not turn a complete page into SERVICE_LOG_UNAVAILABLE.
  const from = journal.entries[0].at + 1;
  const to = Date.now();
  assert.ok(from < to);
  const expected = journal.entries.filter((e) => e.at >= from && e.at <= to);
  for (let i = 0; i < 3; i++) {
    const page = await call(
      url + "/logs?range=custom&from=" + from + "&to=" + to,
    );
    assert.deepEqual(page.entries, expected);
    assert.equal(page.more, false);
  }
  assertValid("service-logs", await call(url + "/logs?range=boot&priority=4"));
  const instance = assertValid(
    "service-logs",
    await call(url + "/logs?range=instance"),
  );
  assert.ok(journal.entries.some((e) => e.text === "orders-ready"));
  assert.ok(!JSON.stringify(journal).includes("demo-value"));
  assert.ok(journal.entries.some((e) => e.text === "[redacted]"));
  assert.equal(
    (await call(url + "/logs?cursor=" + journal.next)).entries.length,
    0,
  );
  await call(
    path + "/" + guarded + "/logs?cursor=" + journal.next,
    undefined,
    409,
  );
  const reload = await control("reload");
  assert.equal(reload.verification.status, "passed");
  const newer = await call(url + "/logs?cursor=" + journal.next);
  assert.ok(newer.entries.some((e) => e.text === "reloaded-orders"));
  const restart = await control("restart");
  assert.equal(restart.result.verified, true);
  await call(url + "/logs?cursor=" + instance.next, undefined, 409);
  const opList = await call(path + "?operable=true");
  assert.ok(opList.items.some((r) => r.unit === unit));
  assert.equal(restart.verification.status, "passed");
  assert.ok(
    (await call(url + "/processes")).items.every((p) => p.service === unit),
  );
  console.log(
    "verified journal masking, follow cursor and fresh health checks",
  );
  const identity = join(root, "client");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", identity]);
  admin(
    "umask 022;cat >/run/" + prefix + ".pub",
    readFileSync(identity + ".pub"),
  );
  const host = vm("hostname -I").split(" ")[0],
    sshPort = 38993;
  // Ubuntu can socket-activate sshd. A fresh VM may have no runtime directory
  // when this isolated listener starts before the distribution's service.
  admin("test -d /run/sshd || install -d -m 0755 /run/sshd");
  admin(
    "/usr/sbin/sshd -f /dev/null -p " +
      sshPort +
      " -o UsePAM=yes -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o AllowUsers=fleet -o HostKey=/etc/ssh/ssh_host_ed25519_key -o PidFile=/run/" +
      prefix +
      ".pid -o AuthorizedKeysFile=/run/" +
      prefix +
      ".pub",
  );
  const { fingerprint } = await call("/ssh/host-key", {
    v: 1,
    host,
    port: sshPort,
  });
  assert.equal(
    fingerprint,
    vm("ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub").split(" ")[1],
  );
  const remote = await call("/ssh-devices", {
    v: 1,
    name: "SSH service test",
    ssh: { host, port: sshPort, username: "fleet", fingerprint },
    private_key: readFileSync(identity, "utf8"),
  });
  const remotePath = "/devices/" + remote.device_id + "/services",
    remoteUrl = remotePath + "/" + unit;
  await call(remotePath, undefined, 409);
  const sample = assertValid(
    "service-collected",
    await call(remotePath + "/collect", { v: 1 }),
  );
  const sshList = assertValid(
    "device-services",
    await call(remotePath + "?snapshot=" + sample.snapshot + "&q=" + prefix),
  );
  assert.equal(sshList.source, "ssh");
  assert.equal(sshList.total, 4);
  await put(remoteUrl + "/authorizations", { revision: 0, grants });
  const sshDetail = assertValid("service-detail", await call(remoteUrl));
  assert.equal(sshDetail.blocked, "ssh");
  assert.equal(sshDetail.active, "active");
  assert.deepEqual(sshDetail.actions, []);
  const sshPage = assertValid("service-logs", await call(remoteUrl + "/logs"));
  assert.ok(sshPage.entries.some((r) => r.text === "orders-ready"));
  assert.ok(!JSON.stringify(sshPage).includes("demo-value"));
  assert.equal(sshPage.next, null);
  await call(
    remoteUrl + "/prepare",
    { v: 1, operation: "restart", revision: "a".repeat(64) },
    403,
  );
  console.log("pinned SSH snapshot, service and read-only journal passed");
  const tokenConfig = {
    v: 1,
    name: "service-test",
    device_scope: [device.id, remote.device_id],
    expires_at: Date.now() + 3600000,
  };
  const viewer = await call("/api-tokens", {
    ...tokenConfig,
    permissions: ["devices.read", "services.read", "logs.read"],
  });
  await call(
    "/api-tokens",
    {
      ...tokenConfig,
      permissions: ["devices.read", "services.read", "services.restart"],
    },
    403,
  );
  async function inspect(schema, ...args) {
    const { stdout } = await promisify(execFile)(
      "python3",
      ["skills/farhelm-api/scripts/farhelm.py", ...args],
      {
        timeout: 16000,
        env: {
          ...process.env,
          FARHELM_URL: "https://127.0.0.1:" + port,
          FARHELM_CA_FILE: join(tls, "ca.crt"),
          FARHELM_API_TOKEN_FILE: "",
          FARHELM_API_TOKEN: viewer.secret,
        },
      },
    );
    return assertValid(schema, JSON.parse(stdout));
  }
  assert.equal(
    (await inspect("device-services", "services", device.id, "--q", prefix))
      .total,
    4,
  );
  assert.deepEqual(
    (await inspect("service-detail", "services", device.id, "--unit", unit))
      .actions,
    [],
  );
  assert.equal(
    (
      await inspect(
        "device-services",
        "services",
        remote.device_id,
        "--collect-ssh",
      )
    ).source,
    "ssh",
  );
  assert.ok(
    (await inspect("service-logs", "service-logs", device.id, unit)).entries
      .length,
  );
  console.log("read-only API token and Python inspection passed");
  browser = await chromium.launch({
    headless: true,
    ...(process.env.FLEET_CHROMIUM_BIN
      ? { executablePath: process.env.FLEET_CHROMIUM_BIN }
      : {}),
  });
  const ui = await browser.newPage({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 960 },
  });
  const problems = [];
  ui.on("pageerror", (e) => problems.push(e.message));
  ui.setDefaultTimeout(10000);
  const button = (name) => ui.getByRole("button", { name, exact: true });
  await ui.goto(
    "https://127.0.0.1:" + port + "/#/devices/" + device.id + "/services",
  );
  await ui.getByLabel("账号", { exact: true }).fill("admin");
  await ui.getByLabel("密码", { exact: true }).fill(password);
  await button("登录 →").click();
  await ui.getByLabel("搜索服务", { exact: true }).fill(prefix);
  await button("查看 " + unit).click();
  await button("服务日志").click();
  await expect(ui.locator(".logbody")).toContainText("orders-ready");
  await ui.getByLabel("搜索已加载日志").fill("ready");
  await expect(ui.locator(".journal mark").first()).toHaveText("ready");
  await button("实时跟踪").click();
  await button("暂停跟踪").click();
  await button("概况").click();
  if (configFile)
    await editServiceFile({ ui, button, config: configFile, unit, vm });
  await button("重载").click();
  await ui.getByLabel("操作原因").fill("browser reload");
  await ui.getByRole("button", { name: /确认重载/ }).click();
  await expect(ui.locator(".services article")).toContainText("业务探测通过", {
    timeout: 15000,
  });
  await button("操作记录").click();
  await expect(ui.locator(".inspector")).toContainText("browser reload");
  await button("概况").click();
  await button("停止").click();
  await expect(ui.getByRole("button", { name: /确认停止/ })).toBeDisabled();
  await ui.locator(".confirm .text-button").click();
  for (const width of [1440, 390]) {
    await ui.setViewportSize({ width, height: 940 });
    await expect(ui.locator(".services .inspector")).toBeVisible();
    assert.ok(
      await ui.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
    );
    await ui.screenshot({
      path:
        (process.env.FLEET_SERVICE_TEST_SHOTS ?? ".test-output/v033") +
        "-" +
        width +
        ".png",
    });
  }
  await button("返回列表").click();
  await expect(button("查看 " + unit)).toBeVisible();
  await browser.close();
  browser = undefined;
  assert.deepEqual(problems, []);
  console.log("desktop, mobile, journal and web confirmation passed");
  const badId = randomUUID();
  const config2 = await put(base + "/health-checks", {
    revision: config.revision,
    checks: [
      {
        id: badId,
        name: "Unavailable TCP",
        enabled: true,
        interval_secs: 60,
        timeout_ms: 1000,
        failure_threshold: 3,
        probe: { kind: "tcp", host: "127.0.0.1", port: 38992 },
      },
      { ...http, probe: { ...http.probe, body_contains: "unavailable" } },
      state,
    ],
  });
  assert.equal((await call(url)).binding.stale, true);
  await put(url + "/bindings", {
    revision: 1,
    health_revision: config2.revision,
    ids: [badId, httpId, stateId],
  });
  const degraded = await control("restart");
  assert.equal(degraded.result.status, "SUCCEEDED");
  assert.equal(degraded.verification.status, "unhealthy");
  assert.equal(degraded.verification.attempts.length, 2);
  assert.notEqual(
    degraded.verification.attempts[0].run_id,
    degraded.verification.attempts[1].run_id,
  );
  assert.deepEqual(
    degraded.verification.attempts[1].results.map((r) => r.healthy),
    [false, false, true],
  );
  await put(url + "/bindings", {
    revision: 2,
    health_revision: config2.revision,
    ids: [stateId],
  });
  const noBusiness = await control("reload");
  assert.equal(noBusiness.verification.status, "unverified");
  assert.equal(noBusiness.verification.reason, "no_business");
  const stop = await control("stop");
  assert.equal(stop.verification.status, "stopped");
  const history = await call(url + "/operations");
  assert.equal(history.items.length, 7);
  assert.ok(
    !JSON.stringify(db.prepare("SELECT detail_json FROM audit").all()).includes(
      "orders-ready",
    ),
  );
  const audit = await call("/audit?limit=100");
  for (const a of audit.audit.filter(
    (a) => a.action.startsWith("service.") || a.action.startsWith("task."),
  ))
    assertValid("audit", a);
  console.log("systemd lifecycle passed");
  // Personal favorites above never opt a unit into shared monitoring.
  const alerts = base + "/alerts?kind=service";
  assert.equal((await call(alerts)).total, 0);
  await call("/alert-rules", {
    v: 1,
    rule: {
      revision: 0,
      name: "Selected service",
      kind: "service",
      scope: "device",
      target: device.id,
      subject: failed,
      priority: 0,
      enabled: true,
      warning: 1,
      critical: null,
      recover: 0.5,
      trigger_for: 1,
      recover_for: 1,
      level: "critical",
      notify_recovery: true,
      repeat_minutes: 0,
    },
  });
  const incident = await waitFor(async () => (await call(alerts)).items[0]);
  assert.equal(incident.subject, failed);
  assert.equal(incident.reason, "failed");
  write(failed, "[Service]\nUser=nobody\nExecStart=/bin/sleep 120\n");
  admin("systemctl daemon-reload;systemctl restart " + failed);
  await waitFor(
    async () =>
      (await call(alerts + "&history=1")).items.some(
        (a) => a.id === incident.id && a.status === "recovered",
      ),
    46000,
  );
  console.log("selected service watch failed → active passed");
} catch (error) {
  if (browser?.isConnected())
    await browser
      .contexts()[0]
      ?.pages()[0]
      ?.screenshot({
        path:
          (process.env.FLEET_SERVICE_TEST_SHOTS ?? ".test-output/v033") +
          "-failed.png",
      })
      .catch(() => {});
  throw error;
} finally {
  await browser?.close();
  if (agent) {
    vm(
      "if test -s " +
        dir +
        "/pid; then pid=$(cat " +
        dir +
        '/pid); if test "$(readlink /proc/$pid/exe)" = \'' +
        dir +
        '/agent\';then kill "$pid";fi;fi',
    );
    agent.kill();
  }
  await server?.app.close();
  vm(
    "rm -f /run/" +
      prefix +
      ".pub; if test -f /run/" +
      prefix +
      ".pid;then kill $(cat /run/" +
      prefix +
      ".pid) || true;fi;systemctl stop " +
      [unit, guarded, failed, once].join(" ") +
      " || true;systemctl reset-failed " +
      failed +
      " 2>/dev/null || true;rm -f /etc/systemd/system/" +
      prefix +
      "*.service /etc/polkit-1/rules.d/49-" +
      prefix +
      ".rules;systemctl daemon-reload",
    undefined,
    true,
  );
  vm(
    "rm -f /run/" +
      prefix +
      "/index.html; rmdir /run/" +
      prefix +
      " 2>/dev/null || true",
    undefined,
    true,
  );
  if (mounted) vm("umount " + dir + "/limits", undefined, true);
  vm("rm -rf " + dir);
  rmSync(root, { recursive: true, force: true });
}
