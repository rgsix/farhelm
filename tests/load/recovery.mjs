// The relay is loopback-only. It carries the real Agent TLS connection unchanged.
import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:https";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { buildServer } from "../../apps/server/dist/server.js";
import { openTerminal, until } from "./interactive.mjs";

const host = "127.0.0.1";
if (process.send && process.argv[2] === "server") {
  const [options] = await once(process, "message");
  const service = await buildServer(options);
  if (options.deviceTokenTtlMs || process.argv[3] === "fleet") {
    // Count real HTTPS attempts only. The injected requests merely fill this
    // disposable instance's loopback challenge budget, without issuing keys.
    let limited = 0,
      authenticated = 0;
    service.app.server.on("request", (req, res) => {
      res.on("finish", () => {
        if (req.url === "/api/agent/challenge" && res.statusCode === 429) {
          limited++;
        }
        if (req.url === "/api/agent/auth" && res.statusCode === 200)
          authenticated++;
      });
    });
    process.on("message", async (action) => {
      if (action === "fill") {
        for (let i = 0; i < 60; i++) {
          const res = await service.app.inject({
            method: "POST",
            url: "/api/agent/challenge",
            remoteAddress: "127.0.0.1",
            payload: { v: 1, purpose: "auth" },
          });
          assert.equal(res.statusCode, 400);
        }
      }
      const { connected, disconnected } = service.store.activity;
      process.send({ limited, authenticated, connected, disconnected });
    });
  }
  await service.app.listen({ host, port: 0 });
  process.on("SIGTERM", async () => {
    await service.close();
    process.exit(0);
  });
  process.on("disconnect", () => process.exit(1));
  process.send(service.app.server.address().port);
} else {
  assert.ok(
    process.platform === "linux" && process.getuid() !== 0,
    "non-root Linux required",
  );
  await run();
}

