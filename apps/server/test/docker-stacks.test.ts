import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { buildServer } from "../src/server.js";
import { analyzeComposeWarnings } from "../src/docker-stacks.js";
import { canonical, hash, token } from "../src/util.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";

const stacks = "/devices/device/docker/stacks",
  registries = "/docker/registries";
const registry = {
  v: 1,
  name: "Private",
  server_address: "ghcr.io",
  username: "operator",
  secret: "registry-private-test",
};
const create = {
  v: 1,
  name: "api_1",
  compose_yaml:
    'services:\n  api:\n    image: ghcr.io/example/api\n    privileged: true\n    network_mode: "host"\n    pid: host\n    volumes: ["/:/host"]\n    ports: ["0.0.0.0:5432:5432"]\n',
  env: [
    { key: "MODE", value: "prod" },
    { key: "DB_PASSWORD", value: "env-private-test", secret: false },
    { key: "CUSTOM", value: "manual-private-test", secret: true },
  ],
};
async function until(check: () => unknown) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await sleep(20);
  }
  assert.fail("timed out waiting for Agent");
}
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "farhelm-compose-")),
    tls = join(root, "tls"),
    password = "compose-test1-password";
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
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const a of sockets) a.terminate();
    await s.app.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function listen() {
    await s.app.listen({ host: "127.0.0.1", port: 0 });
  }
  await listen();
  const { store } = s,
    { db } = store;
  const device = token(),
    other = token(),
    alternate = token();
  for (const [id, key] of [
    ["device", device],
    ["other", other],
    ["device", alternate],
  ] as const) {
    db.prepare(
      "INSERT OR IGNORE INTO devices(id,public_key,name,created_at) VALUES(?,?,?,1)",
    ).run(id, id, "host-" + id);
    db.prepare(
      "INSERT INTO device_tokens(token_hash,device_id,expires_at,scope) VALUES(?,?,?,'agent-control-output')",
    ).run(hash(key), id, Date.now() + 120000);
  }
  let admin = "";
  const api = async (
    path: string,
    body?: object,
    key?: string,
    method: "POST" | "PUT" | "DELETE" | "GET" = body ? "POST" : "GET",
    auth = admin,
  ) => {
    const res = await s.app.inject({
      method,
      url: "/api/v1" + path,
      payload: body,
      headers: {
        ...(key ? { "idempotency-key": key } : {}),
        ...(auth ? { authorization: "Bearer " + auth } : {}),
      },
    });
    if (path.includes("docker/"))
      assert.equal(res.headers["cache-control"], "no-store");
    if (res.statusCode === 200 && path.includes("docker/"))
      assertValid(
        path.startsWith(registries)
          ? "docker-registry-response"
          : path.startsWith("/docker/templates")
            ? "docker-template-response"
            : "docker-stack-response",
        res.json(),
      );
    return { status: res.statusCode, body: res.json() };
  };
  const login = async (username: string) =>
    (await api("/login", { username, password }, undefined, "POST", "")).body
      .access_token;
  admin = await login("admin");
  const assignments = new Map<string, any>();
  const bundle = async (id: string, access = device) => {
    const r = await s.app.inject({
      method: "GET",
      url: "/api/agent/tasks/" + id + "/docker-bundle",
      headers: { authorization: "Bearer " + access },
    });
    assert.equal(r.headers["cache-control"], "no-store");
    if (r.statusCode === 200) {
      assertValid("docker-bundle", r.json());
      assert.equal(hash(r.body), assignments.get(id).bundle_sha256);
    }
    return { status: r.statusCode, body: r.json() };
  };
  async function connect(compose: boolean | "header" = true) {
    const agent = new WebSocket(
      "wss://localhost:" + (s.app.server.address() as any).port + "/agent/ws",
      {
        ca: readFileSync(join(tls, "ca.crt")),
        headers: {
          authorization: "Bearer " + device,
          "x-farhelm-docker-manage": "v1",
          ...(compose === "header" ? { "x-farhelm-docker-compose": "v1" } : {}),
        },
      },
    );
    sockets.push(agent);
    const acks = new Set<string>();
    const send = (type: string, body: object) =>
      agent.send(JSON.stringify({ v: 1, type, body }));
    agent.on("message", (raw) => {
      const { type, body } = JSON.parse(raw.toString());
      if (type === "task.assign") {
        assertValid("task", body);
        assignments.set(body.task_id, body);
      }
      if (type === "event.ack") acks.add(body.event_id);
      if (type === "error") assert.fail(JSON.stringify(body));
    });
    await once(agent, "open");
    send("agent.hello", {
      agent_version: "test",
      capabilities:
        compose === "header"
          ? Array(16).fill("existing")
          : compose
            ? ["docker_compose"]
            : [],
    });
    await until(
      async () =>
        (await api("/devices")).body.devices.find((x: any) => x.id === "device")
          .control_online,
    );
    async function finish(id: string, status = "SUCCEEDED") {
      const bytes = Buffer.from("output"),
        ref = { sha256: hash(bytes), size: bytes.length };
      if (status === "SUCCEEDED") {
        const res = await s.app.inject({
          method: "PUT",
          url: "/api/agent/tasks/" + id + "/artifacts/" + ref.sha256,
          headers: {
            authorization: "Bearer " + device,
            "content-type": "application/octet-stream",
          },
          payload: bytes,
        });
        assert.equal(res.statusCode, 200, res.body);
      }
      const at = Date.now();
      for (const [i, kind] of ["accepted", "started", "finished"].entries()) {
        const event = {
          event_id: randomUUID(),
          task_id: id,
          seq: i + 1,
          kind,
          at,
          payload:
            kind === "finished"
              ? status === "FAILED"
                ? {
                    status,
                    reason: "SPAWN_FAILED",
                    cleanup: "not_started",
                    started_at: null,
                    finished_at: at,
                    exit_code: null,
                    audit_complete: true,
                    stdout: null,
                    stderr: null,
                  }
                : status === "UNKNOWN"
                  ? {
                      status,
                      reason: "COMPOSE_UNCONFIRMED",
                      cleanup: "unconfirmed",
                      started_at: at,
                      finished_at: at,
                      exit_code: null,
                      audit_complete: false,
                      stdout: null,
                      stderr: null,
                    }
                  : {
                      status,
                      exit_code: status === "SUCCEEDED" ? 0 : 1,
                      reason: null,
                      cleanup: "process_group",
                      started_at: at,
                      finished_at: at,
                      audit_complete: true,
                      stdout: ref,
                      stderr: ref,
                    }
              : {},
        };
        assertValid("event", event);
        send("task.event", event);
        await until(() => acks.has(event.event_id));
      }
      const detail = (await api("/tasks/" + id)).body;
      assertValid("task-response", detail);
      assert.equal(detail.status, status);
    }
    return { agent, finish };
  }
  return {
    api,
    bundle,
    connect,
    assignments,
    store,
    other,
    alternate,
    password,
    login,
    async restart() {
      for (const a of sockets) a.terminate();
      await s.app.close();
      s = await buildServer(config);
      await listen();
    },
  };
}

