import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { buildServer } from "../src/server.js";
import { canonical, hash, token } from "../src/util.js";
import { rolePermissions } from "../src/permissions.js";
import {
  containerId,
  DockerSession,
  projectDocker,
} from "../src/docker-session.js";
import { HostConfigSession, projectHostConfig } from "../src/host-config.js";
import { validateDockerOutcome } from "../src/docker.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";

const hostPath = "/devices/device/host-config";
const snapshot = JSON.parse(
  readFileSync(
    new URL(
      "../../../contracts/v1/fixtures/valid/host-config-result.json",
      import.meta.url,
    ),
    "utf8",
  ),
).body.data;
const daemon = JSON.parse(
  readFileSync(
    new URL(
      "../../../contracts/v1/fixtures/valid/docker-config-result.json",
      import.meta.url,
    ),
    "utf8",
  ),
).body.data;
const base = "/devices/device/docker/",
  actions = base + "containers/api/actions";
const row = {
  id: "abc123",
  name: "api",
  image: "example:v1",
  state: "running",
  status: "Up",
  created_at: 1000,
  ports: ["80/tcp"],
  compose_project: "demo",
  compose_service: "web",
  managed: true,
  health: "healthy",
};
const responses: Record<string, any> = {
  environment: {
    status: "available",
    socket_mode: "rootless",
    engine_version: "28",
    api_version: "1.48",
    compose_version: null,
    stacks_dir: "/srv/compose",
    container_count: 2,
    running_count: 1,
    image_count: 3,
  },
  containers: {
    items: [
      row,
      {
        ...row,
        id: "def456",
        name: "db",
        state: "exited",
        compose_project: "other",
      },
    ],
  },
  detail: {
    ...row,
    mounts: [
      { type: "volume", source: "data", destination: "/data", rw: true },
    ],
    networks: ["bridge"],
    restart_policy: "always",
    started_at: "2026-01-01T00:00:00.000000000Z",
    env: [
      "MODE=dev",
      "PUBLIC_URL=https://example.com/?email=ops@example.com",
      "db_PASSWORD=hidden",
      "MYSQL_PWD=hidden",
      "DATABASE_URL=postgres://app:hidden@db:5432/prod",
      "REDIS_URL=redis://:hidden@redis:6379/0",
      "CUSTOM_URI=https://user:hidden@internal.local/v1",
      "CUSTOM_CONN=host=db;password=hidden",
      "CUSTOM_HEADER=Bearer hidden",
      "CUSTOM_PEM=-----BEGIN PRIVATE KEY-----hidden",
      "AppToken=hidden",
      "KEY=hidden",
      "pass=hidden",
      "CREDENTIAL=hidden",
      "Authorization=hidden",
      "private=hidden",
      "cookie=hidden",
      "dsn=hidden",
      "secret=hidden",
    ],
  },
  logs: { text: "line1\nline2\n", truncated: false },
  images: {
    items: [
      {
        id: "sha256:abc",
        repo_tags: ["example:v1"],
        size: 234,
        created_at: 1000,
        containers: 1,
      },
    ],
  },
  networks: {
    items: [
      {
        id: "net",
        name: "bridge",
        driver: "bridge",
        scope: "local",
        internal: false,
        subnets: ["172.16.0.0/16"],
        container_count: 1,
      },
    ],
  },
  volumes: {
    items: [
      {
        name: "data",
        driver: "local",
        mountpoint: "/data",
        created_at: null,
        scope: "local",
      },
    ],
  },
};
async function until(check: () => unknown) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await sleep(20);
  }
  assert.fail("timed out waiting for control connection");
}
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "farhelm-docker-")),
    tls = join(root, "tls"),
    password = "docker-test-password1";
  execFileSync(
    "bash",
    [
      fileURLToPath(
        new URL("../../../deploy/dev/generate-tls.sh", import.meta.url),
      ),
      tls,
    ],
    { stdio: "ignore" },
  );
  const config = {
    dataDir: join(root, "data"),
    tlsCert: join(tls, "server.crt"),
    tlsKey: join(tls, "server.key"),
    adminUsername: "admin",
    adminPassword: password,
    testMode: true,
  };
  let s = await buildServer(config);
  const agents: WebSocket[] = [];
  t.after(async () => {
    for (const a of agents) a.terminate();
    await s.app.close();
    rmSync(root, { recursive: true, force: true });
  });
  await s.app.listen({ host: "127.0.0.1", port: 0 });
  const { db } = s.store,
    access = token();
  db.exec(
    "INSERT INTO devices(id,public_key,name,created_at) VALUES('device','key','dev',1)",
  );
  db.prepare(
    "INSERT INTO device_tokens(token_hash,device_id,expires_at,scope) VALUES(?,'device',?,'agent-control-output')",
  ).run(hash(access), Date.now() + 120000);
  let admin = "";
  async function api(path: string, body?: object, key?: string, auth = admin) {
    const r = await s.app.inject({
      method: body ? "POST" : "GET",
      url: "/api/v1" + path,
      payload: body,
      headers: {
        ...(auth ? { authorization: "Bearer " + auth } : {}),
        ...(key ? { "idempotency-key": key } : {}),
      },
    });
    if (path.startsWith(base) || path.startsWith(hostPath))
      assert.equal(r.headers["cache-control"], "no-store");
    return { status: r.statusCode, body: r.json() };
  }
  const login = async (username: string) =>
    (await api("/login", { username, password }, undefined, "")).body
      .access_token;
  admin = await login("admin");
  const queries: any[] = [],
    assignments: any[] = [],
    acks: any[] = [];
  async function connect(
    read = true,
    manage = true,
    config: { host?: object; docker?: object; invalid?: boolean } = {},
  ) {
    const agent = new WebSocket(
      "wss://localhost:" + (s.app.server.address() as any).port + "/agent/ws",
      {
        ca: readFileSync(join(tls, "ca.crt")),
        headers: {
          authorization: "Bearer " + access,
          ...(config.host ? { "x-farhelm-host-config": "v1" } : {}),
          ...(config.docker ? { "x-farhelm-docker-config": "v1" } : {}),
          ...(read ? { "x-farhelm-docker-read": "v1" } : {}),
          ...(manage ? { "x-farhelm-docker-manage": "v1" } : {}),
        },
      },
    );
    agents.push(agent);
    const send = (type: string, body: object) =>
      agent.send(JSON.stringify({ v: 1, type, body }));
    agent.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()),
        { type, body } = frame;
      if (type === "server.host_config.read") {
        assertValid("host-config-envelope", frame);
        queries.push({ kind: "host_config" });
        const result = { request_id: body.request_id, data: config.host };
        if (!config.invalid)
          assertValid("host-config-envelope", {
            v: 1,
            type: "agent.host_config.result",
            body: result,
          });
        send("agent.host_config.result", result);
      } else if (type === "agent.docker.query") {
        assertValid("docker-query", frame);
        queries.push(body.query);
        const result = {
          request_id: body.request_id,
          data:
            body.query.kind === "daemon_config"
              ? config.docker
              : responses[body.query.kind],
        };
        if (!config.invalid)
          assertValid("docker-result", {
            v: 1,
            type: "agent.docker.result",
            body: result,
          });
        send("agent.docker.result", result);
      } else if (type === "task.assign") {
        assertValid("task", body);
        assignments.push(body);
      } else if (type === "event.ack") acks.push(body);
      else if (type === "error") assert.fail(JSON.stringify(body));
    });
    await once(agent, "open");
    send("agent.hello", { agent_version: "test", capabilities: [] });
    await until(
      async () => (await api("/devices")).body.devices[0].control_online,
    );
    return { agent, send };
  }
  return {
    api,
    connect,
    queries,
    assignments,
    acks,
    store: s.store,
    async restart() {
      for (const agent of agents) agent.terminate();
      await s.app.close();
      s = await buildServer(config);
      await s.app.listen({ host: "127.0.0.1", port: 0 });
    },
    login,
    password,
  };
}

