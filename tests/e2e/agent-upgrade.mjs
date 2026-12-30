import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { spawn, execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  copyFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { architectures, trialPackage, upgradeHost } from "./upgrade-host.mjs";
import { createServer } from "node:net";
import { buildServer } from "../../apps/server/dist/server.js";
import { assertValid } from "../contracts/validate.mjs";
const root = resolve(import.meta.dirname, "../.."),
  temp = mkdtempSync(join(tmpdir(), "farhelm-upgrade-")),
  out = process.env.FLEET_UPGRADE_REPORT_DIR ?? join(root, ".test-output"),
  dist = join(temp, "dist"),
  tls = join(temp, "tls");
const baseline =
    process.env.FLEET_AGENT_BASELINE_DIST_DIR ?? join(out, "upgrade-baseline"),
  target = process.env.FLEET_AGENT_DIST_DIR ?? join(root, ".dev/agent-dist");
function publish(from) {
  for (const arch of ["aarch64", "x86_64"])
    for (const ext of ["", ".json"])
      copyFileSync(
        join(from, `farhelm-agent-linux-${arch}${ext}`),
        join(dist, `farhelm-agent-linux-${arch}${ext}`),
      );
}
const hosts = [],
  errors = [],
  steps = [];
const failure = process.env.FLEET_TEST_TRIAL_FAILURE ?? "crash";
let server, vite, browser;
async function until(fn, label, ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw Error("Timed out: " + label);
}
async function port() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}
try {
  assert.ok(["crash", "timeout"].includes(failure));
  mkdirSync(dist);
  mkdirSync(out, { recursive: true });
  execFileSync("bash", [join(root, "deploy/dev/generate-tls.sh"), tls], {
    stdio: "ignore",
  });
  publish(baseline);
  const apiPort = await port(),
    webPort = await port(),
    origin = `http://127.0.0.1:${webPort}`,
    password = randomUUID();
  server = await buildServer({
    dataDir: join(temp, "server"),
    tlsCert: join(tls, "server.crt"),
    tlsKey: join(tls, "server.key"),
    adminUsername: "admin",
    adminPassword: password,
    consoleOrigin: origin,
    agentInstall: {
      distDir: dist,
      publicUrl: `https://host.docker.internal:${apiPort}`,
      caCert: join(tls, "ca.crt"),
    },
  });
  await server.app.listen({ host: "127.0.0.1", port: apiPort });
  const login = (
    await server.app.inject({
      method: "POST",
      url: "/api/v1/login",
      payload: { username: "admin", password },
    })
  ).json();
  async function api(method, path, payload, extra = {}) {
    const r = await server.app.inject({
      method,
      url: "/api/v1" + path,
      payload,
      headers: { authorization: "Bearer " + login.access_token, ...extra },
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  }
  const snapshot = async () =>
    assertValid("agent-upgrades-response", await api("GET", "/agent-upgrades"));
  async function install(arch, name, fresh = false) {
    const host = await upgradeHost(arch, fresh);
    hosts.push(host);
    const installation = await api("POST", "/agent-installations", {
      v: 1,
      name,
      run_user: "farhelm",
      start_mode: host.mode,
      allow_sudo: false,
    });
    const response = await host.exec(
      // OrbStack may inject a proxy. The test API is local to the host.
      [
        "env",
        "NO_PROXY=host.docker.internal",
        "no_proxy=host.docker.internal",
        "bash",
        "-s",
      ],
      installation.command + "\n",
    );
    assert.ok(response.includes("设备已注册并在线"));
    return host;
  }
  const armHost = await install("arm64", "升级 ARM64");
  const amdHost = await install("amd64", "升级 x86_64");
  await until(
    async () =>
      (await snapshot()).devices.length === 2 &&
      (await snapshot()).devices.every((d) => d.supported),
    "capable baseline Agents",
  );
  const initial = await snapshot(),
    arm = initial.devices.find((d) => d.arch === "aarch64"),
    amd = initial.devices.find((d) => d.arch === "x86_64");
  const fleet = [
    { host: armHost, device: arm },
    { host: amdHost, device: amd },
  ];
  const fingerprint = (host) =>
    host.exec([
      "sha256sum",
      "/usr/local/bin/farhelm-agent",
      "/var/lib/farhelm-agent/identity.key",
      "/etc/farhelm-agent/agent.env",
    ]);
  for (const row of fleet) {
    const { host, device } = row;
    const manifest = JSON.parse(
      readFileSync(
        join(
          baseline,
          "farhelm-agent-linux-" + architectures[host.arch] + ".json",
        ),
      ),
    );
    assert.equal(device.version, manifest.version);
    assert.equal(device.sha256, manifest.sha256);
    row.commands = 0;
    row.initial = await fingerprint(host);
    row.uid = await host.exec(["id", "-u", "farhelm"]);
    assert.ok(Number(row.uid) > 0);
    row.os = await host.exec([
      "sh",
      "-ec",
      '. /etc/os-release; echo "$PRETTY_NAME"',
    ]);
  }
  // Keep the AMD64 machine offline at submission; its cached capability permits queueing.
  await amdHost.stop();
  await until(
    async () =>
      !(await snapshot()).devices.find((d) => d.device_id === amd.device_id)
        .online,
    "offline Agent",
  );
  vite = spawn(
    process.execPath,
    [
      join(root, "apps/web/node_modules/vite/bin/vite.js"),
      "--host",
      "127.0.0.1",
      "--port",
      String(webPort),
      "--strictPort",
    ],
    {
      cwd: join(root, "apps/web"),
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: join(tls, "ca.crt"),
        FLEET_DEV_API_TARGET: `https://localhost:${apiPort}`,
      },
      stdio: "ignore",
    },
  );
  await until(async () => {
    try {
      return (await fetch(origin)).ok;
    } catch {
      return false;
    }
  }, "Vite");
  browser = await chromium.launch({
    headless: true,
    ...(process.env.FLEET_CHROMIUM_BIN
      ? { executablePath: process.env.FLEET_CHROMIUM_BIN }
      : {}),
  });
  async function page() {
    const p = await browser.newPage({
      viewport: { width: 1440, height: 1000 },
    });
    p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(origin);
    await p.getByLabel("账号", { exact: true }).fill("admin");
    await p.getByLabel("密码", { exact: true }).fill(password);
    await p.getByRole("button", { name: "登录 →", exact: true }).click();
    await p.getByRole("heading", { name: "设备总览", exact: true }).waitFor();
    return p;
  }
  const terminalPage = await page();
  await terminalPage
    .locator("tbody tr")
    .filter({ hasText: "升级 ARM64" })
    .getByRole("button", { name: "连接终端", exact: true })
    .click();
  const terminal = terminalPage.getByRole("dialog");
  await terminal.getByText("已连接", { exact: true }).waitFor();
  const upgradePage = await page();
  await upgradePage
    .getByRole("button", { name: "Agent 升级", exact: false })
    .click();
  await upgradePage
    .getByRole("heading", { name: "批量升级 Agent", exact: true })
    .waitFor();
  async function uploadFromBrowser(binaryPath) {
    const manifest = JSON.parse(readFileSync(binaryPath + ".json", "utf8"));
    const panel = upgradePage.locator(".release-panel");
    await panel
      .getByLabel("版本清单（JSON）", { exact: true })
      .setInputFiles(binaryPath + ".json");
    await panel
      .getByLabel("Agent 安装包", { exact: true })
      .setInputFiles(binaryPath);
    const [response] = await Promise.all([
      upgradePage.waitForResponse(
        (r) =>
          r.request().method() === "PUT" &&
          r.url().endsWith("/agent-releases/" + manifest.sha256),
      ),
      panel.getByRole("button", { name: "上传安装包", exact: true }).click(),
    ]);
    assert.equal(response.status(), 200); // Chromium may evict bodies for large upload requests; verify persisted data and UI below.
    await until(
      async () =>
        (await api("GET", "/agent-releases")).releases.some(
          (r) => r.sha256 === manifest.sha256,
        ),
      "uploaded release catalog",
    );
    await until(
      async () =>
        (await panel.getByRole("status").textContent())?.includes(
          manifest.version + " · " + manifest.arch + " 已保存",
        ),
      "upload UI confirmation",
    );
    return manifest;
  }
  const armTarget = await uploadFromBrowser(
    join(target, "farhelm-agent-linux-aarch64"),
  );
  const amdTarget = await uploadFromBrowser(
    join(target, "farhelm-agent-linux-x86_64"),
  );
  assert.equal(armTarget.version, amdTarget.version);
  fleet[0].target = armTarget;
  fleet[1].target = amdTarget;
  for (const { device, target } of fleet) {
    assert.equal(device.arch, target.arch);
    assert.notEqual(device.sha256, target.sha256);
  }
  const catalog = assertValid(
    "agent-releases-response",
    await api("GET", "/agent-releases"),
  );
  assert.equal(catalog.releases.length, 4);
  assert.ok(
    catalog.releases
      .filter((r) => r.version === armTarget.version)
      .every((r) => r.source === "upload"),
  );
  await upgradePage
    .getByLabel("目标版本", { exact: true })
    .selectOption(armTarget.version);
  await upgradePage
    .getByLabel("全选当前筛选的可升级设备", { exact: true })
    .check();
  await upgradePage
    .getByRole("button", { name: "升级所选设备", exact: true })
    .click();
  await until(async () => {
    const s = await snapshot();
    return (
      s.jobs.find((j) => j.device_id === arm.device_id)?.status ===
        "WAITING_IDLE" &&
      s.jobs.find((j) => j.device_id === amd.device_id)?.status === "QUEUED"
    );
  }, "idle drain and offline queue");
  // Disabling a package after queuing must not break the offline device's pinned job.
  await upgradePage
    .getByRole("button", {
      name: `停用 ${amdTarget.version} x86_64`,
      exact: true,
    })
    .click();
  await until(
    async () =>
      (await api("GET", "/agent-releases")).releases.find(
        (r) => r.sha256 === amdTarget.sha256,
      )?.enabled === false,
    "disabled package",
  );
  const blocked = await server.app.inject({
    method: "POST",
    url: "/api/v1/terminal-sessions",
    payload: { v: 1, device_id: arm.device_id, cols: 80, rows: 24 },
    headers: { authorization: "Bearer " + login.access_token },
  });
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().error, "AGENT_UPGRADE_IN_PROGRESS");
  const blockedExec = await server.app.inject({
    method: "POST",
    url: "/api/v1/commands",
    payload: {
      v: 1,
      device_id: arm.device_id,
      argv: ["/usr/bin/true"],
      cwd: "/",
      timeout_ms: 1000,
      max_output_bytes: 100,
      ttl_seconds: 60,
    },
    headers: {
      authorization: "Bearer " + login.access_token,
      "idempotency-key": "upgrade-guard",
    },
  });
  assert.equal(blockedExec.statusCode, 409);
  assert.equal(blockedExec.json().error, "AGENT_UPGRADE_IN_PROGRESS");
  await upgradePage
    .getByRole("button", { name: "刷新升级状态", exact: true })
    .click();
  await upgradePage.screenshot({
    path: join(out, "agent-upgrade-waiting.png"),
    fullPage: true,
  });
  await terminal.locator(".xterm-helper-textarea").focus();
  await terminalPage.keyboard.type("printf '__UPGRADE_%s__\\n' ALIVE; exit\r");
  await terminal.getByText("会话已结束", { exact: true }).waitFor();
  await amdHost.start();
  await until(
    async () => {
      const s = await snapshot();
      return (
        s.jobs.length === 2 &&
        s.jobs.every((j) => j.status === "SUCCEEDED") &&
        s.devices.every(
          (d) =>
            d.online &&
            [armTarget, amdTarget].some(
              (r) =>
                r.arch === d.arch &&
                r.sha256 === d.sha256 &&
                r.version === d.version,
            ),
        )
      );
    },
    "ARM64 and AMD64 upgraded",
    90000,
  );
  await upgradePage
    .getByRole("button", {
      name: `启用 ${amdTarget.version} x86_64`,
      exact: true,
    })
    .click();
  await until(
    async () =>
      (await api("GET", "/agent-releases")).releases.find(
        (r) => r.sha256 === amdTarget.sha256,
      )?.enabled === true,
    "enabled package",
  );
  const sessions = (await api("GET", "/terminal-sessions")).sessions;
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].status, "CLOSED");
  const recording = await api(
    "GET",
    `/terminal-sessions/${sessions[0].id}/recording`,
  );
  assert.ok(
    recording.events
      .filter((e) => e.kind === "output")
      .map((e) => Buffer.from(e.data.data, "base64").toString())
      .join("")
      .includes("__UPGRADE_ALIVE__"),
  );
  async function verifyConfirmed(row) {
    const { host, device, target } = row;
    await until(
      async () => {
        const d = (await snapshot()).devices.find(
          (d) => d.device_id === device.device_id,
        );
        row.observed = d;
        return (
          d?.online &&
          d.supported &&
          d.arch === device.arch &&
          d.version === target.version &&
          d.sha256 === target.sha256
        );
      },
      host.arch + " confirmed Worker",
      90000,
    );
    assert.ok(
      (await fingerprint(host)) === row.initial,
      "identity, base binary or configuration changed",
    );
    const workers = (await host.exec(["ps", "-ww", "-eo", "uid,args"]))
      .split("\n")
      .filter(
        (line) =>
          line.includes("/var/lib/farhelm-agent/releases/") &&
          line.includes("--worker"),
      );
    assert.equal(workers.length, 1);
    assert.equal(workers[0].trim().split(/\s+/)[0], row.uid);
    assert.ok(workers[0].includes("/releases/" + target.sha256));
    if (host.mode === "systemd") {
      assert.equal(
        await host.exec(["systemctl", "is-active", "farhelm-agent.service"]),
        "active",
      );
    }
  }
  async function verifyCommand(row) {
    const { task_id } = await api(
      "POST",
      "/commands",
      {
        v: 1,
        device_id: row.device.device_id,
        argv: [
          "/bin/sh",
          "-ec",
          'test "$(id -un)" = farhelm && test "$(id -u)" -ne 0',
        ],
        cwd: "/tmp",
        timeout_ms: 5000,
        max_output_bytes: 1024,
        ttl_seconds: 60,
      },
      { "idempotency-key": randomUUID() },
    );
    await until(async () => {
      const t = await api("GET", "/tasks/" + task_id);
      if (["QUEUED", "SENT", "RUNNING", "ACCEPTED"].includes(t.status))
        return false;
      assert.equal(t.status, "SUCCEEDED");
      return true;
    }, "non-root task on " + row.host.arch);
    row.commands++;
  }
  async function restart(row, reboot = false) {
    await row.host.stop();
    await until(
      async () =>
        !(await snapshot()).devices.find(
          (d) => d.device_id === row.device.device_id,
        ).online,
      "Agent offline",
    );
    await row.host.start(reboot);
    await verifyConfirmed(row);
    await verifyCommand(row);
  }
  for (const row of fleet) {
    await verifyConfirmed(row);
    await restart(row);
  }
  steps.push(
    "One batch upgraded both architectures. The offline target queued, the live PTY drained with its recording, new sessions and commands were blocked, and both Workers survived supervisor restarts.",
  );
  for (const row of fleet) {
    const name = "上传包安装验证 " + row.host.arch;
    await install(row.host.arch, name, true);
    await until(
      async () =>
        (await snapshot()).devices.some(
          (d) =>
            d.name === name &&
            d.online &&
            d.arch === row.device.arch &&
            d.sha256 === row.target.sha256,
        ),
      "fresh installation on " + row.host.arch,
    );
  }
  steps.push(
    "Disabling a release preserved its queued upgrade. Fresh installations used the uploaded packages for both architectures.",
  );

  const versionParts = armTarget.version.split(".").map(Number);
  versionParts[2]++;
  const trialVersion = versionParts.join(".");
  for (const row of fleet) {
    row.trial = await uploadFromBrowser(
      await trialPackage(temp, row.host.arch, trialVersion, failure),
    );
  }
  await upgradePage
    .getByLabel("目标版本", { exact: true })
    .selectOption(trialVersion);
  for (const { device } of fleet)
    await upgradePage
      .getByLabel("选择 " + device.name, { exact: true })
      .check();
  await upgradePage
    .getByRole("button", { name: "升级所选设备", exact: true })
    .click();
  await until(
    async () => {
      const s = await snapshot();
      return fleet.every((row) => {
        const job = s.jobs.find(
          (j) =>
            j.device_id === row.device.device_id &&
            j.sha256 === row.trial.sha256,
        );
        if (!job || !["FAILED", "SUCCEEDED"].includes(job.status)) return false;
        assert.equal(job.status, "FAILED");
        assert.equal(job.reason, "TRIAL_FAILED");
        row.failed = job;
        return true;
      });
    },
    failure + " trial on both architectures",
    failure === "timeout" ? 180000 : 90000,
  );
  for (const row of fleet) {
    await verifyConfirmed(row);
    await verifyCommand(row);
    await restart(row, true);
  }
  const { audit } = assertValid(
    "audit-response",
    await api("GET", "/audit?action=agent.upgrade_status&limit=100"),
  );
  const jobs = (await snapshot()).jobs;
  assert.equal(jobs.length, 4);
  for (const row of fleet) {
    assert.equal(row.commands, 3);
    const events = audit.filter(
      (e) =>
        e.device_id === row.device.device_id &&
        e.detail.upgrade_id === row.failed.id,
    );
    const restarting = events.find((e) => e.detail.status === "RESTARTING");
    const failed = events.find((e) => e.detail.status === "FAILED");
    assert.ok(restarting && failed && failed.detail.reason === "TRIAL_FAILED");
    row.trialMs = failed.at - restarting.at;
    assert.ok(row.trialMs >= 0);
    assert.equal(
      row.trialMs >= 60_000,
      failure === "timeout",
      "unexpected trial duration for " + failure + " on " + row.host.arch,
    );
    const own = jobs.filter((j) => j.device_id === row.device.device_id);
    assert.equal(own.length, 2);
    assert.ok(
      audit.some(
        (e) =>
          e.detail.status === "SUCCEEDED" &&
          e.device_id === row.device.device_id &&
          own.some(
            (j) =>
              j.id === e.detail.upgrade_id && j.sha256 === row.target.sha256,
          ),
      ),
    );
    assert.ok(
      own.some(
        (j) => j.sha256 === row.target.sha256 && j.status === "SUCCEEDED",
      ),
    );
    assert.ok(
      own.some(
        (j) =>
          j.sha256 === row.trial.sha256 &&
          j.status === "FAILED" &&
          j.reason === "TRIAL_FAILED",
      ),
    );
  }
  await upgradePage
    .getByRole("button", { name: "刷新升级状态", exact: true })
    .click();
  await upgradePage.screenshot({
    path: join(out, "agent-upgrade-desktop.png"),
    fullPage: true,
  });
  await upgradePage.setViewportSize({ width: 390, height: 844 });
  assert.ok(
    await upgradePage
      .locator(".upgrade-panel")
      .evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth + 1 &&
          document.documentElement.scrollWidth <= innerWidth,
      ),
  );
  await upgradePage.screenshot({
    path: join(out, "agent-upgrade-mobile.png"),
    fullPage: true,
  });
  assertValid("audit-response", await api("GET", "/audit"));
  assert.deepEqual(errors, []);
  steps.push(
    "Both trials rolled back after " +
      failure +
      ". Confirmed versions, original device IDs, UID, identity, config, base binary and command execution survived a second restart. Desktop, mobile and audit checks passed.",
  );
  writeFileSync(
    join(out, "agent-upgrade-e2e.json"),
    JSON.stringify(
      {
        ok: true,
        steps,
        failure,
        trial_version: trialVersion,
        hosts: fleet.map(
          ({
            host,
            os,
            device,
            target,
            failed,
            trialMs,
            observed,
            commands,
          }) => ({
            arch: device.arch,
            os,
            mode: host.mode,
            from: device.version,
            to: target.version,
            sha256: target.sha256,
            trial_status: failed.status,
            reason: failed.reason,
            submitted_to_failure_ms: failed.updated_at - failed.created_at,
            restarting_to_failure_ms: trialMs,
            after_restart: observed.version,
            non_root_tasks: commands,
            rebooted_after_rollback: host.mode === "systemd",
          }),
        ),
      },
      null,
      2,
    ),
  );
  console.log("PASS", steps.join("\n"));
} catch (error) {
  if (server)
    console.error(
      server.store.db
        .prepare("SELECT arch,version,status,reason FROM agent_upgrades")
        .all(),
    );
  throw error;
} finally {
  await browser?.close();
  vite?.kill("SIGTERM");
  const cleanup = await Promise.allSettled(hosts.map((h) => h.close()));
  await server?.close();
  rmSync(temp, { recursive: true, force: true });
  for (const result of cleanup)
    if (result.status === "rejected") throw result.reason;
}