test("registry secrets, revision snapshots, rollback and pull/up use single-use authenticated bundles", async (t) => {
  const { api, store, connect, bundle, assignments, other, alternate } =
    await fixture(t);
  const { db } = store;
  const { finish } = await connect();
  const created = await api(registries, registry);
  assert.equal(created.status, 200);
  const r = created.body.registry,
    url = registries + "/" + r.id;
  assert.equal(r.has_secret, true);
  assert.equal(r.secret, undefined);
  assert.equal(r.secret_enc, undefined);
  const cipher = () =>
    String(
      db.prepare("SELECT secret_enc FROM docker_registries").get()!.secret_enc,
    );
  const original = cipher();
  assert.ok(!original.includes(registry.secret));
  const put = { ...registry, revision: 1, secret: "", name: "Updated" };
  assert.equal(
    (await api(url, put, undefined, "PUT")).body.registry.revision,
    2,
  );
  assert.equal(cipher(), original);
  assert.equal((await api(url, put, undefined, "PUT")).status, 409);
  assert.equal((await api(registries)).body.items[0].name, "Updated");
  const body = { ...create, registry_ids: [r.id] };
  const first = await api(stacks, body, "create");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const id = first.body.task_id,
    stack = stacks + "/" + first.body.stack.id;
  assert.equal(first.body.warnings.length, 5);
  assert.equal((await api(stacks, body, "create")).body.task_id, id);
  assert.equal(
    (await api(stacks, { ...body, description: "changed" }, "create")).body
      .error,
    "IDEMPOTENCY_CONFLICT",
  );
  assert.equal(
    (await api(stack + "/actions", { v: 1, operation: "restart" }, "busy")).body
      .error,
    "DOCKER_STACK_BUSY",
  );
  assert.equal(
    (await api(url, undefined, undefined, "DELETE")).body.error,
    "DOCKER_REGISTRY_IN_USE",
  );
  await until(() => assignments.has(id));
  const { payload_hash, ...immutable } = assignments.get(id);
  assert.equal(hash(canonical(immutable)), payload_hash);
  assert.equal((await bundle(id, "bad")).status, 401);
  assert.equal((await bundle(id, other)).status, 403);
  assert.equal((await bundle(id, alternate)).status, 410);
  const firstBundle = (await bundle(id)).body;
  assert.equal(firstBundle.registries[0].secret, registry.secret);
  assert.equal(firstBundle.env[1].value, "env-private-test");
  assert.equal((await bundle(id)).status, 410);
  await finish(id);
  const detail = (await api(stack)).body.stack;
  assert.equal(detail.last_status, "SUCCEEDED");
  assert.deepEqual(detail.env, [
    { key: "MODE", value: "prod", secret: false },
    { key: "DB_PASSWORD", value: "", secret: true, has_value: true },
    { key: "CUSTOM", value: "", secret: true, has_value: true },
  ]);
  assert.equal(detail.revisions.length, 1);
  const update = {
    v: 1,
    revision: 1,
    note: "v2",
    compose_yaml: "services: {}",
    env: [
      { key: "DB_PASSWORD", keep: true, secret: false },
      { key: "MODE", value: "dev" },
    ],
  };
  const next = (await api(stack, update, "update", "PUT")).body;
  assert.equal(next.stack.current_revision, 2);
  assert.equal(
    (await api(stack, update, "update", "PUT")).body.task_id,
    next.task_id,
  );
  assert.equal(
    (await api(stack, update, "stale", "PUT")).body.error,
    "REVISION_CONFLICT",
  );
  await until(() => assignments.has(next.task_id));
  assert.equal(
    (await bundle(next.task_id)).body.env[0].value,
    "env-private-test",
  );
  await finish(next.task_id);
  const v1 = (await api(stack + "/revisions/1")).body.revision;
  assert.equal(v1.compose_yaml, create.compose_yaml);
  assert.equal(v1.env[1].value, "");
  assert.equal(v1.env_enc, undefined);
  const rollback = (
    await api(stack + "/rollback", { v: 1, target_revision: 1 }, "rollback")
  ).body;
  assert.equal(rollback.stack.current_revision, 3);
  await until(() => assignments.has(rollback.task_id));
  const restored = (await bundle(rollback.task_id)).body;
  assert.deepEqual(restored.env, firstBundle.env);
  assert.deepEqual(restored.registries, firstBundle.registries);
  assert.equal(restored.compose_yaml, firstBundle.compose_yaml);
  await finish(rollback.task_id);
  for (const operation of ["pull_up", "stop", "restart", "down"]) {
    const action = {
      v: 1,
      operation,
      ...(operation === "down"
        ? { delete_stack: true, remove_volumes: true }
        : {}),
    };
    const result = (await api(stack + "/actions", action, operation)).body;
    await until(() => assignments.has(result.task_id));
    const task = assignments.get(result.task_id);
    assert.equal(task.operation, operation);
    assert.equal(
      (await bundle(result.task_id)).status,
      operation === "pull_up" ? 200 : 410,
    );
    if (operation === "down") {
      assert.equal(task.remove_volumes, true);
      assert.equal(task.remove_files, true);
    }
    await finish(result.task_id);
  }
  assert.equal((await api(stack)).status, 404);
  assert.equal((await api(url, undefined, undefined, "DELETE")).status, 200);
  assertValid("tasks-response", (await api("/tasks")).body);
  const audit = db.prepare("SELECT * FROM audit").all();
  for (const action of [
    "docker.registry.changed",
    "docker.stack.requested",
    "docker.read",
    "task.finished",
  ])
    assert.ok(audit.some((a) => a.action === action));
  assert.doesNotMatch(
    JSON.stringify([
      audit,
      db.prepare("SELECT * FROM tasks").all(),
      [...assignments.values()],
    ]),
    /private-test|compose_yaml|secret_enc/,
  );
});

