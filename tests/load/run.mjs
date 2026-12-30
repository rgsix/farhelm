import { monitorEventLoopDelay } from "node:perf_hooks";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request, Agent } from "node:https";
import { tmpdir, availableParallelism } from "node:os";
import { resolve, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildServer } from "../../apps/server/dist/server.js";
import { Latency, save } from "./report.mjs";
import { realAgents } from "./agents.mjs";

const scenarios = {
  smoke: [10, 10, 1],
  baseline: [1, 3600, 1],
  devices: [500, 120, 5],
  matrix: [500, 3600, 20, 10],
  alerts: [500, 120, 5],
  metrics: [500, 120, 5],
  reconnect: [50, 180, 1],
  mixed: [10, 3600, 5, 60],
  soak: [50, 3600, 5, 60],
  protocol: [500, 3600, 5, 60],
};
const scenario = process.argv[2] ?? "smoke";
if (!Object.hasOwn(scenarios, scenario)) throw Error("unknown scenario");
const real = ["baseline", "mixed", "soak"].includes(scenario);
const options = {};
for (const arg of process.argv.slice(3)) {
  const m = arg.match(
    /^--(count|duration|warmup|observers|dense|synchronized|rounds|interactive|systemd)=(\d+)$/,
  );
  if (!m) throw Error("invalid load option");
  options[m[1]] = Number(m[2]);
}
if (
  (options.interactive &&
    (scenario !== "mixed" || options.interactive !== 1)) ||
  (options.systemd &&
    (!options.interactive || options.systemd !== 1 || options.count === 1)) ||
  (options.dense ?? 0) > 1 ||
  (options.synchronized ?? 0) > 1 ||
  options.rounds === 0 ||
  options.rounds > 600
)
  throw Error("invalid fixture option");
const [count, duration, observers, warmup] = [
  "count",
  "duration",
  "observers",
  "warmup",
].map((key, i) => {
  const value = options[key] ?? scenarios[scenario][i] ?? (real ? 30 : 1);
  if (
    !Number.isInteger(value) ||
    value < (i === 3 ? 0 : 1) ||
    value > [real ? 50 : 500, 86400, 20, 600][i]
  )
    throw Error("out of range " + key);
  return value;
});
const matrix = scenario === "matrix";
if (matrix) {
  if (observers !== 20 || duration < 72 || options.dense === 0)
    throw Error(
      "matrix requires 20 readers, a dense dataset and at least 72 seconds",
    );
  options.dense = 1;
}
const root = mkdtempSync(join(tmpdir(), "fh-load-")),
  tls = join(root, "tls"),
  dataDir = join(root, "data"),
  password = randomUUID();
// A zero client timeout prevents Node from applying the server's shorter
// Keep-Alive hint. Retire idle sockets before the 10 s server deadline.
// Requests retain their separate 15 s abort signal and are never replayed.
const agent = new Agent({ keepAlive: true, maxSockets: 40, timeout: 15000 });
const latency = new Latency(),
  cleanup = [];
const start = new Date().toISOString();
const path = resolve(
  ".test-output/load",
  scenario + "-" + start.replaceAll(":", "-"),
);
const read = (file) => {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
};
function revision() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}
const report = {
  scenario,
  count,
  duration,
  observers,
  warmup,
  elapsed: 0,
  start,
  state: "starting",
  note: "HTTPS 回环，服务端和观察者共用 Node 进程。",
  runtime: [
    process.platform,
    process.arch,
    process.version,
    process.versions.sqlite,
  ].join(" "),
  version: JSON.parse(read("apps/server/package.json")).version,
  revision: process.env.FLEET_LOAD_REVISION || revision(),
  cores_available: availableParallelism(),
  cpu_limit: read("/sys/fs/cgroup/cpu.max"),
  memory_limit: read("/sys/fs/cgroup/memory.max"),
  seed: 38,
  http: {},
  problems: [],
};
let done = false,
  server,
  auth,
  origin,
  ca,
  lastLogin;
const stop = () => done;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    done = true;
  });