async function run() {
  const binary = resolve(
    process.env.FLEET_AGENT_BIN || "agent/target/release/farhelm-agent",
  );
  const selection = process.argv[2] ?? "all";
  assert.ok(
    ["network", "restart", "renewal", "fleet", "all"].includes(selection),
  );
  const root = mkdtempSync(join(tmpdir(), "fh-recovery-")),
    tls = join(root, "tls"),
    dataDir = join(root, "data");
  const password = randomUUID(),
    agents = new Set(),
    pairs = new Set(),
    terminals = [];
  let stopped = false,
    port,
    ca,
    token,
    server,
    agent,
    device_id;
  const report = {
    scenario: selection,
    start: new Date().toISOString(),
    revision: process.env.FLEET_LOAD_REVISION ?? "unknown",
    platform: process.platform + " " + process.arch,
    steps: [],
    state: "running",
  };
  const output = resolve(".test-output/load");
  mkdirSync(output, { recursive: true });
  function save() {
    writeFileSync(
      join(output, "recovery-" + report.start.replaceAll(":", "-") + ".json"),
      JSON.stringify(report, null, 2) + "\n",
      { mode: 0o600 },
    );
  }
  async function step(name, fn) {
    const current = { name, state: "running" };
    report.steps.push(current);
    save();
    const start = performance.now();
    Object.assign(current, await fn(), {
      ms: Math.round(performance.now() - start),
      state: "completed",
    });
    save();
    console.log(name, current.ms);
  }
  const relay = createServer((client) => {
    client.on("error", () => {});
    if (stopped || !port) return client.destroy();
    const upstream = connect(port, host);
    upstream.on("error", () => client.destroy());
    pairs.add(client);
    client.on("close", () => {
      pairs.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  function cut() {
    stopped = true;
    for (const socket of pairs) socket.destroy();
  }
  function call(path, body, method, auth = token, headers = {}) {
    return new Promise((accept, reject) => {
      const req = request(
        {
          host,
          port,
          ca,
          path: "/api/v1" + path,
          agent: false,
          method: method ?? (body ? "POST" : "GET"),
          signal: AbortSignal.timeout(10000),
          headers: {
            ...(auth ? { authorization: "Bearer " + auth } : {}),
            ...(body ? { "content-type": "application/json" } : {}),
            ...headers,
          },
        },
        (res) => {
          const parts = [];
          res.on("data", (b) => parts.push(b));
          res.on("error", reject);
          res.on("end", () => {
            if (res.statusCode !== 200)
              return reject(Error("unexpected HTTP " + res.statusCode));
            try {
              accept(JSON.parse(Buffer.concat(parts)));
            } catch {
              reject(Error("invalid response"));
            }
          });
        },
      );
      req.on("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  async function startServer() {
    server = fork(new URL(import.meta.url), ["server", selection], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const listening = once(server, "message", {
      signal: AbortSignal.timeout(20000),
    });
    server.send({
      dataDir,
      tlsCert: join(tls, "server.crt"),
      tlsKey: join(tls, "server.key"),
      adminUsername: "admin",
      adminPassword: password,
      ...(selection === "renewal" ? { deviceTokenTtlMs: 80000 } : {}),
    });
    [port] = await listening;
    token = (
      await call("/login", { username: "admin", password }, "POST", null)
    ).access_token;
  }
  function startAgent(ticket, name = "recovery") {
    agent = spawn(binary, [], {
      stdio: "ignore",
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TOKIO_WORKER_THREADS: "2",
        FLEET_DEVICE_NAME: name,
        FLEET_STATE_DIR: join(root, "state-" + name),
        FLEET_SERVER_URL: "https://" + host + ":" + relay.address().port,
        FLEET_CA_CERT: join(tls, "ca.crt"),
        ...(ticket ? { FLEET_ENROLLMENT_TOKEN: ticket } : {}),
      },
    });
    agents.add(agent);
  }
  async function stop(child, signal) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const exit = once(child, "exit", { signal: AbortSignal.timeout(25000) });
    child.kill(signal);
    const [code, why] = await exit;
    if (signal === "SIGKILL") assert.equal(why, signal);
    else assert.equal(code, 0);
  }
  async function online() {
    await until(
      async () => {
        const { devices } = await call("/devices");
        // WSS ownership precedes agent.hello. Wait for capability negotiation
        // as well, or a fast first terminal request can legitimately return 409.
        if (!devices[0]?.control_online || !devices[0].terminal_available)
          return false;
        assert.equal(devices.length, 1);
        device_id ??= devices[0].id;
        assert.equal(devices[0].id, device_id);
        return true;
      },
      60000,
      350,
    );
  }
  async function terminal() {
    const s = await openTerminal(
      { call, ca, origin: "https://" + host + ":" + port },
      device_id,
    );
    terminals.push(s);
    s.input("printf '\\136PID\\136%s\\136\\n' \"$$\"\r");
    const match = await until(() => s.text.match(/\^PID\^(\d+)\^/));
    s.pid = match[1];
    return s;
  }
  function readSession(s) {
    const db = new DatabaseSync(join(dataDir, "fleet.sqlite"), {
      readOnly: true,
    });
    try {
      return db
        .prepare(
          "SELECT status,reason,audit_complete FROM terminal_sessions WHERE id=?",
        )
        .get(s.id);
    } finally {
      db.close();
    }
  }
  async function command(seconds) {
    const key = randomUUID(),
      file = join(root, key);
    const submit = () =>
      call(
        "/commands",
        {
          v: 1,
          device_id,
          argv: [
            "/bin/sh",
            "-c",
            'printf x >> "$1"; sleep "$2"',
            "load",
            file,
            String(seconds),
          ],
          cwd: "/tmp",
          timeout_ms: 35000,
          max_output_bytes: 1024,
          ttl_seconds: 120,
        },
        "POST",
        undefined,
        { "idempotency-key": key },
      );
    const { task_id } = await submit();
    const status = () => call("/tasks/" + task_id);
    await until(() => existsSync(file));
    return async (expected) => {
      const result = await until(
        async () => {
          const t = await status();
          return (
            [
              "SUCCEEDED",
              "UNKNOWN",
              "FAILED",
              "EXPIRED",
              "CANCELLED",
              "TIMED_OUT",
            ].includes(t.status) && t
          );
        },
        50000,
        250,
      );
      assert.equal(result.status, expected);
      assert.equal((await submit()).task_id, task_id);
      assert.equal(readFileSync(file, "utf8"), "x");
      return { status: result.status, marker_writes: 1 };
    };
  }

  async function sample(action = "stats") {
    const response = once(server, "message", {
      signal: AbortSignal.timeout(5000),
    });
    server.send(action);
    return (await response)[0];
  }
  async function fleet(first) {
    const count = 50;
    const onlineIds = async () =>
      (await call("/devices?limit=50")).devices
        .filter((d) => d.control_online && d.terminal_available)
        .map((d) => d.id)
        .sort();
    let expected;
    await step("enroll-50", async () => {
      for (let n = 0; n < count; n++) {
        if (n) await sleep(1700);
        const ticket = n
          ? (await call("/enrollment-tokens", { v: 1, ttl_seconds: 600 }))
              .enrollment_token
          : first;
        startAgent(ticket, "fleet-" + n);
      }
      expected = await until(
        async () => {
          const ids = await onlineIds();
          return ids.length === count && ids;
        },
        120000,
        500,
      );
      assert.equal(new Set(expected).size, count);
      device_id = expected[0];
      const snapshot = await sample();
      assert.equal(snapshot.connected, count);
      assert.equal(snapshot.disconnected, 0);
      return snapshot;
    });
    // Keep initial enrollment traffic out of the reconnect budget.
    await sleep(61000);
    const s = await terminal();
    const confirm = await command(3);
    await step("simultaneous-cut", async () => {
      cut();
      const at = performance.now();
      await sleep(10000);
      assert.equal((await onlineIds()).length, 0);
      const down = await sample();
      assert.equal(down.disconnected, count);
      const begin = performance.now();
      stopped = false;
      const ids = await until(
        async () => {
          const live = await onlineIds();
          return live.length === count && live;
        },
        90000,
        250,
      );
      assert.deepEqual(ids, expected);
      const recovery_ms = Math.round(performance.now() - begin);
      s.input("printf '\\136AFTER\\136%s\\136\\n' \"$$\"\r");
      await until(() => s.text.includes("^AFTER^" + s.pid + "^"));
      s.input("exit\r");
      await until(() => s.closed);
      assert.equal(s.closed.audit_complete, true);
      return {
        outage_ms: Math.round(begin - at),
        recovery_ms,
        same_devices: ids.length,
        same_shell: true,
        ...(await confirm("SUCCEEDED")),
      };
    });
    await step("past-first-token-expiry", async () => {
      const start = Date.now();
      await sleep(310000);
      assert.deepEqual(await onlineIds(), expected);
      const snapshot = await sample();
      assert.equal(snapshot.connected, 2 * count);
      assert.equal(snapshot.disconnected, count);
      assert.ok(snapshot.authenticated >= 3 * count);
      const history = new DatabaseSync(join(dataDir, "metrics.sqlite"), {
        readOnly: true,
      });
      try {
        const resumed_samples = history
          .prepare(
            "SELECT count(DISTINCT device) n FROM samples WHERE kind='host' AND grain=15000 AND at>=?",
          )
          .get(start).n;
        assert.equal(resumed_samples, count);
        return { ...snapshot, resumed_samples };
      } finally {
        history.close();
      }
    });
  }
  async function renewal(ticket) {
    await step("cold-auth-throttled", async () => {
      await sample("fill");
      const start = performance.now();
      startAgent(ticket);
      await online();
      const snapshot = await sample();
      assert.equal(snapshot.limited, 1);
      // The 30-second window had just opened. Falling through to enrollment
      // or retrying at the default backoff would violate one of these checks.
      assert.ok(performance.now() - start >= 28000);
      assert.equal(snapshot.authenticated, 1);
      assert.equal(snapshot.connected, 1);
      return snapshot;
    });
    await step("live-renewal-throttled", async () => {
      // Let the previous IP windows reset. Cover the first renewal at
      // +50 s, then stay online beyond the original +80 s expiry.
      await sleep(36000);
      const before = await sample("fill");
      await until(
        async () => (await sample()).limited > before.limited,
        21000,
        200,
      );
      const inFlight = await (await command(0))("SUCCEEDED");
      await sleep(33000);
      await online();
      const after = await sample();
      assert.ok(after.authenticated > before.authenticated);
      assert.equal(after.connected, 1);
      assert.equal(after.disconnected, 0);
      return {
        ...after,
        renewal_429: after.limited - before.limited,
        token_ttl_ms: 80000,
        in_flight: inFlight,
      };
    });
  }
  async function network() {
    const s = await terminal();
    let resumes = 0;
    s.ws.on("message", (raw) => {
      if (JSON.parse(raw).type === "terminal.resumed") resumes++;
    });
    const outages = [10000, 450, 1300, 800, 2000];
    for (const [i, ms] of outages.entries()) {
      await step(i ? "flap-" + i : "offline-task", async () => {
        const confirm = i ? null : await command(3);
        cut();
        await sleep(ms);
        const resumedAt = performance.now();
        stopped = false;
        await until(() => resumes === i + 1, 40000);
        s.input("printf '\\136REJOIN" + i + '\\136%s\\136\\n\' "$$"\r');
        await until(() => s.text.includes("^REJOIN" + i + "^" + s.pid + "^"));
        assert.equal(s.closed, null);
        return {
          outage_ms: ms,
          same_shell: true,
          resume_ms: Math.round(performance.now() - resumedAt),
          ...(confirm ? await confirm("SUCCEEDED") : {}),
        };
      });
    }
    await step("past-terminal-grace", async () => {
      cut();
      const lost = performance.now();
      await until(() => s.closed, 72000, 150);
      const outage_ms = Math.round(performance.now() - lost);
      assert.ok(outage_ms >= 59000);
      assert.equal(s.closed.reason, "AGENT_RECONNECT_TIMEOUT");
      assert.equal(readSession(s).reason, s.closed.reason);
      stopped = false;
      await online();
      await until(() => !existsSync("/proc/" + s.pid));
      return { outage_ms, reason: s.closed.reason, retained_pty_gone: true };
    });
  }
  async function restart() {
    await step("agent-graceful", async () => {
      const s = await terminal();
      await stop(agent, "SIGTERM");
      startAgent();
      await online();
      await until(() => s.closed, 30000);
      assert.equal(readSession(s).reason, "AGENT_RESTARTED");
      return { reason: s.closed.reason };
    });
    await step("agent-worker-crash", async () => {
      const confirm = await command(20);
      const children = readFileSync(
        "/proc/" + agent.pid + "/task/" + agent.pid + "/children",
        "utf8",
      )
        .trim()
        .split(/\s+/);
      const worker = children.find(
        (pid) =>
          pid &&
          readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0")[1] ===
            "--worker",
      );
      assert.ok(worker);
      process.kill(Number(worker), "SIGKILL");
      await until(() => !existsSync("/proc/" + worker));
      await online();
      return confirm("UNKNOWN");
    });
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      await step("server-" + signal, async () => {
        const s = await terminal();
        const confirm = await command(3);
        await stop(server, signal);
        port = undefined;
        await startServer();
        await online();
        const record = readSession(s);
        assert.equal(record.status, "INTERRUPTED");
        assert.equal(record.audit_complete, 0);
        assert.equal(
          record.reason,
          signal === "SIGKILL" ? "SERVER_RESTART" : "SERVER_SHUTDOWN",
        );
        return {
          terminal_reason: record.reason,
          ...(await confirm("SUCCEEDED")),
        };
      });
    }
  }
  try {
    execFileSync("bash", ["deploy/dev/generate-tls.sh", tls], {
      stdio: "ignore",
    });
    ca = readFileSync(join(tls, "ca.crt"));
    relay.listen(0, host);
    await once(relay, "listening");
    await startServer();
    const { enrollment_token } = await call("/enrollment-tokens", {
      v: 1,
      ttl_seconds: 600,
    });
    if (selection === "fleet") await fleet(enrollment_token);
    else if (selection === "renewal") await renewal(enrollment_token);
    else {
      startAgent(enrollment_token);
      await online();
      if (selection !== "restart") await network();
      if (selection !== "network") await restart();
    }
    await step("fresh-task", async () => (await command(0))("SUCCEEDED"));
    report.state = "completed";
  } catch (e) {
    report.state = "failed";
    throw e;
  } finally {
    save();
    cut();
    relay.close();
    for (const s of terminals) s.ws.terminate();
    await Promise.all(
      [...agents, server].map(async (child) => {
        try {
          await stop(child, "SIGTERM");
        } catch {
          child?.kill("SIGKILL");
        }
      }),
    );
    rmSync(root, { recursive: true, force: true });
  }
}