test("Compose scope, old Agent negotiation and input checks do not gate risky YAML", async (t) => {
  const { store, api, login, password, connect } = await fixture(t);
  assert.equal(analyzeComposeWarnings("services: {}").length, 0);
  assert.equal(
    (await api(stacks, create, "offline")).body.error,
    "AGENT_OFFLINE",
  );
  const { agent } = await connect(false);
  assert.equal(
    (await api(stacks, create, "old")).body.error,
    "DOCKER_COMPOSE_AGENT_UPDATE_REQUIRED",
  );
  agent.terminate();
  await once(agent, "close");
  await connect();
  for (const extra of [
    { name: "../a" },
    { name: "A" },
    { name: "-x" },
    { compose_yaml: "界".repeat(90000) },
    { env: [{ key: "BAD=KEY", value: "x" }] },
    { env: [{ key: "MODE", keep: true }] },
    { registry_ids: [1] },
  ])
    assert.equal(
      (await api(stacks, { ...create, ...extra }, randomUUID())).status,
      400,
    );
  assert.equal((await api(stacks, create)).status, 400);
  const result = (
    await api(
      stacks,
      {
        ...create,
        compose_yaml: create.compose_yaml + "#" + "a".repeat(70000),
      },
      "create",
    )
  ).body;
  const path = stacks + "/" + result.stack.id;
  assert.equal(
    (
      await api(
        path + "/actions",
        { v: 1, operation: "restart", remove_volumes: false },
        "wrong",
      )
    ).status,
    400,
  );
  assert.equal((await api(stacks)).body.items.length, 1);
  assert.equal(
    (await api("/docker/stacks?q=host-device")).body.items[0].device_name,
    "host-device",
  );
  assert.equal((await api("/docker/stacks?q=missing")).body.items.length, 0);
  const scoped = store.seedUser({
    username: "limited",
    password,
    role: "ops",
    deviceScope: ["other"],
  });
  const access = await login("limited");
  assert.equal(
    (await api("/docker/stacks", undefined, undefined, "GET", access)).status,
    403,
  );
  const role = (
    await api("/roles", {
      v: 1,
      name: "scoped-docker",
      description: "",
      permissions: ["devices.read", "docker.read", "docker.manage"],
    })
  ).body.role;
  store.db
    .prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)")
    .run(scoped.id, role.id);
  assert.deepEqual(
    (await api("/docker/stacks", undefined, undefined, "GET", access)).body
      .items,
    [],
  );
  for (const route of [
    stacks,
    path,
    path + "/revisions/1",
    "/docker/stacks?device_id=device",
  ])
    assert.equal(
      (await api(route, undefined, undefined, "GET", access)).status,
      403,
    );
  assert.equal(
    (await api(stacks, create, "limited", "POST", access)).status,
    403,
  );
  assert.equal(
    (await api(registries, registry, undefined, "POST", access)).status,
    403,
  );
  assert.equal(
    (
      await api(
        path.replace("/device/", "/other/"),
        undefined,
        undefined,
        "GET",
        access,
      )
    ).status,
    404,
  );
  for (const table of ["docker_stacks", "docker_stack_revisions"])
    assert.doesNotMatch(
      JSON.stringify(store.db.prepare("SELECT * FROM " + table).all()),
      /private-test/,
    );
});