test("Docker permissions are opt-in, scoped, and independently negotiated", async (t) => {
  for (const role of ["admin", "business", "ops", "auditor"] as const)
    assert.deepEqual(
      rolePermissions(role).filter((p) => p.startsWith("docker.")),
      role === "admin" ? ["docker.read", "docker.manage"] : [],
    );
  const { api, connect, store, login, password } = await fixture(t);
  const path = base + "environment",
    op = { v: 1, operation: "start" };
  assert.equal((await api(path, undefined, undefined, "")).status, 401);
  const operator = store.seedUser({
    username: "operator",
    password,
    role: "ops",
    deviceScope: ["device"],
  });
  const auth = await login("operator");
  assert.equal((await api(path, undefined, undefined, auth)).status, 403);
  assert.equal((await api(actions, op, "key", auth)).status, 403);
  const role = (
    await api("/roles", {
      v: 1,
      name: "docker-reader",
      description: "",
      permissions: ["devices.read", "docker.read"],
    })
  ).body.role;
  store.db
    .prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)")
    .run(operator.id, role.id);
  assert.equal(
    (
      await api(
        "/devices/elsewhere/docker/environment",
        undefined,
        undefined,
        auth,
      )
    ).body.error,
    "DEVICE_SCOPE_DENIED",
  );
  assert.equal((await api(path)).body.error, "AGENT_OFFLINE");
  await connect(false, false);
  assert.equal((await api(path)).body.error, "DOCKER_AGENT_UPDATE_REQUIRED");
  await connect(true, false);
  assert.equal((await api(path, undefined, undefined, auth)).status, 200);
  assert.equal((await api(actions, op, "key", auth)).status, 403);
  assert.equal(
    (await api(actions, op, "key")).body.error,
    "DOCKER_AGENT_UPDATE_REQUIRED",
  );
});
test("Docker environment accepts missing, nullable and bounded stack paths", () => {
  const legacy = {
    status: "not_installed",
    socket_mode: null,
    engine_version: null,
    api_version: null,
    compose_version: null,
  };
  assert.deepEqual(projectDocker("environment", legacy), legacy);
  for (const stacks_dir of [null, "/srv/compose", "x".repeat(4096)]) {
    const data = { ...legacy, stacks_dir };
    assert.deepEqual(projectDocker("environment", data), data);
  }
  for (const stacks_dir of ["", 1, "x".repeat(4097)]) {
    assert.throws(() =>
      projectDocker("environment", { ...legacy, stacks_dir }),
    );
  }
});

