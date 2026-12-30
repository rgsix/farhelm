import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { historyWindow } from "./day.mjs";

export async function realAgents(ctx) {
  const { report: r, call, root, origin, tls, cleanup, stop } = ctx;
  if (process.platform !== "linux" || process.getuid() === 0)
    throw Error("non-root Linux required");
  const binary = resolve(
    process.env.FLEET_AGENT_BIN || "agent/target/release/farhelm-agent",
  );
  r.binary = JSON.parse(
    execFileSync(binary, ["--build-info"], { encoding: "utf8" }),
  ).version;
  const children = [],
    fixture = createServer((req, res) => {
      res.writeHead(
        ctx.healthDown && ["/1", "/2"].includes(req.url) ? 503 : 200,
      );
      res.end("ok");
    });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const url = "http://127.0.0.1:" + fixture.address().port + "/";
  cleanup.push(async () => {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode || !child.pid) return;
        const ended = once(child, "exit");
        child.kill("SIGTERM");
        const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
        try {
          await ended;
        } finally {
          clearTimeout(kill);
        }
      }),
    );
    fixture.closeAllConnections();
    fixture.close();
  });
  const issue = async (i) => {
    const { enrollment_token } = await call("/enrollment-tokens", {
      v: 1,
      ttl_seconds: 600,
    });
    const child = spawn(binary, [], {
      stdio: "ignore",
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TOKIO_WORKER_THREADS: "2",
        FLEET_DEVICE_NAME: "bench-" + i,
        FLEET_ENROLLMENT_TOKEN: enrollment_token,
        FLEET_SERVER_URL: origin,
        FLEET_CA_CERT: join(tls, "ca.crt"),
        FLEET_STATE_DIR: join(root, "agent-" + i),
      },
    });
    child.on("error", () => {
      r.agent_error = true;
    });
    children.push(child);
  };
  for (let i = 0; i < r.count && !stop(); i++) {
    await issue(i);
    await sleep(50);
  }
  const deadline = Date.now() + 240000;
  let online = [];
  while (!stop() && Date.now() < deadline) {
    if (
      children.some((c) => c.exitCode !== null || c.signalCode) ||
      r.agent_error
    )
      throw Error("agent exited during startup");
    online = (await call("/devices")).devices.filter((d) => d.control_online);
    if (online.length === r.count) break;
    await sleep(500);
  }
  if (online.length !== r.count)
    throw Error("online " + online.length + "/" + r.count);
  const ids = online
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((d) => d.id);
  r.agents = [...new Set(online.map((d) => d.agent_version))];
  r.checks = 0;
  r.probes = 0;
  if (r.scenario !== "baseline") {
    for (const [i, id] of ids.entries()) {
      const path = "/devices/" + id;
      if (i < Math.ceil(r.count / 2)) {
        await call(
          path + "/health-checks",
          {
            v: 1,
            revision: 0,
            checks: [1, 2].map((n) => ({
              id: randomUUID(),
              name: "check " + n,
              enabled: true,
              interval_secs: 60,
              timeout_ms: 3000,
              failure_threshold: 1,
              probe: {
                kind: "http",
                url: url + n,
                expected_status: 200,
                body_contains: "",
              },
            })),
          },
          "PUT",
        );
        r.checks += 2;
      }
      if (i < Math.ceil(r.count * 0.4)) {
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
              targets: [url + "a", url + "b"],
            },
          },
          "PUT",
        );
        r.probes += 2;
      }
    }
  }
  const hz = Number(execFileSync("getconf", ["CLK_TCK"]));
  function sample() {
    let ticks = 0,
      max = 0,
      total = 0;
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode)
        throw Error("agent exited");
      // Each installed Agent comprises the supervisor and its direct worker.
      const pids = [
        child.pid,
        ...readFileSync(
          "/proc/" + child.pid + "/task/" + child.pid + "/children",
          "utf8",
        )
          .trim()
          .split(/\s+/)
          .filter(Boolean),
      ];
      let rss = 0;
      for (const pid of pids) {
        const stat = readFileSync("/proc/" + pid + "/stat", "utf8").split(" ");
        rss +=
          Number(
            readFileSync("/proc/" + pid + "/status", "utf8").match(
              /VmRSS:\s+(\d+)/,
            )?.[1],
          ) * 1024;
        ticks += Number(stat[13]) + Number(stat[14]);
      }
      max = Math.max(max, rss);
      total += rss;
    }
    return { ticks, max, total };
  }
  let first;
  ctx.observe = () => {
    const current = sample();
    first ??= current;
    r.agent_peak_rss = Math.max(r.agent_peak_rss || 0, current.max);
    r.agent_mean_rss = Math.round(current.total / children.length);
    r.agent_mean_cores =
      (current.ticks - first.ticks) / hz / Math.max(1, r.elapsed) / r.count;
  };
  ctx.verify = () => verifyCoverage(ctx, ids, 0.999);
  if (ctx.options.interactive)
    await (await import("./interactive.mjs")).interactive(ctx, ids);
  if (ctx.options.systemd)
    await (await import("./systemd.mjs")).monitorService(ctx, ids.at(-1));
  return ids;
}

export function verifyCoverage(ctx, ids, threshold) {
  const r = ctx.report;
  // Only count whole, closed minutes. One valid CPU observation per quarter minute.
  const from = Math.ceil(r.measured_at / 60000) * 60000,
    to = Math.floor((r.measured_at + r.elapsed * 1000 - 5000) / 60000) * 60000;
  if (to <= from) return;
  const db = new DatabaseSync(join(ctx.dataDir, "metrics.sqlite"), {
    readOnly: true,
  });
  try {
    const samples = db.prepare(
      "SELECT COALESCE(SUM(json_extract(payload,'$.cpu_percent[7]')),0) n FROM samples WHERE device=? AND kind='host' AND entity='' AND grain=60000 AND at>=? AND at<?",
    );
    const expected = (to - from) / 15000,
      received = ids.map((id) => Number(samples.get(id, from, to).n));
    const valid = received.reduce((sum, n) => sum + Math.min(n, expected), 0);
    r.cpu_coverage = {
      from,
      to,
      expected: expected * ids.length,
      received: valid,
      ratio: valid / (expected * ids.length),
      min_device: Math.min(...received),
      short_devices: received.filter((n) => n < expected).length,
    };
    if (r.cpu_coverage.ratio < threshold)
      ctx.problem("CPU coverage below target");
    if (r.elapsed >= 3600)
      r.history_window = historyWindow(db, r.measured_at, r.elapsed);
  } finally {
    db.close();
  }
}