test("unconfirmed task is never reassigned, late receipts cannot delete a newer stack, restart loses bundles", async (t) => {
  const { api, connect, assignments, store, restart, bundle } =
    await fixture(t);
  const { agent } = await connect();
  const first = (await api(stacks, create, "create")).body;
  const path = stacks + "/" + first.stack.id;
  await until(() => assignments.has(first.task_id));
  agent.terminate();
  await until(() => store.task(first.task_id).status === "UNKNOWN");
  assert.equal((await api(stacks, create, "create")).body.status, "UNKNOWN");
  assert.equal((await api(path)).body.stack.last_status, "UNKNOWN");
  assert.equal(
    store.db
      .prepare(
        "SELECT count(*) n FROM audit WHERE action='docker.stack.unconfirmed'",
      )
      .get()?.n,
    1,
  );
  assignments.clear();
  const second = await connect();
  assert.equal((await bundle(first.task_id)).status, 410);
  await second.finish(first.task_id);
  assert.equal(assignments.size, 0);
  const down = (
    await api(
      path + "/actions",
      { v: 1, operation: "down", delete_stack: true },
      "down",
    )
  ).body;
  await until(() => assignments.has(down.task_id));
  second.agent.terminate();
  await until(() => store.task(down.task_id).status === "UNKNOWN");
  const third = await connect();
  const deploy = (
    await api(path + "/actions", { v: 1, operation: "deploy" }, "new")
  ).body;
  await until(() => assignments.has(deploy.task_id));
  await third.finish(down.task_id);
  assert.equal((await api(path)).body.stack.last_task_id, deploy.task_id);
  await restart();
  assert.equal((await api(path)).body.stack.last_status, "UNKNOWN");
  assert.equal((await bundle(deploy.task_id)).status, 410);
});