test("Docker reads filter and re-mask, bound log parameters and never audit output", async (t) => {
  const { api, connect, queries } = await fixture(t);
  await connect();
  for (const [path, kind] of Object.entries({
    environment: "environment",
    "containers?q=EXAMPLE&state=running&project=demo": "containers",
    "containers/api": "detail",
    "containers/api/logs": "logs",
    images: "images",
    networks: "networks",
    volumes: "volumes",
  })) {
    const r = await api(base + path);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assertValid("docker-response", r.body);
    assert.equal(queries.at(-1).kind, kind);
    if (kind === "detail") {
      assert.equal(r.body.env[0], "MODE=dev");
      assert.equal(
        r.body.env[1],
        "PUBLIC_URL=https://example.com/?email=ops@example.com",
      );
      for (const bad of [
        "mixed_SeCrEt=plain",
        "MYSQL_PWD=plain",
        "DATABASE_URL=postgres://app:plain@db:5432/prod",
        "CUSTOM=https://user:plain@internal.local",
      ])
        assert.throws(() =>
          assertValid("docker-response", {
            ...r.body,
            env: [bad],
          }),
        );
      assert.ok(
        r.body.env.slice(2).every((s: string) => s.endsWith("=******")),
      );
      assert.ok(!JSON.stringify(r.body).includes("hidden"));
      assert.equal(r.body.started_at, Date.UTC(2026, 0, 1));
    } else
      assert.deepEqual(r.body, {
        v: 1,
        device_id: "device",
        ...(kind === "containers" ? { items: [row] } : responses[kind]),
      });
  }
  assert.deepEqual(queries[3], {
    kind: "logs",
    container_id: "api",
    tail: 200,
    timestamps: false,
  });
  const path = base + "containers/api/logs?";
  await api(path + "tail=2000&since=123&timestamps=true");
  assert.deepEqual(queries.at(-1), {
    kind: "logs",
    container_id: "api",
    tail: 2000,
    since: 123,
    timestamps: true,
  });
  for (const q of [
    "tail=0",
    "tail=2001",
    "tail=1.2",
    "since=-1",
    "timestamps=1",
    "follow=true",
  ])
    assert.equal((await api(path + q)).status, 400);
  assert.equal(queries.length, 8);
  const audit = (await api("/audit?action=docker.read")).body;
  assertValid("audit-response", audit);
  assert.equal(audit.audit.length, 8);
  assert.doesNotMatch(JSON.stringify(audit), /hidden|line1|MODE=dev/);
});
test("Docker mutations commit before send, deduplicate and reconcile ordered late receipts after disconnect", async (t) => {
  const { api, connect, store, assignments, acks } = await fixture(t);
  const { agent } = await connect(),
    op = { v: 1, operation: "remove" };
  assert.equal((await api(actions, op)).status, 400);
  for (const body of [
    { ...op, force: 1 },
    { ...op, operation: "stop", force: true },
    { ...op, operation: "exec" },
    { ...op, v: 2 },
    { ...op, vv: 1 },
  ])
    assert.equal((await api(actions, body, "key")).status, 400);
  store.db.exec(
    "CREATE TRIGGER reject_docker BEFORE INSERT ON audit WHEN NEW.action='docker.requested' BEGIN SELECT RAISE(ABORT,'audit failure'); END",
  );
  assert.equal((await api(actions, op, "key")).status, 500);
  assert.equal(store.db.prepare("SELECT count(*) n FROM tasks").get()?.n, 0);
  store.db.exec("DROP TRIGGER reject_docker");
  const first = await api(actions, op, "key"),
    id = first.body.task_id;
  assert.equal(first.status, 200);
  await until(() => assignments.length);
  assert.deepEqual(
    (await api(actions, { ...op, force: false }, "key")).body,
    first.body,
  );
  assert.equal(
    (await api(actions, { ...op, force: true }, "key")).body.error,
    "IDEMPOTENCY_CONFLICT",
  );
  assert.equal(assignments[0].force, false);
  const { payload_hash, ...immutable } = assignments[0];
  assert.equal(payload_hash, hash(canonical(immutable)));
  agent.terminate();
  await until(() => store.task(id).status === "UNKNOWN");
  assert.equal((await api(actions, op, "key")).body.status, "UNKNOWN");
  const task = async () => (await api("/tasks/" + id)).body;
  assertValid("task-response", await task());
  assert.equal((await task()).result.docker_result, "unknown");
  const before = assignments.length,
    { send } = await connect();
  const at = Date.now(),
    payload = {
      status: "SUCCEEDED",
      docker_result: "done",
      audit_complete: true,
      started_at: at,
      finished_at: at,
    };
  for (const [index, kind] of ["accepted", "started", "finished"].entries()) {
    const event = {
      task_id: id,
      seq: index + 1,
      event_id: randomUUID(),
      at,
      kind,
      payload: kind === "finished" ? payload : {},
    };
    assertValid("event", event);
    send("task.event", event);
    await until(() => acks.length === index + 1);
    assert.equal(acks.at(-1).event_id, event.event_id);
    if (index < 2) assert.equal((await task()).status, "UNKNOWN");
    else {
      send("task.event", event);
      await until(() => acks.length === 4);
    }
  }
  assert.equal(assignments.length, before);
  const detail = await task();
  assertValid("task-response", detail);
  assert.equal(detail.status, "SUCCEEDED");
  assert.equal(detail.action, "docker.container");
  assert.equal(detail.container_id, "api");
  const history = (await api("/tasks")).body;
  assertValid("tasks-response", history);
  assert.equal(history.tasks.length, 1);
  const audit = (await api("/audit")).body;
  assertValid("audit-response", audit);
  for (const action of [
    "docker.requested",
    "docker.unconfirmed",
    "task.finished",
  ])
    assert.equal(audit.audit.filter((r: any) => r.action === action).length, 1);
  for (const operation of ["start", "stop", "restart", "remove"]) {
    const body = {
      v: 1,
      operation,
      ...(operation === "remove" ? { force: true } : {}),
    };
    assertValid("docker-action", body);
    const next = await api(actions, body, operation);
    assert.equal(next.status, 200);
    await until(() => assignments.some((a) => a.task_id === next.body.task_id));
  }
});
test("Server restart settles pending intents without replay and preserves idempotency", async (t) => {
  const { api, connect, restart, assignments } = await fixture(t);
  await connect();
  const op = { v: 1, operation: "restart" };
  const first = await api(actions, op, "restart");
  await until(() => assignments.length);
  await restart();
  const n = assignments.length;
  const replay = await api(actions, op, "restart");
  assert.deepEqual(replay.body, {
    v: 1,
    task_id: first.body.task_id,
    status: "UNKNOWN",
  });
  await connect();
  const tasks = (await api("/tasks")).body.tasks;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].result.audit_complete, false);
  assert.equal(assignments.length, n);
});