const problem = (p) => {
  if (!report.problems.includes(p) && report.problems.length < 32)
    report.problems.push(p);
};
function raw(
  route,
  payload,
  method = payload ? "POST" : "GET",
  token = auth,
  extra = {},
) {
  return new Promise((resolve, reject) => {
    const req = request(
      origin + route,
      {
        method,
        agent,
        ca,
        headers: {
          ...(token ? { authorization: "Bearer " + token } : {}),
          ...(payload
            ? {
                "content-type": Buffer.isBuffer(payload)
                  ? "application/octet-stream"
                  : "application/json",
              }
            : {}),
          ...extra,
        },
        signal: AbortSignal.timeout(15000),
      },
      (res) => {
        const chunks = [];
        res.on("data", (b) => chunks.push(b));
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode !== 200) {
            // Store only known error identifiers. Never record arbitrary response
            // bodies, routes or device-specific details in shared load reports.
            let serviceError;
            if (res.statusCode === 409) {
              try {
                const code = JSON.parse(Buffer.concat(chunks).toString()).error;
                if (
                  [
                    "SERVICE_LOG_UNAVAILABLE",
                    "SERVICE_CURSOR_EXPIRED",
                    "SERVICE_READ_FAILED",
                    "SERVICE_LOG_DENIED",
                    "SERVICE_BUSY",
                    "SERVICE_CHANGED",
                    "SERVICE_PROTECTED",
                    "AGENT_OFFLINE",
                    "DEVICE_OFFLINE",
                  ].includes(code)
                )
                  serviceError = code;
              } catch {
                // Keep the HTTP status even for non-JSON responses.
              }
            }
            return reject(
              Object.assign(Error("HTTP " + res.statusCode), {
                status: res.statusCode,
                serviceError,
                retryAfter: Number(res.headers["retry-after"]),
              }),
            );
          }
          try {
            const body = Buffer.concat(chunks);
            resolve(
              res.headers["content-type"]?.includes("octet-stream")
                ? body
                : JSON.parse(body.toString()),
            );
          } catch {
            reject(Error("invalid JSON response"));
          }
        });
      },
    );
    req.on("error", reject);
    req.end(
      Buffer.isBuffer(payload)
        ? payload
        : payload
          ? JSON.stringify(payload)
          : undefined,
    );
  });
}
const call = (path, ...args) => raw("/api/v1" + path, ...args);
const login = async (username = "admin") =>
  (await call("/login", { username, password }, "POST", null)).access_token;
let last = 0,
  writes = 0;