test("Agent preflight failure and timeout receive durable acknowledgements without artifacts", async (t) => {
  const { api, connect, store, assignments, bundle } = await fixture(t);
  const { finish } = await connect("header");
  const first = (await api(stacks, create, "create")).body;
  const path = stacks + "/" + first.stack.id;
  await until(() => assignments.has(first.task_id));
  await finish(first.task_id, "FAILED");
  assert.equal((await bundle(first.task_id)).status, 410);
  const down = (
    await api(
      path + "/actions",
      { v: 1, operation: "down", delete_stack: true, timeout_ms: 900000 },
      "down",
    )
  ).body;
  await until(() => assignments.has(down.task_id));
  assert.equal(assignments.get(down.task_id).timeout_ms, 900000);
  await finish(down.task_id, "UNKNOWN");
  assert.equal((await api(path)).body.stack.last_status, "UNKNOWN");
  assert.equal(
    store.db
      .prepare(
        "SELECT count(*) n FROM audit WHERE action='docker.stack.unconfirmed'",
      )
      .get()?.n,
    1,
  );
});
test("a failed audit rolls back every row and a revoked session cannot release the bundle", async (t) => {
  const { api, connect, store, assignments, bundle } = await fixture(t);
  await connect();
  const { db } = store;
  db.exec(
    "CREATE TRIGGER fail_stack BEFORE INSERT ON audit WHEN NEW.action='docker.stack.requested' BEGIN SELECT RAISE(ABORT,'audit failure'); END",
  );
  assert.equal((await api(stacks, create, "create")).status, 500);
  for (const table of [
    "docker_stacks",
    "docker_stack_revisions",
    "tasks",
    "idempotency",
  ])
    assert.equal(db.prepare("SELECT count(*) n FROM " + table).get()?.n, 0);
  db.exec("DROP TRIGGER fail_stack");
  const first = (await api(stacks, create, "create")).body;
  await until(() => assignments.has(first.task_id));
  db.exec("DELETE FROM user_sessions");
  assert.equal((await bundle(first.task_id)).status, 410);
});