test("Docker sessions reject unsolicited fields, oversize logs and excess concurrency", async () => {
  for (const id of [
    "a/b",
    "...",
    "-option",
    "a\nb",
    "a?force=1",
    "x".repeat(256),
  ])
    assert.throws(() => containerId(id));
  assert.throws(() =>
    validateDockerOutcome({
      status: "SUCCEEDED",
      docker_result: "unknown",
      audit_complete: true,
      started_at: 1,
      finished_at: 1,
    }),
  );
  const requests: any[] = [];
  const session = new DockerSession(
    (_, b) => {
      requests.push(b);
      return true;
    },
    true,
    false,
  );
  const read = session.request({ kind: "logs", container_id: "api" });
  session.receive({
    request_id: requests[0].request_id,
    data: { text: "x".repeat(49153), truncated: false },
  });
  await assert.rejects(read, /INVALID_DOCKER_DATA/);
  const second = session.request({ kind: "detail", container_id: "api" });
  session.receive({
    request_id: requests[1].request_id,
    data: { ...responses.detail, Config: { Env: ["TOKEN=raw"] } },
  });
  await assert.rejects(second, /INVALID_DOCKER_DATA/);
  const pending = Array.from({ length: 4 }, () =>
    session.request({ kind: "images" }),
  );
  assert.throws(() => session.request({ kind: "images" }), /DOCKER_BUSY/);
  session.close();
  await Promise.all(pending.map((p) => assert.rejects(p, /AGENT_OFFLINE/)));
});

