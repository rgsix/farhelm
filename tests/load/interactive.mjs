import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { Latency } from "./report.mjs";

const { WebSocket } = createRequire(
  new URL("../../apps/server/package.json", import.meta.url),
)("ws");

export async function until(read, timeout = 12000, interval = 20) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await sleep(interval);
  } while (Date.now() < end);
  throw Error("timed out waiting for local observation");
}

export async function openTerminal({ call, origin, ca }, device_id, token) {
  const created = await call(
    "/terminal-sessions",
    { v: 1, device_id, cols: 80, rows: 24 },
    "POST",
    token,
  );
  const ws = new WebSocket(
    origin.replace("https:", "wss:") + "/api/v1/terminal/ws",
    { ca, headers: { origin }, handshakeTimeout: 10000 },
  );
  const session = {
    id: created.session_id,
    ws,
    text: "",
    ready: false,
    closed: null,
  };
  ws.on("error", () => {});
  ws.on("message", (raw) => {
    const { type, body } = JSON.parse(raw);
    if (type === "terminal.output")
      session.text = (
        session.text + Buffer.from(body.data, "base64").toString()
      ).slice(-4096);
    if (type === "terminal.ready") session.ready = true;
    if (type === "terminal.closed") session.closed = body;
  });
  const send = (type, body) => ws.send(JSON.stringify({ v: 1, type, body }));
  session.input = (text) =>
    send("terminal.input", { data: Buffer.from(text).toString("base64") });
  try {
    await once(ws, "open");
    send("terminal.attach", { session_id: session.id, ticket: created.ticket });
    await until(() => session.ready);
    return session;
  } catch (e) {
    ws.terminate();
    throw e;
  }
}

async function transfer(ctx, target, round) {
  const { base, root_id } = target,
    { call } = ctx;
  const buf = Buffer.alloc(1024 ** 2 + 67, round % 251);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const obj = { v: 1, root_id, path: "batch-" + round };
  const transfers = base + "/transfers";
  const up = await call(
    transfers,
    { ...obj, direction: "upload", size: buf.length, sha256 },
    "POST",
    undefined,
    { "idempotency-key": randomUUID() },
  );
  const url = transfers + "/" + up.id;
  for (let n = 0; n < 2; n++)
    await call(
      url + "/chunks/" + n,
      buf.subarray(n * 1048576, (n + 1) * 1048576),
      "PUT",
    );
  const commit = { v: 1, sha256 };
  await call(url + "/commit", commit);
  await until(async () => (await call(url)).status === "done", 18000, 125);
  const stat = await call(base + "/stat", obj);
  const down = await call(transfers, {
    ...obj,
    direction: "download",
    version: stat.entry.version,
    size: buf.length,
  });
  const get = transfers + "/" + down.id;
  const received = Buffer.concat([
    await call(get + "/chunks/0"),
    await call(get + "/chunks/1"),
  ]);
  assert.ok(received.equals(buf), "file content mismatch");
  assert.equal((await call(get + "/commit", commit)).status, "done");
  ctx.report.interactive.roundtrips++;
  ctx.report.interactive.verified_bytes += 2 * buf.length;
}