test("template provenance survives edits without changing the Agent assignment or retry identity", async (t) => {
  const { api, connect, assignments, store } = await fixture(t);
  const { finish } = await connect();
  const templates = "/docker/templates";
  const created = await api(templates, {
    v: 1,
    name: "Example",
    slug: "example",
    category: "custom",
    compose_yaml: create.compose_yaml,
  });
  const body = {
    ...create,
    template_id: created.body.template.id,
    template_version: "1.0.0",
  };
  assert.equal(
    (
      await api(
        stacks,
        { ...create, template_id: body.template_id },
        "missing-version",
      )
    ).status,
    400,
  );
  assert.equal(
    (await api(stacks, { ...body, template_version: "old" }, "stale")).status,
    409,
  );
  const result = await api(stacks, body, "template");
  assert.equal(result.status, 200);
  const { stack, task_id } = result.body;
  assert.equal(stack.template_id, body.template_id);
  assert.equal(stack.template_version, body.template_version);
  await until(() => assignments.has(task_id));
  assert.equal(assignments.get(task_id).template_id, undefined);
  await finish(task_id);
  assert.equal(
    (
      await api(
        templates + "/" + body.template_id,
        undefined,
        undefined,
        "DELETE",
      )
    ).status,
    200,
  );
  assert.equal((await api(stacks, body, "missing-template")).status, 404);
  const url = stacks + "/" + stack.id;
  const changed = await api(
    url,
    { v: 1, revision: 1, description: "edited" },
    "edit-template",
    "PUT",
  );
  assert.equal(changed.body.stack.template_id, body.template_id);
  for (const { detail_json, ...entry } of store.db
    .prepare(
      "SELECT id,at,actor_id,device_id,task_id,action,detail_json FROM audit WHERE action LIKE 'docker.%'",
    )
    .all()) {
    assertValid("audit", { ...entry, detail: JSON.parse(String(detail_json)) });
  }
  assert.equal((await api(stacks, body, "template")).body.task_id, task_id);
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM docker_stacks").get()?.n,
    1,
  );
});

test("Compose stacks mask connection URLs, MYSQL_PWD and credential values while keeping legacy edits working", async (t) => {
  const { api, connect, bundle, assignments } = await fixture(t);
  const { finish } = await connect();
  const created = await api(
    stacks,
    {
      ...create,
      name: "secret-urls",
      env: [
        { key: "PUBLIC_URL", value: "https://example.com/?email=a@b.com" },
        {
          key: "DATABASE_URL",
          value: "postgres://app:db-secret@db:5432/prod",
          secret: false,
        },
        {
          key: "REDIS_URL",
          value: "redis://:redis-secret@redis:6379/0",
          secret: false,
        },
        { key: "MYSQL_PWD", value: "mysql-secret", secret: false },
        {
          key: "UPSTREAM_ENDPOINT",
          value: "https://svc:uri-secret@internal.local/api",
          secret: false,
        },
        { key: "AUTH_HEADER", value: "Bearer header-secret", secret: false },
      ],
    },
    "secret-urls-create",
  );
  assert.equal(created.status, 200, JSON.stringify(created.body));
  await until(() => assignments.has(created.body.task_id));
  await finish(created.body.task_id);
  const url = stacks + "/" + created.body.stack.id;
  const detail = (await api(url)).body.stack;
  assert.deepEqual(detail.env, [
    {
      key: "PUBLIC_URL",
      value: "https://example.com/?email=a@b.com",
      secret: false,
    },
    { key: "DATABASE_URL", value: "", secret: true, has_value: true },
    { key: "REDIS_URL", value: "", secret: true, has_value: true },
    { key: "MYSQL_PWD", value: "", secret: true, has_value: true },
    { key: "UPSTREAM_ENDPOINT", value: "", secret: true, has_value: true },
    { key: "AUTH_HEADER", value: "", secret: true, has_value: true },
  ]);
  assert.doesNotMatch(
    JSON.stringify(detail),
    /db-secret|redis-secret|mysql-secret|uri-secret|header-secret/,
  );
  const kept = await api(
    url,
    {
      v: 1,
      revision: 1,
      compose_yaml: "services: {}",
      env: [
        { key: "DATABASE_URL", keep: true },
        { key: "UPSTREAM_ENDPOINT", keep: true },
      ],
    },
    "secret-urls-keep",
    "PUT",
  );
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  await until(() => assignments.has(kept.body.task_id));
  const payload = (await bundle(kept.body.task_id)).body;
  assert.deepEqual(payload.env, [
    { key: "DATABASE_URL", value: "postgres://app:db-secret@db:5432/prod" },
    {
      key: "UPSTREAM_ENDPOINT",
      value: "https://svc:uri-secret@internal.local/api",
    },
  ]);
  await finish(kept.body.task_id);
});