test("configuration reads enforce scope, permissions, connection state and independent headers before dispatch", async (t) => {
  const { api, connect, queries, store, login, password } = await fixture(t);
  const docker = base + "daemon-config";
  store.seedUser({
    username: "limited",
    password,
    role: "ops",
    deviceScope: ["device"],
  });
  const auth = await login("limited");
  for (const path of [hostPath, docker]) {
    assert.equal((await api(path, undefined, undefined, "")).status, 401);
    assert.equal((await api(path, undefined, undefined, auth)).status, 403);
    assert.equal((await api(path + "?path=/tmp/input")).status, 400);
    assert.equal((await api(path)).body.error, "AGENT_OFFLINE");
  }
  store.db.exec("UPDATE devices SET connection_kind='ssh' WHERE id='device'");
  assert.equal((await api(hostPath)).body.error, "HOST_CONFIG_AGENT_REQUIRED");
  assert.equal((await api(docker)).body.error, "DOCKER_AGENT_REQUIRED");
  store.db.exec(
    "UPDATE devices SET connection_kind='agent',revoked_at=1 WHERE id='device'",
  );
  for (const path of [hostPath, docker])
    assert.equal((await api(path)).body.error, "DEVICE_REVOKED");
  store.db.exec("UPDATE devices SET revoked_at=NULL WHERE id='device'");
  for (const legacyRead of [false, true]) {
    await connect(legacyRead, false);
    for (const [path, code] of [
      [hostPath, "HOST_CONFIG_AGENT_UPDATE_REQUIRED"],
      [docker, "DOCKER_CONFIG_AGENT_UPDATE_REQUIRED"],
    ]) {
      const r = await api(path);
      assert.equal(r.status, 409);
      assert.equal(r.body.error, code);
    }
  }
  assert.deepEqual(queries, []);
  await connect(false, false, { host: snapshot });
  assert.equal(
    (await api(docker)).body.error,
    "DOCKER_CONFIG_AGENT_UPDATE_REQUIRED",
  );
  const r = await api(hostPath);
  assert.equal(r.status, 200);
  assertValid("host-config-response", r.body);
  assert.deepEqual(r.body, { v: 1, ...snapshot });
  const content = JSON.stringify({
    proxies: { "https-proxy": "https://alice:hidden@proxy" },
    nested: [{ apiKey: "hidden" }],
    "https://alice:hidden@registry": {},
    debug: true,
  });
  await connect(false, false, {
    docker: { ...daemon, content, size_bytes: Buffer.byteLength(content) },
  });
  assert.equal(
    (await api(hostPath)).body.error,
    "HOST_CONFIG_AGENT_UPDATE_REQUIRED",
  );
  assert.equal(
    (await api(base + "environment")).body.error,
    "DOCKER_AGENT_UPDATE_REQUIRED",
  );
  const config = await api(docker);
  assert.equal(config.status, 200);
  assertValid("docker-response", config.body);
  assert.equal(config.body.masked, true);
  assert.equal(JSON.parse(config.body.content).debug, true);
  assert.doesNotMatch(config.body.content, /hidden|alice/);
  assert.deepEqual(queries, [
    { kind: "host_config" },
    { kind: "daemon_config" },
  ]);
  for (const [action, detail] of [
    ["host_config.read", {}],
    ["docker.read", { kind: "daemon_config" }],
  ]) {
    const audit = (await api("/audit?action=" + action)).body;
    assertValid("audit-response", audit);
    const entry = audit.audit[0];
    assert.equal(entry.device_id, "device");
    assert.equal(entry.actor_id, (await api("/me")).body.id);
    assert.deepEqual(entry.detail, detail);
    assert.doesNotMatch(JSON.stringify(audit), /hidden|ntp\.example/);
  }
  await connect(true, false, {
    host: { ...snapshot, swap: { ...snapshot.swap, extra: "secret" } },
    docker: { ...daemon, extra: "secret" },
    invalid: true,
  });
  for (const path of [hostPath, docker])
    assert.equal((await api(path)).status, 502);
});