const record = () => {
  report.http = latency.read();
  save(path, report);
};
console.log(path + ".json");
try {
  execFileSync("bash", ["deploy/dev/generate-tls.sh", tls], {
    stdio: "ignore",
  });
  ca = readFileSync(join(tls, "ca.crt"));
  server = await buildServer({
    dataDir,
    tlsCert: join(tls, "server.crt"),
    tlsKey: join(tls, "server.key"),
    adminUsername: "admin",
    adminPassword: password,
  });
  await server.app.listen({ host: "127.0.0.1", port: 0 });
  origin = "https://127.0.0.1:" + server.app.server.address().port;
  auth = await login();
  lastLogin = Date.now();
  const db = server.store.db;
  db.function("load_seen", () => {
    writes++;
    return 0;
  });
  db.exec(
    "CREATE TEMP TRIGGER load_beat AFTER UPDATE OF last_seen ON devices BEGIN SELECT load_seen(); END",
  );
  const ctx = {
    root,
    tls,
    origin,
    ca,
    dataDir,
    report,
    call,
    raw,
    login,
    password,
    server,
    cleanup,
    stop,
    options,
    record,
    problem,
  };
  record();
  if (scenario === "metrics") await (await import("./replay.mjs")).replay(ctx);
  const ids = await (real
    ? realAgents(ctx)
    : ["protocol", "reconnect"].includes(scenario)
      ? (await import("./protocol.mjs")).connect(ctx)
      : (await import("./fixtures.mjs")).prepare(ctx));
  if (!ids.length) throw Error("empty device set");
  report.state = "warming";
  record();
  for (let i = 0; i < warmup && !done; i++) await sleep(1000);
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const startCpu = process.cpuUsage(),
    begin = performance.now(),
    firstWrites = writes;
  report.measured_at = Date.now();
  const base = { ...server.store.activity };
  const tasks = [];
  report.state = "running";
  const stages = matrix
    ? [1, 5, 10, 20].map((readers) => ({
        readers,
        stats: new Latency(),
        rounds: 0,
      }))
    : [];
  let stage;
  let round = 0;
  const measure = (key, fn) =>
    latency
      .measure(key, stage ? () => stage.stats.measure(key, fn) : fn)
      .catch((e) => {
        problem(key + " " + (e.status || e.code || e.name));
      });
  const observer = async (i) => {
    const id = ids[(i * 17 + round * 31 + 38) % ids.length],
      route = "/devices/" + id;
    const page = 1 + ((i + round) % Math.ceil(ids.length / 50));
    const jobs = [
      ["page", "/devices?page=" + page + "&limit=50"],
      ["detail", route],
      ["day", route + "/metrics/history?range=24h&metrics=cpu_percent"],
      ["week", route + "/metrics/history?range=7d&metrics=cpu_percent"],
      ["overview", "/alerts/overview?range=7d"],
      ["alerts", "/alerts?limit=50&fresh=0"],
      ["inbox", "/notifications"],
    ];
    // Each matrix wave has exactly one concurrent request per observer.
    // Rotate all endpoints through each account, including scope checks.
    if (matrix) {
      const slot = (round + i) % (jobs.length + 2);
      if (slot >= jobs.length) {
        const kind = slot === jobs.length ? "user" : "token";
        return measure("restricted_" + kind, () => ctx.restricted(kind));
      }
      jobs.splice(0, jobs.length, jobs[slot]);
    }
    for (const [key, url] of jobs) {
      if (scenario === "baseline" && key !== "page") continue;
      await measure(key, async () => {
        const res = await call(
          url,
          undefined,
          "GET",
          i && matrix ? ctx.readers[i - 1] : auth,
        );
        if (key === "page" && res.page.total !== ids.length)
          throw Object.assign(Error("page total"), { code: "PAGE_TOTAL" });
        if (key === "detail" && res.id !== id) throw Error("wrong device");
        if (key === "week" && report.history_rows && !res.series.length)
          throw Error("empty history");
      });
    }
    if (!matrix && ctx.restricted) await measure("restricted", ctx.restricted);
  };
  function sample() {
    report.elapsed = Math.round(performance.now() - begin) / 1000;
    const cpu = process.cpuUsage(startCpu);
    report.cores =
      Math.round(
        (cpu.user + cpu.system) / Math.max(0.001, report.elapsed) / 1000,
      ) / 1000;
    report.peak_rss = Math.max(report.peak_rss ?? 0, process.memoryUsage.rss());
    report.last_seen_writes = writes - firstWrites;
    const a = server.store.activity;
    if (a)
      report.activity = Object.fromEntries(
        Object.keys(a).map((k) => [k, a[k] - base[k]]),
      );
    report.loop_p99_ms = Math.round(loop.percentile(99) / 10000) / 100;
    if (matrix)
      report.matrix = stages.map(({ readers, stats, rounds }) => ({
        readers,
        rounds,
        http: stats.read(),
      }));
    ctx.observe?.();
  }
  sample();
  while (!done && performance.now() - begin < duration * 1000) {
    const now = performance.now();
    if (Date.now() - lastLogin > 6 * 3600000) {
      auth = await login();
      lastLogin = Date.now();
    }
    if (matrix) {
      stage =
        stages[
          Math.min(3, Math.floor((4 * (now - begin)) / (duration * 1000)))
        ];
      stage.rounds++;
    }
    const work = Array.from({ length: stage?.readers ?? observers }, (_, i) =>
      observer(i),
    );
    if (ctx.tick) work.push(ctx.tick(round));
    try {
      await Promise.all(work);
    } catch (error) {
      // Finish in-flight observers before teardown can reset their sockets.
      await Promise.allSettled(work);
      sample();
      throw error;
    }
    if (real && scenario !== "baseline" && round % 6 === 0) {
      const result = await measure("command", () =>
        call(
          "/commands",
          {
            v: 1,
            device_id: ids[(round / 6) % ids.length],
            argv: ["/bin/true"],
            cwd: "/tmp",
            timeout_ms: 5000,
            max_output_bytes: 1024,
            ttl_seconds: 60,
          },
          "POST",
          auth,
          { "idempotency-key": randomUUID() },
        ),
      );
      if (result) tasks.push(result.task_id);
    }

    round++;
    const interval = matrix
      ? 2000
      : Math.max(
          real || scenario === "protocol" ? 10000 : 1000,
          observers * 1000,
        );
    if (now - last >= 10000 || round === 1) {
      sample();
      if (server.store.activity) {
        const p = await call("/settings/platform-status");
        report.online = p.devices.online;
        if ((real || report.protocol) && report.online !== count)
          problem("online below target");
        report.storage = p.storage;
        report.history = p.history;
        report.loop_peak_p99_ms = Math.max(
          report.loop_peak_p99_ms || 0,
          p.latest?.loop_p99_ms ?? 0,
        );
        if (p.history.expired)
          report.expired_checks = (report.expired_checks || 0) + 1;
      }
      record();
      last = now;
    }
    const end = Math.min(begin + duration * 1000, now + interval);
    while (!done && performance.now() < end)
      await sleep(Math.min(1000, Math.max(1, end - performance.now())));
  }
  sample();
  loop.disable();
  if (report.loop_p99_ms > 100) problem("event loop P99 above target");
  if (tasks.length) {
    const status = db.prepare("SELECT status FROM tasks WHERE id=?");
    for (
      let n = 0;
      n < 20 &&
      tasks.some((t) => status.get(t).status !== "SUCCEEDED") &&
      !done;
      n++
    )
      await sleep(250);
    report.tasks = tasks.length;
    report.succeeded = tasks.filter(
      (t) => status.get(t).status === "SUCCEEDED",
    ).length;
    if (report.tasks !== report.succeeded)
      problem("unfinished or failed tasks");
  }
  if (server.store.activity) {
    const p = await call("/settings/platform-status");
    report.history = p.history;
    report.storage = p.storage;
    report.online = p.devices.online;
    if (p.alerts.degraded || p.history.state === "degraded")
      problem("storage or alert processing degraded");
    if (p.history.dropped || p.history.unconfirmed)
      problem("history loss or unknown result");
    if (
      (real || report.protocol) &&
      (p.devices.online !== count || report.activity.disconnected)
    )
      problem("agent connection interrupted");
  }
  if ((real || report.protocol) && report.activity) {
    if (
      ["soak", "mixed"].includes(scenario) &&
      (report.cores > 0.5 || report.peak_rss > 512 * 1024 ** 2)
    )
      problem("platform resource budget");
    report.agent_control_bytes_per_sec =
      (report.activity.agent_bytes_in + report.activity.agent_bytes_out) /
      count /
      Math.max(1, report.elapsed);
    report.host_samples_expected = Math.floor(report.elapsed / 15) * count;
    if (
      report.activity.host_samples <
      report.host_samples_expected * (report.protocol ? 0.995 : 0.999)
    )
      problem("insufficient host samples");
    if (
      report.protocol &&
      (report.cores > 2 || report.peak_rss > 2 * 1024 ** 3)
    )
      problem("protocol resource budget");
    if (report.activity.terminal_incomplete || report.activity.alert_failures)
      problem("audit or alert failure");
  }
  await ctx.verify?.();
  for (const { readers, http } of report.matrix ?? []) {
    if (Object.keys(http).length !== 9)
      problem(readers + " readers missing requests");
    for (const [key, h] of Object.entries(http))
      if (h.target && h.p95 > h.target)
        problem(readers + " readers " + key + " P95 above target");
  }
  for (const [name, h] of Object.entries(latency.read()))
    if (h.target && h.p95 > h.target) problem(name + " P95 above target");
  report.state = done
    ? "interrupted"
    : report.problems.length
      ? "issues"
      : "completed";
  if (report.state !== "completed") process.exitCode = 1;
} catch (e) {
  report.state = "failed";
  problem(
    e.status
      ? ["HTTP", e.status, e.serviceError].filter(Boolean).join(" ")
      : (e.code ?? e.name),
  );
  process.exitCode = 1;
  console.error(
    e.name,
    e.status ?? "",
    e.stack?.split("\n").slice(1, 4).join("\n"),
  );
} finally {
  try {
    try {
      record();
    } finally {
      for (const fn of cleanup.reverse()) await fn();
    }
  } finally {
    agent.destroy();
    await server?.app.close();
    rmSync(root, { recursive: true, force: true });
  }
  console.log(report.state, report.elapsed, report.problems);
}