export async function interactive(ctx, ids) {
  const {
    login,
    password,
    server: { store },
    root,
    call,
    cleanup,
    report: r,
    problem,
  } = ctx;
  const metrics = (r.interactive = {
    sessions: 0,
    audited: 0,
    roundtrips: 0,
    verified_bytes: 0,
    peak_sessions: 0,
    health_cycles: 0,
    cancelled_unknown: 0,
  });
  const watch = new Latency();
  const actor = store.db
    .prepare("SELECT id FROM users WHERE username='admin'")
    .get().id;
  const targets = [];
  for (const [i, id] of ids.slice(0, 2).entries()) {
    const path = join(root, "transfer-" + i);
    mkdirSync(path, { mode: 0o700 });
    const base = "/devices/" + id + "/files";
    const actions = ["read", "download", "upload"];
    const folder = await call(
      base + "/settings",
      {
        v: 1,
        revision: 0,
        name: "Load",
        path,
        actions,
        grants: [{ kind: "user", id: actor, actions }],
      },
      "PUT",
    );
    targets.push({ base, root_id: folder.id });
  }
  const disks = ids.slice(0, Math.min(5, Math.ceil(ids.length / 2)));
  for (const id of disks) {
    const base = "/devices/" + id + "/disk";
    const { revision } = await call(base);
    await call(
      base + "/settings",
      { v: 1, revision, interval_hours: 0.25 },
      "PUT",
    );
  }
  const readers = [undefined];
  const width = Math.min(10, ids.length);
  for (let i = 4; i < width; i += 4) {
    const username = "operator" + i;
    store.seedUser({ username, password, role: "admin", deviceScope: "*" });
    readers.push(await login(username));
  }
  const sessions = [];
  cleanup.push(async () => {
    for (const s of sessions) s.ws.terminate();
  });
  async function close() {
    await Promise.all(
      sessions.map(async (s) => {
        s.input("exit\r");
        const status = await until(() => s.closed);
        assert.equal(status.audit_complete, true);
        const recorded = store.db
          .prepare(
            "SELECT data FROM terminal_recordings WHERE session_id=? AND kind='output' ORDER BY seq",
          )
          .all(s.id)
          .map((e) => Buffer.from(JSON.parse(e.data).data, "base64").toString())
          .join("");
        assert.ok(
          s.markers.every((m) => recorded.includes(m)),
          "terminal recording missing output",
        );
        metrics.audited++;
        s.ws.terminate();
      }),
    );
    sessions.length = 0;
  }
  async function cancelRunning() {
    const task = await call(
      "/commands",
      {
        v: 1,
        device_id: ids.at(-1),
        argv: ["/bin/sleep", "20"],
        cwd: "/tmp",
        timeout_ms: 25000,
        max_output_bytes: 1024,
        ttl_seconds: 60,
      },
      "POST",
      undefined,
      { "idempotency-key": randomUUID() },
    );
    const path = "/tasks/" + task.task_id;
    await until(
      async () => (await call(path)).status === "RUNNING",
      10000,
      150,
    );
    await call(path + "/cancel", { v: 1 });
    const result = await until(
      async () => {
        const t = await call(path);
        return t.status === "UNKNOWN" && t;
      },
      12000,
      150,
    );
    assert.match(result.result.reason, /CANCEL/);
    assert.equal(result.result.audit_complete, false);
    metrics.cancelled_unknown++;
  }
  ctx.tick = async (round) => {
    if (round % 90 === 0) {
      if (sessions.length) await close();
      for (let i = 0; i < width; i++) {
        const s = await openTerminal(ctx, ids[i], readers[Math.floor(i / 4)]);
        s.markers = [];
        sessions.push(s);
        metrics.sessions++;
      }
      metrics.peak_sessions = Math.max(metrics.peak_sessions, sessions.length);
    }
    // Make an actual HTTP check fail and recover on every configured target.
    if (round % 90 === 12) {
      ctx.healthDown = true;
      metrics.health_cycles++;
    }
    if (round % 90 === 24) ctx.healthDown = false;
    const jobs = sessions.map((s, i) =>
      watch.measure("echo", async () => {
        const marker = "T" + i + "R" + round;
        const expected = "^" + marker + "^";
        s.markers.push(expected);
        s.input("printf '\\136" + marker + "\\136\\n'\r");
        await until(() => s.text.includes(expected), 8000, 5);
      }),
    );
    if (round % 6 === 0)
      jobs.push(
        ...targets.map((t) =>
          watch.measure("file", () => transfer(ctx, t, round)),
        ),
      );
    if (round % 90 === 1) jobs.push(cancelRunning());
    await Promise.all(jobs);
    metrics.timings = watch.read();
  };
  const verify = ctx.verify;
  ctx.verify = async () => {
    await close();
    await verify();
    const stats = store.db
      .prepare(
        "SELECT COUNT(*) AS opened, COUNT(*) FILTER (WHERE disposition='recovered') AS recovered FROM alerts WHERE kind='health'",
      )
      .get();
    Object.assign(metrics, stats);
    metrics.scheduled_disks = store.db
      .prepare(
        "SELECT COUNT(DISTINCT device_id) n FROM audit WHERE action='device.disk_collected' AND at>=? AND device_id IN (SELECT value FROM json_each(?))",
      )
      .get(r.measured_at, JSON.stringify(disks)).n;
    if (metrics.timings?.echo.p95 > 150)
      problem("terminal echo P95 above target");
    if (r.elapsed >= 3600) {
      if (
        metrics.health_cycles < 4 ||
        stats.opened !== metrics.health_cycles * r.checks ||
        stats.recovered !== stats.opened
      )
        problem("health recovery mismatch");
      if (metrics.scheduled_disks !== disks.length)
        problem("disk schedule incomplete");
    }
  };
}