test("host configuration projection is bounded, closed and fails pending reads on disconnect", async () => {
  const { hostname, time, swap } = snapshot;
  for (const fields of [
    { hostname: { ...hostname, current: "汉".repeat(90) } },
    { hostname: { ...hostname, static_name: "bad\nname" } },
    { time: { ...time, ntp_servers: Array(17).fill("a") } },
    { time: { ...time, ntp_service: "other" } },
    { time: { ...time, timezone: "../UTC" } },
    { time: { ...time, ntp_enabled: 1 } },
    { swap: { ...swap, swappiness: 201 } },
    { swap: { ...swap, free_bytes: 0 } },
    { swap: { ...swap, entries: Array(33).fill(swap.entries[0]) } },
    { swap: { ...swap, entries: [{ ...swap.entries[0], secret: true }] } },
  ])
    assert.throws(() => projectHostConfig({ ...snapshot, ...fields }));
  const requests: string[] = [];
  const session = new HostConfigSession(
    ({ request_id }) => !!requests.push(request_id),
  );
  const reads = Array.from({ length: 4 }, () => session.request());
  assert.throws(() => session.request(), /HOST_CONFIG_BUSY/);
  session.receive({
    request_id: requests[2],
    data: { error: "HOST_CONFIG_TIMEOUT" },
  });
  session.close();
  await Promise.all(
    reads.map((p, i) =>
      assert.rejects(p, i === 2 ? /HOST_CONFIG_TIMEOUT/ : /AGENT_OFFLINE/),
    ),
  );
});

test("daemon config validates error states and bounds, reassembles before masking and rejects out of order chunks", async () => {
  const absent = {
    ...daemon,
    exists: false,
    content: null,
    valid_json: null,
    size_bytes: 0,
  };
  const denied = {
    ...absent,
    exists: true,
    readable: false,
    size_bytes: null,
    error: "DOCKER_CONFIG_PERMISSION_DENIED",
  };
  for (const data of [absent, denied, daemon]) {
    assert.deepEqual(projectDocker("daemon_config", data), data);
    assertValid("docker-response", { v: 1, device_id: "device", ...data });
  }
  for (const fields of [
    { path: "/etc/shadow" },
    { path: "/../docker/daemon.json" },
    { content: "x".repeat(65537) },
    { valid_json: false },
    { masked: 1 },
    { size_bytes: 65537 },
    { error: "unknown" },
    { ...denied, content: "leaked" },
    { ...absent, masked: true },
  ]) {
    assert.throws(() =>
      projectDocker("daemon_config", { ...daemon, ...fields }),
    );
  }
  const broken = projectDocker("daemon_config", {
    ...daemon,
    content: '{"password":"hidden"',
    valid_json: false,
  });
  assert.doesNotMatch(JSON.stringify(broken), /hidden/);
  const ids: string[] = [];
  const session = new DockerSession(
    (_, body: any) => !!ids.push(body.request_id),
    false,
    false,
    true,
  );
  const p = session.request({ kind: "daemon_config" });
  const first = '{"proxy":"https://alice:';
  session.receive({
    request_id: ids[0],
    data: { index: 0, config_chunk: first },
  });
  const tail = 'hidden\\u0040example.org"}';
  session.receive({
    request_id: ids[0],
    data: { ...daemon, content: tail, size_bytes: first.length + tail.length },
  });
  const result = await p;
  assert.equal(result.masked, true);
  assert.doesNotMatch(result.content, /alice|hidden/);
  const bad = session.request({ kind: "daemon_config" });
  session.receive({
    request_id: ids[1],
    data: { index: 1, config_chunk: "x" },
  });
  await assert.rejects(bad, /INVALID_DOCKER_DATA/);
  const pending = session.request({ kind: "daemon_config" });
  session.receive({ request_id: ids[2], data: denied });
  assert.deepEqual(await pending, denied);
});