test("scoped docker users cannot enumerate unrelated global registries or reference global custom templates", async (t) => {
  const { api, store, connect, login, password, assignments } =
    await fixture(t);
  const { finish } = await connect();
  const r1 = (await api(registries, registry)).body.registry;
  const r2 = (
    await api(registries, {
      ...registry,
      name: "Unrelated Private Registry",
      server_address: "private.internal:5000",
      username: "secret-bot",
    })
  ).body.registry;
  const tpl = (
    await api("/docker/templates", {
      v: 1,
      name: "Internal App",
      slug: "internal-app",
      category: "custom",
      compose_yaml: create.compose_yaml,
    })
  ).body.template;
  const deployed = await api(
    stacks,
    { ...create, name: "bound-stack", registry_ids: [r1.id] },
    "bound-create",
  );
  assert.equal(deployed.status, 200);
  await until(() => assignments.has(deployed.body.task_id));
  await finish(deployed.body.task_id);

  const role = (
    await api("/roles", {
      v: 1,
      name: "scoped-docker-only",
      description: "",
      permissions: ["devices.read", "docker.read", "docker.manage"],
    })
  ).body.role;
  const devUser = store.seedUser({
    username: "dev-scoped",
    password,
    role: "ops",
    deviceScope: ["device"],
  });
  const otherUser = store.seedUser({
    username: "other-scoped",
    password,
    role: "ops",
    deviceScope: ["other"],
  });
  store.db
    .prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?,?),(?,?)")
    .run(devUser.id, role.id, otherUser.id, role.id);
  const devToken = await login("dev-scoped"),
    otherToken = await login("other-scoped");

  // User with no stacks on their device sees zero registries.
  assert.deepEqual(
    (await api(registries, undefined, undefined, "GET", otherToken)).body.items,
    [],
  );
  // User with access to `device` sees only r1 (bound to `device`), not r2.
  const visible = (await api(registries, undefined, undefined, "GET", devToken))
    .body.items;
  assert.deepEqual(
    visible.map((item: { id: string }) => item.id),
    [r1.id],
  );
  // Scoped manager cannot attach an unrelated global registry to a new stack.
  const unauthorizedReg = await api(
    stacks,
    { ...create, name: "steal-reg", registry_ids: [r2.id] },
    "steal-reg",
    "POST",
    devToken,
  );
  assert.equal(unauthorizedReg.status, 403);
  assert.equal(unauthorizedReg.body.error, "GLOBAL_SCOPE_REQUIRED");
  // Scoped manager cannot reference a global custom template.
  const unauthorizedTpl = await api(
    stacks,
    {
      ...create,
      name: "steal-tpl",
      template_id: tpl.id,
      template_version: tpl.version,
    },
    "steal-tpl",
    "POST",
    devToken,
  );
  assert.equal(unauthorizedTpl.status, 403);
  assert.equal(unauthorizedTpl.body.error, "GLOBAL_SCOPE_REQUIRED");
});
