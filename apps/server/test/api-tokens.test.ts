import { request as httpsRequest } from "node:https";
import { PERMISSIONS } from "../src/permissions.js";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { WebSocket } from "ws";
import { buildServer } from "../src/server.js";
import { SshTargets } from "../src/ssh-target.js";
import { hash, token } from "../src/util.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";

const run = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), "farhelm-api-token-test-"));
execFileSync("bash", ["../../deploy/dev/generate-tls.sh", join(root, "tls")], {
  stdio: "ignore",
});
after(() => rmSync(root, { recursive: true, force: true }));
const ca = readFileSync(join(root, "tls/ca.crt"));
const password = "token-test-password1";
async function fixture() {
  const config = {
    dataDir: mkdtempSync(join(root, "data-")),
    tlsCert: join(root, "tls/server.crt"),
    tlsKey: join(root, "tls/server.key"),
    adminUsername: "admin",
    adminPassword: password,
  };
  let s = await buildServer(config);
  let admin = "";
  async function api(
    method: string,
    path: string,
    body?: any,
    auth = admin,
    key?: string,
  ) {
    const response = await s.app.inject({
      method: method as any,
      url: "/api/v1" + path,
      payload: body,
      headers: {
        ...(auth ? { authorization: "Bearer " + auth } : {}),
        ...(key ? { "idempotency-key": key } : {}),
      },
    });
    return {
      status: response.statusCode,
      body: response.headers["content-type"]?.includes("application/json")
        ? response.json()
        : response.rawPayload,
    };
  }
  const login = async (username: string) =>
    (await api("POST", "/login", { username, password }, "")).body.access_token;
  admin = await login("admin");
  const owner = (await api("GET", "/me")).body;
  for (const id of ["one", "two"])
    s.store.db
      .prepare(
        "INSERT INTO devices(id,public_key,name,created_at) VALUES(?,?,?,?)",
      )
      .run(id, id, "Linux-" + id, Date.now());
  const input = (extra: any = {}) => ({
    v: 1,
    name: "巡检",
    permissions: ["devices.read"],
    device_scope: ["one"],
    expires_at: Date.now() + 3600000,
    ...extra,
  });
  async function create(extra: any = {}, auth = admin) {
    const r = await api("POST", "/api-tokens", input(extra), auth);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assertValid("api-token-response", r.body);
    return r.body as { secret: string; token: any };
  }
  return {
    get store() {
      return s.store;
    },
    get app() {
      return s.app;
    },
    config,
    admin,
    owner,
    api,
    login,
    input,
    create,
    close: () => s.close(),
    restart: async () => {
      await s.close();
      s = await buildServer(config);
    },
  };
}
const command = (device = "one") => ({
  v: 1,
  device_id: device,
  argv: ["/usr/bin/printf", "token-test"],
  cwd: "/tmp",
  timeout_ms: 30000,
  max_output_bytes: 4096,
  ttl_seconds: 300,
});

test("API tokens: admin management, secret hashing, persistence, expiry, revocation and strict validation", async () => {
  const f = await fixture();
  try {
    assert.equal(
      (await f.api("GET", "/api-tokens", undefined, "")).status,
      401,
    );
    for (const bad of [
      { permissions: ["admin"] },
      { permissions: [] },
      { permissions: ["devices.read", "devices.read"] },
      { permissions: ["tasks.read_all"] },
      { permissions: ["metrics.read"] },
      { device_scope: ["missing"] },
      { device_scope: ["one", "one"] },
      { expires_at: null },
      { expires_at: Date.now() - 1 },
      { expires_at: Date.now() + 367 * 86400000 },
      { owner_id: "other" },
    ])
      assert.equal(
        (await f.api("POST", "/api-tokens", f.input(bad))).status,
        400,
      );
    const grant = await f.create();
    const stored = f.store.db
      .prepare("SELECT * FROM api_tokens WHERE id=?")
      .get(grant.token.id) as any;
    assert.equal(stored.token_hash, hash(grant.secret));
    assert.equal(JSON.stringify(stored).includes(grant.secret), false);
    const listed = await f.api("GET", "/api-tokens");
    assertValid("api-tokens-response", listed.body);
    assert.equal(JSON.stringify(listed.body).includes("token_hash"), false);
    assert.equal(JSON.stringify(listed.body).includes(grant.secret), false);
    assert.deepEqual(
      (
        await f.api("GET", "/devices", undefined, grant.secret)
      ).body.devices.map((d: any) => d.id),
      ["one"],
    );
    const me = await f.api("GET", "/me", undefined, grant.secret);
    assertValid("me-response", me.body);
    assert.equal(me.body.id, f.owner.id);
    assert.equal(me.body.api_token_id, grant.token.id);
    assert.notEqual(me.body.role, "admin");
    await f.restart();
    assert.equal(
      (await f.api("GET", "/devices", undefined, grant.secret)).status,
      200,
    );
    assert.equal(
      (await f.api("POST", `/api-tokens/${grant.token.id}/revoke`, { v: 1 }))
        .status,
      200,
    );
    assert.equal(
      (await f.api("POST", `/api-tokens/${grant.token.id}/revoke`, { v: 1 }))
        .status,
      200,
    );
    assert.equal(
      (await f.api("GET", "/devices", undefined, grant.secret)).status,
      401,
    );
    assert.equal(
      (
        await f.api(
          "PUT",
          `/api-tokens/${grant.token.id}`,
          f.input({ revision: 1 }),
        )
      ).status,
      409,
    );
    const expired = await f.create();
    f.store.db
      .prepare("UPDATE api_tokens SET expires_at=0 WHERE id=?")
      .run(expired.token.id);
    assert.equal(
      (await f.api("GET", "/me", undefined, expired.secret)).status,
      401,
    );
    const audit = (await f.api("GET", "/audit")).body;
    assertValid("audit-response", audit);
    assert.equal(JSON.stringify(audit).includes(grant.secret), false);
    assert.ok(
      audit.audit.some(
        (a: any) =>
          a.action === "api_token.request" &&
          a.detail.status_code === 401 &&
          a.context.api_token_id === grant.token.id,
      ),
    );
  } finally {
    await f.close();
  }
});

test("API tokens: regular users can self-manage only their own grants within their access", async () => {
  const f = await fixture();
  try {
    const reader = f.store.seedUser({
      username: "reader",
      password,
      role: "business",
      deviceScope: ["one"],
    });
    f.store.seedUser({
      username: "other",
      password,
      role: "business",
      deviceScope: ["two"],
    });
    const auth = await f.login(reader.username);
    const otherAuth = await f.login("other");
    const otherGrant = await f.create({ device_scope: ["two"] }, otherAuth);
    const adminGrant = await f.create();
    for (const [extra, error] of [
      [
        { permissions: ["devices.read", "tasks.execute"] },
        "TOKEN_PERMISSION_EXCEEDS_OWNER",
      ],
      [{ device_scope: "*" }, "TOKEN_SCOPE_EXCEEDS_OWNER"],
      [{ device_scope: ["two"] }, "TOKEN_SCOPE_EXCEEDS_OWNER"],
      [{ device_scope: ["missing"] }, "TOKEN_SCOPE_EXCEEDS_OWNER"],
    ] as const) {
      const denied = await f.api("POST", "/api-tokens", f.input(extra), auth);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error, error);
    }

    const grant = await f.create({ name: "只读巡检" }, auth);
    assert.equal(grant.token.owner_id, reader.id);
    const list = await f.api("GET", "/api-tokens", undefined, auth);
    assert.equal(list.status, 200);
    assertValid("api-tokens-response", list.body);
    assert.deepEqual(list.body.tokens, [grant.token]);
    assert.deepEqual(
      list.body.permissions.map((p: any) => p.id).sort(),
      [...reader.permissions!].sort(),
    );
    assert.equal(
      (await f.api("GET", "/api-skill", undefined, auth)).status,
      200,
    );
    assert.deepEqual(
      (
        await f.api("GET", "/devices", undefined, grant.secret)
      ).body.devices.map((device: any) => device.id),
      ["one"],
    );
    assert.equal(
      (await f.api("GET", "/devices/two", undefined, grant.secret)).status,
      403,
    );
    const path = `/api-tokens/${grant.token.id}`;
    const update = f.input({
      name: "新的用途",
      revision: grant.token.revision,
    });
    for (const [method, endpoint, body] of [
      ["PUT", path, update],
      ["POST", path + "/revoke", { v: 1 }],
    ] as const) {
      const denied = await f.api(method, endpoint, body, otherAuth);
      assert.equal(denied.status, 404);
      assert.equal(denied.body.error, "API_TOKEN_NOT_FOUND");
      assert.equal(
        (await f.api(method, endpoint, body, grant.secret)).status,
        403,
      );
    }
    assert.equal(
      (await f.api("PUT", path, update)).body.error,
      "TOKEN_OWNER_REQUIRED",
    );
    assert.equal(
      (await f.api("PUT", path, { ...update, device_scope: "*" }, auth)).body
        .error,
      "TOKEN_SCOPE_EXCEEDS_OWNER",
    );
    const edited = await f.api("PUT", path, update, auth);
    assert.equal(edited.status, 200);
    assert.equal(edited.body.token.name, "新的用途");
    assert.equal(edited.body.token.owner_id, reader.id);
    assert.deepEqual(
      (await f.api("GET", "/api-tokens")).body.tokens
        .map((t: any) => t.id)
        .sort(),
      [grant.token.id, otherGrant.token.id, adminGrant.token.id].sort(),
    );
    assert.equal(
      (
        await f.api("POST", `/api-tokens/${otherGrant.token.id}/revoke`, {
          v: 1,
        })
      ).status,
      200,
    );
    assert.equal(
      (await f.api("POST", path + "/revoke", { v: 1 }, auth)).status,
      200,
    );
    assert.equal(
      (await f.api("GET", "/devices", undefined, grant.secret)).status,
      401,
    );
  } finally {
    await f.close();
  }
});

test("API tokens: scopes, read-only permissions, shared task audit and no admin/session credential escalation", async () => {
  const f = await fixture();
  try {
    const readonly = await f.create();
    for (const path of [
      "/access",
      "/api-tokens",
      "/settings",
      "/settings/platform-status",
      "/devices/two/network",
      "/devices/two/health-checks",
      "/devices/two/network-route",
      "/devices/two/network-probes",
    ])
      assert.equal(
        (await f.api("GET", path, undefined, readonly.secret)).status,
        403,
        path,
      );
    for (const [path, body] of [
      ["/api-tokens", f.input()],
      ["/login", { username: "admin", password }],
      ["/logout", { v: 1 }],
      [
        "/me/password",
        { v: 1, current_password: password, new_password: "changed1234" },
      ],
      ["/enrollment-tokens", { v: 1 }],
      ["/commands", command()],
      ["/terminal-sessions", { v: 1, device_id: "one", cols: 80, rows: 24 }],
      ["/terminal-sessions/fake/close", { v: 1 }],
    ] as const)
      assert.equal(
        (await f.api("POST", path, body, readonly.secret, "read-denied"))
          .status,
        403,
        path,
      );
    const permissions = [
      "devices.read",
      "tasks.execute",
      "tasks.read",
      "audit.read",
      "health.manage",
      "network.manage",
    ];
    const grant = await f.create({ permissions });
    const created = await f.api(
      "POST",
      "/commands",
      command(),
      grant.secret,
      "once",
    );
    assert.equal(created.status, 200);
    assertValid("command-response", created.body);
    assert.equal(
      (await f.api("POST", "/commands", command(), grant.secret, "once")).body
        .task_id,
      created.body.task_id,
    );
    assert.equal(
      (await f.api("POST", "/commands", command("two"), grant.secret, "other"))
        .status,
      403,
    );
    assert.equal(
      (
        await f.api(
          "PUT",
          "/devices/one/health-checks",
          { v: 1, revision: 0, checks: [] },
          grant.secret,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await f.api(
          "PUT",
          "/devices/two/health-checks",
          { v: 1, revision: 0, checks: [] },
          grant.secret,
        )
      ).status,
      403,
    );
    const outside = await f.api(
      "POST",
      "/commands",
      command("two"),
      f.admin,
      "outside",
    );
    assert.equal(
      (
        await f.api(
          "GET",
          "/tasks/" + outside.body.task_id,
          undefined,
          grant.secret,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await f.api(
          "GET",
          "/tasks/" + outside.body.task_id + "/output/stdout",
          undefined,
          grant.secret,
        )
      ).status,
      403,
    );
    const other = f.store.seedUser({
      username: "other",
      password,
      role: "ops",
      deviceScope: "*",
    });
    const otherTask = await f.api(
      "POST",
      "/commands",
      command(),
      await f.login(other.username),
      "other-task",
    );
    assert.equal(
      (
        await f.api(
          "GET",
          "/tasks/" + otherTask.body.task_id,
          undefined,
          grant.secret,
        )
      ).status,
      403,
    );
    assert.deepEqual(
      (
        await f.api("GET", "/tasks?limit=1", undefined, grant.secret)
      ).body.tasks.map((t: any) => t.task_id),
      [created.body.task_id],
    );
    const history = (await f.api("GET", "/audit", undefined, grant.secret)).body
      .audit;
    assert.ok(history.length);
    assert.ok(
      history.every(
        (a: any) => a.device_id === "one" && a.actor_id === f.owner.id,
      ),
    );
    const entry = history.find((a: any) => a.action === "task.created");
    assert.equal(entry.context.source, "api");
    assert.equal(entry.context.api_token_id, grant.token.id);
    assert.equal(entry.actor_username, "admin");
    const updated = await f.api(
      "PUT",
      "/api-tokens/" + grant.token.id,
      f.input({
        permissions: [...permissions, "tasks.read_all", "audit.read_all"],
        revision: 0,
      }),
    );
    assert.equal(updated.status, 200);
    assert.equal(
      (
        await f.api(
          "GET",
          "/tasks/" + otherTask.body.task_id,
          undefined,
          grant.secret,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await f.api(
          "POST",
          "/tasks/" + otherTask.body.task_id + "/cancel",
          { v: 1 },
          grant.secret,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await f.api(
          "PUT",
          "/api-tokens/" + grant.token.id,
          f.input({ revision: 0 }),
        )
      ).status,
      409,
    );
    assert.equal(
      (
        await f.api(
          "PUT",
          "/api-tokens/" + grant.token.id,
          f.input({ device_scope: [], revision: 1 }),
        )
      ).status,
      200,
    );
    assert.deepEqual(
      (await f.api("GET", "/devices", undefined, grant.secret)).body.devices,
      [],
    );
    assertValid("audit-response", (await f.api("GET", "/audit")).body);
  } finally {
    await f.close();
  }
});

test("API tokens: owner roles, groups, device grants, disabled accounts and forced password changes are checked live", async () => {
  const f = await fixture();
  try {
    const grant = await f.create({
      permissions: ["devices.read", "tasks.execute"],
      device_scope: "*",
    });
    const db = f.store.db;
    db.prepare("DELETE FROM user_roles WHERE user_id=?").run(f.owner.id);
    db.prepare(
      "INSERT INTO user_roles(user_id,role_id) VALUES(?,'business')",
    ).run(f.owner.id);
    db.prepare("UPDATE users SET device_scope='[\"two\"]' WHERE id=?").run(
      f.owner.id,
    );
    assert.deepEqual(
      (
        await f.api("GET", "/devices", undefined, grant.secret)
      ).body.devices.map((d: any) => d.id),
      ["two"],
    );
    assert.equal(
      (await f.api("POST", "/commands", command("two"), grant.secret, "denied"))
        .status,
      403,
    );
    db.prepare(
      "INSERT INTO access_groups(id,name,description,device_scope,created_at,updated_at) VALUES('group','group','','[\"one\"]',1,1)",
    ).run();
    db.prepare(
      "INSERT INTO group_members(group_id,user_id) VALUES('group',?)",
    ).run(f.owner.id);
    db.prepare(
      "INSERT INTO access_roles(id,name,description,permissions,builtin,created_at,updated_at) VALUES('operator','运维','','[\"devices.read\",\"tasks.read\",\"tasks.execute\"]',0,1,1)",
    ).run();
    db.prepare(
      "INSERT INTO group_roles(group_id,role_id) VALUES('group','operator')",
    ).run();
    assert.equal(
      (await f.api("POST", "/commands", command(), grant.secret, "allowed"))
        .status,
      200,
    );
    db.prepare("DELETE FROM group_members WHERE user_id=?").run(f.owner.id);
    assert.equal(
      (
        await f.api(
          "POST",
          "/commands",
          command(),
          grant.secret,
          "denied-again",
        )
      ).status,
      403,
    );
    db.prepare("UPDATE users SET enabled=0 WHERE id=?").run(f.owner.id);
    assert.equal(
      (await f.api("GET", "/me", undefined, grant.secret)).status,
      401,
    );
    db.prepare(
      "UPDATE users SET enabled=1,must_change_password=1 WHERE id=?",
    ).run(f.owner.id);
    assert.equal(
      (await f.api("GET", "/me", undefined, grant.secret)).status,
      401,
    );
    db.prepare("UPDATE users SET must_change_password=0 WHERE id=?").run(
      f.owner.id,
    );
    assert.equal(
      (await f.api("GET", "/me", undefined, grant.secret)).status,
      200,
    );
  } finally {
    await f.close();
  }
});

test("API tokens: API document resolves references, Skill archive and actual Python client work over trusted HTTPS", async () => {
  const f = await fixture();
  try {
    const operator = f.store.seedUser({
      username: "automation",
      password,
      role: "ops",
      deviceScope: ["one"],
    });
    const auth = await f.login(operator.username);
    const grant = await f.create(
      { permissions: ["devices.read", "tasks.execute", "tasks.read"] },
      auth,
    );
    const spec = await f.api("GET", "/openapi.json", undefined, grant.secret);
    assert.equal(spec.status, 200, JSON.stringify(spec.body));
    assert.equal(spec.body.openapi, "3.1.0");
    assert.deepEqual(
      spec.body.components.schemas["terminal-create"].properties.connection_mode
        .enum,
      ["normal"],
    );
    assert.equal(
      spec.body.components.schemas["terminal-create"].properties.connection_mode
        .deprecated,
      true,
    );
    assert.equal(
      spec.body.components.schemas["terminal-create"].properties.account_id,
      undefined,
    );
    assert.equal(
      spec.body.components.schemas["terminal-create"].additionalProperties,
      false,
    );
    function refs(value: any) {
      if (!value || typeof value !== "object") return;
      if (value.$ref) {
        assert.ok(value.$ref.startsWith("#/"), value.$ref);
        let target = spec.body;
        for (const part of value.$ref.slice(2).split("/"))
          target = target?.[part];
        assert.ok(target, value.$ref);
      }
      for (const child of Object.values(value)) refs(child);
    }
    refs(spec.body);
    const base = "/api/v1/devices/{id}/docker/";
    const stacks = base + "stacks",
      stack = stacks + "/{stackId}",
      catalog = "/api/v1/docker/";
    const cert = "/api/v1/cert-center/";
    for (const [method, path, query, request] of [
      ["get", "/api/v1/devices/{id}/host-config"],
      ["get", base + "environment"],
      ["get", base + "containers", ["q", "state", "project"]],
      ["get", base + "containers/{containerId}"],
      [
        "get",
        base + "containers/{containerId}/logs",
        ["tail", "since", "timestamps"],
      ],
      ["get", base + "images"],
      ["get", base + "networks"],
      ["get", base + "volumes"],
      ["get", base + "daemon-config"],
      ["get", catalog + "stacks", ["q", "device_id"]],
      ["get", stacks, ["q"]],
      ["get", stack],
      ["get", stack + "/revisions/{rev}"],
      ["get", catalog + "registries"],
      ["get", catalog + "templates", ["category", "source", "q"]],
      ["get", catalog + "templates/{templateId}"],
      ["post", base + "containers/{containerId}/actions", [], "docker-action"],
      ["post", stacks, [], "docker-stack-request/oneOf/0"],
      ["put", stack, [], "docker-stack-request/oneOf/1"],
      ["post", stack + "/actions", [], "docker-stack-request/oneOf/3"],
      ["post", stack + "/rollback", [], "docker-stack-request/oneOf/2"],
      ["get", cert + "certificates", ["q", "status", "source"]],
      ["get", cert + "certificates/{id}"],
      ["get", cert + "sites", ["device_id", "cert_id", "q"]],
    ] as const) {
      const op = spec.body.paths[path]?.[method];
      assert.ok(op, method + " " + path);
      assert.ok(op.responses[200].content["application/json"].schema.$ref);
      assert.match(op.description, /devices\.read/);
      assert.ok(
        op.description.includes(
          path.startsWith(cert)
            ? "管理员"
            : path.endsWith("host-config")
              ? "metrics.read"
              : request
                ? "docker.manage"
                : "docker.read",
        ),
      );
      const params = (kind: string) =>
        op.parameters.filter((p: any) => p.in === kind);
      assert.deepEqual(
        params("path").map((p: any) => p.name),
        [...path.matchAll(/{(\w+)}/g)].map((m) => m[1]),
      );
      assert.ok(params("path").every((p: any) => p.required));
      assert.deepEqual(
        params("query")
          .map((p: any) => p.name)
          .sort(),
        [...(query ?? [])].sort(),
      );
      if (request) {
        assert.equal(
          op.requestBody.content["application/json"].schema.$ref,
          "#/components/schemas/" + request,
        );
        assert.ok(
          params("header").some(
            (p: any) => p.name === "Idempotency-Key" && p.required,
          ),
        );
      }
    }
    for (const [path, methods] of Object.entries(spec.body.paths)) {
      if (
        path.startsWith(cert) ||
        path.startsWith(catalog + "templates") ||
        path.startsWith(catalog + "registries")
      )
        assert.deepEqual(Object.keys(methods as object), ["get"]);
    }
    assert.equal(spec.body.paths[cert + "dns-providers"], undefined);

    assert.equal(spec.body.paths["/settings/platform-status"], undefined);
    assert.equal(
      spec.body.components.schemas["platform-status"].properties.timeline.items
        .$ref,
      "#/components/schemas/platform-status/$defs/point",
    );
    const archive = await f.api("GET", "/api-skill", undefined, auth);
    assert.equal(archive.status, 200);
    const tar = gunzipSync(archive.body);
    assert.ok(tar.includes(Buffer.from("farhelm-api/scripts/farhelm.py")));
    const archivePath = join(root, "skill.tar.gz");
    writeFileSync(archivePath, archive.body);
    assert.deepEqual(
      execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8" })
        .trim()
        .split("\n")
        .sort(),
      [
        "farhelm-api/SKILL.md",
        "farhelm-api/references/api.md",
        "farhelm-api/requirements-terminal.txt",
        "farhelm-api/scripts/farhelm.py",
        "farhelm-api/scripts/farhelm_terminal.py",
      ],
    );
    await f.app.listen({ host: "127.0.0.1", port: 0 });
    const url = `https://localhost:${(f.app.server.address() as any).port}`;
    const tokenFile = join(root, "token");
    writeFileSync(tokenFile, grant.secret, { mode: 0o600 });
    const env = {
      ...process.env,
      FARHELM_URL: url,
      FARHELM_API_TOKEN: "",
      FARHELM_API_TOKEN_FILE: tokenFile,
      FARHELM_CA_FILE: join(root, "tls/ca.crt"),
    };
    const script = resolve("../../skills/farhelm-api/scripts/farhelm.py");
    const invoke = (args: string[]) =>
      run("python3", [script, ...args], { env, timeout: 15000 });
    const me = JSON.parse((await invoke(["me"])).stdout);
    assert.equal(me.id, operator.id);
    assert.equal(me.api_token_id, grant.token.id);
    assert.equal(
      JSON.parse((await invoke(["devices"])).stdout).devices.length,
      1,
    );
    const task = JSON.parse(
      (
        await invoke([
          "exec",
          "one",
          "--cwd",
          "/tmp",
          "--idempotency-key",
          "python-once",
          "--",
          "/usr/bin/printf",
          "hello world",
        ])
      ).stdout,
    );
    assert.equal(
      JSON.parse(
        (await invoke(["wait", task.task_id, "--seconds", "1"])).stdout,
      ).task_id,
      task.task_id,
    );
    assert.equal(
      JSON.parse((await invoke(["list", "tasks", "--limit", "1"])).stdout).tasks
        .length,
      1,
    );
    await assert.rejects(
      invoke(["request", "GET", "//example.com"]),
      (e: any) => !e.stderr.includes(grant.secret) && /相对 API/.test(e.stderr),
    );
  } finally {
    await f.close();
  }
});

test("API tokens: cross-user recording access requires explicit permission and keeps the device boundary", async () => {
  const f = await fixture();
  try {
    const other = f.store.seedUser({
      username: "other-admin",
      password,
      role: "admin",
      deviceScope: "*",
    });
    const otherLogin = await f.login(other.username);
    for (const [id, device, actor] of [
      ["own", "one", f.owner.id],
      ["other", "one", other.id],
      ["outside", "two", f.owner.id],
    ])
      f.store.db
        .prepare(
          "INSERT INTO terminal_sessions(id,device_id,actor_id,status,cols,rows,created_at,ended_at) VALUES(?,?,?,'CLOSED',80,24,1,2)",
        )
        .run(id!, device!, actor!);
    const grant = await f.create({
      permissions: ["recordings.read", "terminal.connect"],
    });
    assert.deepEqual(
      (
        await f.api("GET", "/terminal-sessions", undefined, grant.secret)
      ).body.sessions.map((s: any) => s.id),
      ["own"],
    );
    for (const id of ["other", "outside"]) {
      assert.equal(
        (
          await f.api(
            "GET",
            `/terminal-sessions/${id}/recording`,
            undefined,
            grant.secret,
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await f.api(
            "POST",
            `/terminal-sessions/${id}/export`,
            { v: 1 },
            grant.secret,
          )
        ).status,
        403,
      );
    }
    assert.equal(
      (
        await f.api(
          "PUT",
          `/api-tokens/${grant.token.id}`,
          f.input({ revision: 0 }),
          otherLogin,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await f.api(
          "PUT",
          `/api-tokens/${grant.token.id}`,
          f.input({
            revision: 0,
            permissions: [
              "recordings.read",
              "recordings.read_all",
              "terminal.connect",
            ],
          }),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await f.api(
          "GET",
          "/terminal-sessions/other/recording",
          undefined,
          grant.secret,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await f.api(
          "POST",
          "/terminal-sessions/other/close",
          { v: 1 },
          grant.secret,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await f.api(
          "GET",
          "/terminal-sessions/outside/recording",
          undefined,
          grant.secret,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await f.api(
          "POST",
          `/api-tokens/${grant.token.id}/revoke`,
          { v: 1 },
          otherLogin,
        )
      ).status,
      200,
    );
    const record = (await f.api("GET", "/audit")).body.audit.find(
      (a: any) => a.action === "api_token.revoked",
    );
    assert.equal(record.actor_id, other.id);
    assert.equal(record.detail.owner_id, f.owner.id);
  } finally {
    await f.close();
  }
});

test("API tokens: audit storage failures roll back grants and revocation and prevent read response disclosure", async () => {
  const f = await fixture();
  try {
    const grant = await f.create();
    f.store.db.exec(
      "CREATE TRIGGER fail_token_audit BEFORE INSERT ON audit WHEN NEW.action LIKE 'api_token.%' BEGIN SELECT RAISE(ABORT,'test storage failure'); END;",
    );
    assert.equal((await f.api("POST", "/api-tokens", f.input())).status, 500);
    assert.equal(
      (f.store.db.prepare("SELECT count(*) AS n FROM api_tokens").get() as any)
        .n,
      1,
    );
    assert.equal(
      (await f.api("POST", `/api-tokens/${grant.token.id}/revoke`, { v: 1 }))
        .status,
      500,
    );
    assert.equal(
      (
        f.store.db
          .prepare("SELECT revoked_at FROM api_tokens WHERE id=?")
          .get(grant.token.id) as any
      ).revoked_at,
      null,
    );
    const read = await f.api("GET", "/devices", undefined, grant.secret);
    assert.equal(read.status, 503);
    assert.deepEqual(read.body, { v: 1, error: "AUDIT_STORAGE_FAILURE" });
    f.store.db.exec("DROP TRIGGER fail_token_audit");
    assert.equal(
      (await f.api("GET", "/devices", undefined, grant.secret)).status,
      200,
    );
  } finally {
    await f.close();
  }
});

test("API tokens: malformed JSON and deployment-mode rejections retain token identity in audit", async () => {
  const f = await fixture();
  try {
    const grant = await f.create({ permissions: ["tasks.execute"] });
    const malformed = await f.app.inject({
      method: "POST",
      url: "/api/v1/commands",
      headers: {
        authorization: "Bearer " + grant.secret,
        "content-type": "application/json",
      },
      payload: "{",
    });
    assert.equal(malformed.statusCode, 400);
    let rows = (await f.api("GET", "/audit")).body.audit;
    assert.ok(
      rows.some(
        (a: any) =>
          a.action === "api_token.request" &&
          a.detail.status_code === 400 &&
          a.context.api_token_id === grant.token.id,
      ),
    );
    const isolated = await buildServer({
      dataDir: mkdtempSync(join(root, "http-")),
      deviceAccess: "ssh-only",
      webEnabled: true,
      webProtocol: "http",
      adminUsername: "admin",
      adminPassword: password,
    });
    try {
      const login = (
        await isolated.app.inject({
          method: "POST",
          url: "/api/v1/login",
          payload: { username: "admin", password },
        })
      ).json();
      const headers = { authorization: "Bearer " + login.access_token };
      const created = (
        await isolated.app.inject({
          method: "POST",
          url: "/api/v1/api-tokens",
          headers,
          payload: f.input({
            permissions: ["tasks.execute"],
            device_scope: [],
          }),
        })
      ).json();
      const rejected = await isolated.app.inject({
        method: "POST",
        url: "/api/v1/commands",
        headers: { authorization: "Bearer " + created.secret },
        payload: command(),
      });
      assert.equal(rejected.statusCode, 403);
      assert.equal(rejected.json().error, "AGENT_ACCESS_DISABLED");
      rows = (
        await isolated.app.inject({
          method: "GET",
          url: "/api/v1/audit",
          headers,
        })
      ).json().audit;
      assert.ok(
        rows.some(
          (a: any) =>
            a.action === "api_token.request" &&
            a.detail.status_code === 403 &&
            a.context.api_token_id === created.token.id,
        ),
      );
      assert.ok(
        rows.some(
          (a: any) =>
            a.action === "authorization.denied" &&
            a.actor_id === login.user.id &&
            a.context.source === "api",
        ),
      );
    } finally {
      await isolated.close();
    }
  } finally {
    await f.close();
  }
});

test("API Skill client: redirects never forward credentials and uncertain writes are never automatically retried", async () => {
  let reachedTarget = 0,
    writes = 0;
  const http = createServer((req, res) => {
    if (req.url === "/api/v1/me") {
      res.writeHead(302, { location: "/target" });
      res.end();
    } else if (req.url === "/target") {
      reachedTarget++;
      res.end("unexpected");
    } else {
      writes++;
      req.socket.destroy();
    }
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  try {
    const secret = "fh_api_" + "a".repeat(43);
    const env = {
      ...process.env,
      FARHELM_URL: `http://127.0.0.1:${(http.address() as any).port}`,
      FARHELM_API_TOKEN_FILE: "",
      FARHELM_API_TOKEN: secret,
      FARHELM_CA_FILE: "",
    };
    const script = resolve("../../skills/farhelm-api/scripts/farhelm.py");
    await assert.rejects(
      run("python3", [script, "me"], { env }),
      (e: any) => /重定向/.test(e.stderr) && !e.stderr.includes(secret),
    );
    assert.equal(reachedTarget, 0);
    await assert.rejects(
      run(
        "python3",
        [
          script,
          "exec",
          "one",
          "--cwd",
          "/tmp",
          "--idempotency-key",
          "single-attempt",
          "--",
          "/usr/bin/uptime",
        ],
        { env },
      ),
      (e: any) => !e.stderr.includes(secret),
    );
    assert.equal(writes, 1);
  } finally {
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

function socket(url: string, headers: Record<string, string>) {
  const ws = new WebSocket(url, { ca, headers });
  const messages: any[] = [];
  ws.on("error", () => {});
  ws.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
  const send = (type: string, body: unknown) =>
    ws.send(JSON.stringify({ v: 1, type, body }));
  async function wait(type: string) {
    const end = Date.now() + 4000;
    while (Date.now() < end) {
      const index = messages.findIndex((m) => m.type === type);
      if (index >= 0) return messages.splice(index, 1)[0].body;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw Error("Missing " + type);
  }
  return { ws, send, wait, messages };
}
test("API tokens: non-admin operator tickets, recorded output, immediate revocation and expiry preserve authorization", async () => {
  const f = await fixture();
  const sockets: WebSocket[] = [];
  try {
    await f.app.listen({ host: "127.0.0.1", port: 0 });
    const origin = `https://localhost:${(f.app.server.address() as any).port}`,
      wsUrl = origin.replace("https:", "wss:");
    const agentToken = token();
    f.store.db
      .prepare(
        "INSERT INTO device_tokens(token_hash,device_id,expires_at,scope) VALUES(?,'one',?,'agent-control-output')",
      )
      .run(hash(agentToken), Date.now() + 60000);
    const agent = socket(wsUrl + "/agent/ws", {
      authorization: "Bearer " + agentToken,
    });
    sockets.push(agent.ws);
    await once(agent.ws, "open");
    agent.send("agent.hello", {
      agent_version: "token-protocol-test",
      capabilities: ["terminal.pty.v1", "terminal.policy.v1"],
    });
    for (let n = 0; n < 50; n++) {
      if (
        (await f.api("GET", "/devices")).body.devices.find(
          (d: any) => d.id === "one",
        ).control_online
      )
        break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const operator = f.store.seedUser({
      username: "operator",
      password,
      role: "ops",
      deviceScope: ["one"],
    });
    const auth = await f.login(operator.username);
    const grant = await f.create(
      { permissions: ["terminal.connect", "recordings.read"] },
      auth,
    );
    const body = { v: 1, device_id: "one", cols: 80, rows: 24 };
    const denied = await f.api(
      "POST",
      "/terminal-sessions",
      { ...body, device_id: "two" },
      grant.secret,
    );
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, "DEVICE_SCOPE_DENIED");
    const removed = await f.api(
      "POST",
      "/terminal-sessions",
      { ...body, account_id: "legacy" },
      grant.secret,
    );
    assert.equal(removed.status, 400);
    assert.equal(removed.body.error, "ACCOUNT_CONNECTION_REMOVED");
    const created = await f.api(
      "POST",
      "/terminal-sessions",
      body,
      grant.secret,
    );
    assert.equal(created.status, 200);
    const client = socket(wsUrl + "/api/v1/terminal/ws", { origin });
    sockets.push(client.ws);
    await once(client.ws, "open");
    client.send("terminal.attach", {
      session_id: created.body.session_id,
      ticket: created.body.ticket,
    });
    const id = (await agent.wait("terminal.open")).session_id;
    agent.send("terminal.opened", { session_id: id });
    await client.wait("terminal.ready");
    const data = Buffer.from("token recording\r\n").toString("base64");
    agent.send("terminal.output", { session_id: id, seq: 1, data });
    assert.equal((await client.wait("terminal.output")).data, data);
    const recorded = await f.api(
      "GET",
      `/terminal-sessions/${id}/recording`,
      undefined,
      grant.secret,
    );
    assert.ok(
      recorded.body.events.some(
        (e: any) => e.kind === "output" && e.data.data === data,
      ),
    );
    const unused = await f.api(
      "POST",
      "/terminal-sessions",
      body,
      grant.secret,
    );
    assert.equal(
      (
        await f.api(
          "POST",
          `/api-tokens/${grant.token.id}/revoke`,
          { v: 1 },
          auth,
        )
      ).status,
      200,
    );
    await agent.wait("terminal.close");
    await client.wait("terminal.closed");
    const replay = socket(wsUrl + "/api/v1/terminal/ws", { origin });
    sockets.push(replay.ws);
    await once(replay.ws, "open");
    replay.send("terminal.attach", {
      session_id: unused.body.session_id,
      ticket: unused.body.ticket,
    });
    await once(replay.ws, "close");
    assert.equal(
      (
        await f.api(
          "GET",
          `/terminal-sessions/${id}/recording`,
          undefined,
          grant.secret,
        )
      ).status,
      401,
    );
    assert.ok(
      (
        await f.api("GET", `/terminal-sessions/${id}/recording`)
      ).body.events.some((e: any) => e.kind === "output"),
    );
    const expiring = await f.create(
      { permissions: ["terminal.connect"] },
      auth,
    );
    const pending = await f.api(
      "POST",
      "/terminal-sessions",
      body,
      expiring.secret,
    );
    f.store.db
      .prepare("UPDATE api_tokens SET expires_at=0 WHERE id=?")
      .run(expiring.token.id);
    const stale = socket(wsUrl + "/api/v1/terminal/ws", { origin });
    sockets.push(stale.ws);
    await once(stale.ws, "open");
    stale.send("terminal.attach", {
      session_id: pending.body.session_id,
      ticket: pending.body.ticket,
    });
    await once(stale.ws, "close");
  } finally {
    for (const ws of sockets) ws.terminate();
    await f.close();
  }
});

test("API tokens: lightweight device options stay scoped and execution choices need explicit permission", async () => {
  const f = await fixture();
  try {
    const grant = await f.create();
    const r = await f.api("GET", "/device-options", undefined, grant.secret);
    assert.equal(r.status, 200);
    assertValid("device-options-response", r.body);
    assert.deepEqual(
      r.body.devices.map((d: any) => d.id),
      ["one"],
    );
    const lookup = await f.api(
      "GET",
      "/device-options?ids=" +
        encodeURIComponent(JSON.stringify(["one", "two"])),
      undefined,
      grant.secret,
    );
    assert.deepEqual(
      lookup.body.devices.map((d: any) => d.id),
      ["one"],
    );
    assert.equal(
      (
        await f.api(
          "GET",
          "/device-options?purpose=exec",
          undefined,
          grant.secret,
        )
      ).status,
      403,
    );
    const exec = await f.create({
      permissions: ["devices.read", "tasks.execute"],
    });
    assert.equal(
      (
        await f.api(
          "GET",
          "/device-options?purpose=exec",
          undefined,
          exec.secret,
        )
      ).body.devices.length,
      1,
    );
    assert.equal(
      (await f.api("POST", `/api-tokens/${grant.token.id}/revoke`, { v: 1 }))
        .status,
      200,
    );
    assert.equal(
      (await f.api("GET", "/device-options", undefined, grant.secret)).status,
      401,
    );
  } finally {
    await f.close();
  }
});

test("host metrics require explicit current permissions, preserve v1 hello and discard superseded observations", async () => {
  const f = await fixture();
  const agents: WebSocket[] = [];
  try {
    const restricted = await f.create();
    const grant = await f.create({
      permissions: ["devices.read", "metrics.read"],
    });
    const read = (path: string, auth = grant.secret) =>
      f.api("GET", path, undefined, auth);
    assert.equal((await read("/devices/two/system")).status, 403);
    assert.equal(
      (await read("/devices/one/metrics", restricted.secret)).status,
      403,
    );
    assert.equal(
      (await read("/devices/one", restricted.secret)).body.host,
      undefined,
    );
    assert.equal((await read("/devices/one/system")).body.status, "offline");
    assert.equal(
      (
        await f.api(
          "POST",
          "/devices/one/metrics/collect",
          { v: 1 },
          grant.secret,
        )
      ).status,
      409,
    );
    const spec = (await read("/openapi.json")).body;
    assert.ok(
      spec.paths["/api/v1/devices/{id}/metrics"].get.description.includes(
        "metrics.read",
      ),
    );
    const port = await f.app.listen({ host: "127.0.0.1", port: 0 });
    const key = token();
    f.store.db
      .prepare(
        "INSERT INTO device_tokens(token_hash,device_id,expires_at,scope) VALUES(?,'one',?,'agent-control-output')",
      )
      .run(hash(key), Date.now() + 60000);
    const open = async (enabled: boolean) => {
      const client = socket(port.replace("https:", "wss:") + "/agent/ws", {
        authorization: "Bearer " + key,
        ...(enabled ? { "x-farhelm-host-metrics": "v1" } : {}),
      });
      agents.push(client.ws);
      await once(client.ws, "open");
      client.send("agent.hello", {
        agent_version: "v1",
        server_url: port,
        capabilities: ["agent.address.v1", ...Array(15).fill("other")],
      });
      await client.wait("agent.address.ready");
      return client;
    };
    const legacy = await open(false);
    assert.equal(
      (await read("/devices/one/metrics")).body.status,
      "unsupported",
    );
    assert.ok(!legacy.messages.some((m) => m.type === "agent.metrics.start"));
    legacy.send("agent.metrics.sample", {});
    assert.equal((await legacy.wait("error")).code, "METRICS_NOT_NEGOTIATED");
    const agent = await open(true);
    assert.deepEqual(await agent.wait("agent.metrics.start"), {});
    const sample = JSON.parse(
      readFileSync(
        new URL(
          "../../../contracts/v1/fixtures/valid/agent-metrics-sample.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    agent.send(sample.type, sample.body);
    agent.send("agent.metrics.sample", { seq: -1 });
    await agent.wait("error");
    const system = await read("/devices/one/system"),
      metrics = await read("/devices/one/metrics");
    assertValid("device-system-response", system.body);
    assertValid("device-metrics-response", metrics.body);
    assert.deepEqual(metrics.body.metrics, sample.body.metrics);
    for (const path of ["metrics/disks", "metrics/interfaces", "disk/mounts"]) {
      assert.equal(
        (await read("/devices/one/" + path, restricted.secret)).status,
        403,
      );
      assert.equal((await read("/devices/two/" + path)).status, 403);
    }
    assert.equal(
      (await read("/devices/one/metrics/disks")).body.status,
      "unsupported",
    );
    assert.ok(!agent.messages.some((m) => m.type === "agent.resources.start"));
    assert.deepEqual(system.body.system, sample.body.system);
    const past = await read(
      "/devices/one/metrics/history?range=15m&metrics=cpu_percent",
    );
    assertValid("metric-history", past.body);
    assert.equal(past.body.series[0].last, sample.body.metrics.cpu_percent);
    assert.equal((await read("/devices/two/metrics/history")).status, 403);
    assert.equal(
      (await read("/devices/one/metrics/summary", restricted.secret)).status,
      403,
    );
    assert.equal(
      (await read("/devices/one/metrics/history?range=30d")).status,
      400,
    );
    for (const field of ["system", "metrics", "history"]) {
      const result = await run(
        "python3",
        [
          resolve("../../skills/farhelm-api/scripts/farhelm.py"),
          field,
          "one",
          ...(field === "history"
            ? ["--range", "24h", "--metrics", "cpu_percent", "--summary"]
            : []),
        ],
        {
          env: {
            ...process.env,
            FARHELM_URL: port,
            FARHELM_CA_FILE: join(root, "tls/ca.crt"),
            FARHELM_API_TOKEN_FILE: "",
            FARHELM_API_TOKEN: grant.secret,
          },
          timeout: 15000,
        },
      );
      if (field === "history") {
        const summary = JSON.parse(result.stdout);
        assertValid("metric-history", summary);
        assert.equal(summary.series[0].last, sample.body.metrics.cpu_percent);
        assert.deepEqual(summary.series[0].points, []);
      } else
        assert.deepEqual(JSON.parse(result.stdout)[field], sample.body[field]);
    }
    const list = await read("/devices");
    assertValid("devices-response", list.body);
    assert.deepEqual(list.body.devices[0].host.metrics, metrics.body.metrics);
    assert.equal(
      (await read("/devices", restricted.secret)).body.devices[0].host,
      undefined,
    );
    const fresh = await open(true);
    await fresh.wait("agent.metrics.start");
    assert.equal((await read("/devices/one/system")).body.status, "waiting");
    f.store.db
      .prepare(
        "UPDATE access_roles SET permissions='[\"devices.read\"]' WHERE id='admin'",
      )
      .run();
    assert.equal((await read("/devices/one/metrics")).status, 403);
    assert.equal((await read("/devices/one")).body.host, undefined);
  } finally {
    for (const ws of agents) ws.terminate();
    await f.close();
  }
});

test("a token revoked during an SSH observation receives no data, and the collection is audited", async (t) => {
  const f = await fixture();
  try {
    const device = await f.api("POST", "/ssh-devices", {
      v: 1,
      name: "fixture",
      ssh: {
        host: "127.0.0.1",
        port: 22,
        username: "tester",
        fingerprint: "SHA256:" + "A".repeat(43),
        auth_method: "password",
      },
      ssh_password: token(),
    });
    assert.equal(device.status, 200);
    const id = device.body.device_id;
    const grant = await f.create({
      permissions: ["devices.read", "metrics.read"],
      device_scope: [id],
    });
    const target = t.mock.method(
      SshTargets.prototype,
      "readSnapshot",
      async () => {
        const revoked = await f.api(
          "POST",
          "/api-tokens/" + grant.token.id + "/revoke",
          { v: 1 },
        );
        assert.equal(revoked.status, 200);
        return [
          "observed-host",
          "Linux",
          "6.1",
          "aarch64",
          "",
          "1 0 0 1 0 0 0 0",
          "4",
          "END",
          "1.00",
          "2 0 0 2 0 0 0 0",
          "4",
          "END",
          "2.00",
          "0 0 0",
          "8192 1000 0 0",
        ].join("\n");
      },
    );
    const result = await f.api(
      "POST",
      "/devices/" + id + "/metrics/collect",
      { v: 1 },
      grant.secret,
    );
    assert.equal(target.mock.callCount(), 1);
    assert.equal(result.status, 401);
    assert.equal(result.body.host, undefined);
    assert.equal(
      (await f.api("GET", "/devices/" + id + "/system")).body.system.hostname,
      "observed-host",
    );
    const events = (await f.api("GET", "/audit")).body.audit;
    for (const action of [
      "device.metrics_requested",
      "device.metrics_collected",
    ]) {
      const event = events.find((e: any) => e.action === action);
      assertValid("audit", event);
      assert.ok(!JSON.stringify(event).includes("observed-host"));
    }
  } finally {
    await f.close();
  }
});

test("process signals require explicit grants and scope", async () => {
  const f = await fixture();
  try {
    for (const permissions of [
      ["processes.read"],
      ["devices.read", "processes.read", "processes.force_terminate"],
      ["devices.read", "processes.force_terminate"],
    ]) {
      assert.ok(
        (await f.api("POST", "/api-tokens", f.input({ permissions }))).status >=
          400,
      );
    }
    const basic = await f.create();
    const path = "/devices/one/processes";
    const spec = (await f.api("GET", "/openapi.json")).body;
    const published = Object.keys(spec.paths).filter((p) =>
      p.includes("/devices/{id}/processes"),
    );
    assert.equal(published.length, 8);
    for (const p of published) {
      const operation = spec.paths[p].get ?? spec.paths[p].post;
      assert.match(operation.description, /devices\.read.*processes\.read/);
    }
    assert.equal(
      (await f.api("GET", path, undefined, basic.secret)).status,
      403,
    );
    const viewer = await f.create({
      permissions: ["devices.read", "processes.read"],
    });
    assert.equal(
      (await f.api("GET", path, undefined, viewer.secret)).body.error,
      "AGENT_OFFLINE",
    );
    assert.equal(
      (await f.api("GET", "/devices/two/processes", undefined, viewer.secret))
        .status,
      403,
    );
    for (const op of ["prepare", "terminate"])
      assert.equal(
        (
          await f.api(
            "POST",
            path + "/" + "a".repeat(32) + "/" + op,
            { v: 1 },
            viewer.secret,
          )
        ).status,
        403,
      );
  } finally {
    await f.close();
  }
});

test("network inspection, peers and diagnosis require separate grants", async () => {
  const f = await fixture();
  try {
    const basic = await f.create(),
      reader = await f.create({
        permissions: ["devices.read", "network.inspect"],
      });
    const base = "/devices/one/network/";
    assert.equal(
      (await f.api("GET", base + "overview", undefined, basic.secret)).status,
      403,
    );
    const r = await f.api("GET", base + "overview", undefined, reader.secret);
    assert.equal(r.status, 200);
    assertValid("network-overview", r.body);
    assert.equal(
      (
        await f.api(
          "GET",
          "/devices/two/network/overview",
          undefined,
          reader.secret,
        )
      ).status,
      403,
    );
    for (const path of [
      "connections/peers",
      "connections/processes",
      "diagnostics",
      "timeline",
    ])
      assert.equal(
        (await f.api("GET", base + path, undefined, reader.secret)).status,
        403,
      );
    const diagnostic = await f.create({
      permissions: [
        "devices.read",
        "network.inspect",
        "network.diagnose",
        "network.peers",
      ],
    });
    assert.equal(
      (await f.api("GET", base + "diagnostics", undefined, diagnostic.secret))
        .status,
      200,
    );
    assert.equal(
      (
        await f.api(
          "GET",
          base + "connections/peers",
          undefined,
          diagnostic.secret,
        )
      ).body.error,
      "AGENT_OFFLINE",
    );
    assert.equal(
      (
        await f.api(
          "GET",
          "/devices/two/network/diagnostics",
          undefined,
          diagnostic.secret,
        )
      ).status,
      403,
    );
    const spec = (await f.api("GET", "/openapi.json")).body;
    for (const part of [
      "diagnostics",
      "diagnostics/{run}",
      "connections/peers",
    ])
      assert.ok(spec.paths["/api/v1/devices/{id}/network/" + part].get);
    await f.api("POST", "/api-tokens/" + reader.token.id + "/revoke", { v: 1 });
    assert.equal(
      (await f.api("GET", base + "overview", undefined, reader.secret)).status,
      401,
    );
  } finally {
    await f.close();
  }
});

const dockerRead = ["devices.read", "docker.read"];
const dockerManage = [...dockerRead, "docker.manage"];
const dockerBase = "/devices/one/docker/";
const stacks = dockerBase + "stacks";
const action = dockerBase + "containers/demo/actions";

test("Docker token dependencies apply on create and edit and track owner grants", async (t) => {
  const f = await fixture();
  t.after(f.close);
  const grant = await f.create({
    permissions: dockerManage,
    device_scope: "*",
  });
  const list = (await f.api("GET", "/api-tokens")).body;
  assertValid("api-tokens-response", list);
  for (const id of dockerManage)
    assert.ok(list.permissions.some((p: any) => p.id === id));
  for (const permissions of [
    ["devices.read", "docker.manage"],
    ["docker.read"],
  ]) {
    for (const edit of [false, true]) {
      const r = await f.api(
        edit ? "PUT" : "POST",
        edit ? "/api-tokens/" + grant.token.id : "/api-tokens",
        f.input({ permissions, ...(edit ? { revision: 0 } : {}) }),
      );
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "TOKEN_PERMISSION_DEPENDENCY");
    }
  }
  const get = (url: string) => f.api("GET", url, undefined, grant.secret);
  assert.equal((await get("/me")).body.role, "ops");
  const db = f.store.db;
  db.prepare("DELETE FROM user_roles WHERE user_id=?").run(f.owner.id);
  db.prepare(
    "INSERT INTO access_roles(id,name,description,permissions,builtin,created_at,updated_at) VALUES('docker','docker','',?,0,1,1)",
  ).run(JSON.stringify(dockerManage));
  db.prepare("INSERT INTO user_roles VALUES(?, 'docker')").run(f.owner.id);
  db.prepare("UPDATE users SET device_scope=? WHERE id=?").run(
    '["two"]',
    f.owner.id,
  );
  assert.equal((await get(stacks)).body.error, "DEVICE_SCOPE_DENIED");
  const other = "/devices/two/docker/stacks";
  assert.equal((await get(other)).status, 200);
  db.prepare("UPDATE access_roles SET permissions=? WHERE id='docker'").run(
    JSON.stringify(dockerRead),
  );
  assert.equal(
    (await f.api("POST", other, { v: 1 }, grant.secret, "deny")).body.error,
    "PERMISSION_DENIED",
  );
  assert.equal(
    (
      await f.api(
        "POST",
        "/api-tokens",
        f.input({ permissions: dockerManage, device_scope: ["two"] }),
      )
    ).body.error,
    "TOKEN_PERMISSION_EXCEEDS_OWNER",
  );
  db.exec(
    `UPDATE access_roles SET permissions='["devices.read","docker.manage"]' WHERE id='docker'`,
  );
  assert.equal(
    (await f.api("POST", other, { v: 1 }, grant.secret, "deny")).status,
    403,
  );
  assert.equal((await get(other)).status, 403);
});

test("certificate and HTTPS reads require a current admin owner and scope deployments, sites and gateways", async (t) => {
  const f = await fixture();
  t.after(f.close);
  const { db } = f.store;
  const certs = "/cert-center/certificates",
    sites = "/cert-center/sites",
    dns = "/cert-center/dns-providers";
  const shared = randomUUID(),
    outside = randomUUID(),
    siteOnly = randomUUID(),
    unused = randomUUID();
  for (const [name, id] of Object.entries({
    shared,
    outside,
    siteOnly,
    unused,
  }))
    db.prepare(
      `INSERT INTO managed_certificates(id,name,source,domains_json,auto_renew,status,created_at,updated_at)
      VALUES(?,?,'manual','["test.example.com"]',0,'pending',1,1)`,
    ).run(id, name);
  for (const device of ["one", "two"]) {
    const rootId = randomUUID();
    db.prepare(
      "INSERT INTO file_roots VALUES(?,?,'TLS','/srv/certs','1:2',NULL,'[]',1)",
    ).run(rootId, device);
    db.prepare(
      "INSERT INTO https_proxy_gateways(device_id,root_id,created_at,updated_at) VALUES(?,?,1,1)",
    ).run(device, rootId);
    db.prepare(
      `INSERT INTO https_proxy_sites(id,device_id,cert_id,domain,upstream,created_at,updated_at)
      VALUES(?,?,?,'test.example.com','host.docker.internal:8080',1,1)`,
    ).run(randomUUID(), device, device === "one" ? siteOnly : outside);
    db.prepare(
      `INSERT INTO cert_deployments(id,cert_id,device_id,root_id,actor_id,target_dir,reload_kind,last_status,created_at,updated_at)
      VALUES(?,?,?,?,?,'ssl/site','none',?,1,1)`,
    ).run(
      randomUUID(),
      shared,
      device,
      rootId,
      f.owner.id,
      device === "one" ? "succeeded" : "failed",
    );
  }
  const limited = (await f.create()).secret,
    all = (await f.create({ device_scope: "*" })).secret,
    empty = (await f.create({ device_scope: [] })).secret,
    missing = (await f.create({ permissions: ["tasks.read"] })).secret;
  f.store.seedUser({
    username: "viewer",
    password,
    role: "business",
    deviceScope: "*",
  });
  const viewer = (await f.create({}, await f.login("viewer"))).secret;
  const read = async (path: string, auth = limited) => {
    const r = await f.api("GET", path, undefined, auth);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assertValid("cert-center-response", r.body);
    return r.body;
  };
  const detail = certs + "/" + shared;
  for (const url of [certs, detail, sites]) {
    assert.deepEqual(await read(url, all), await read(url, f.admin));
    for (const [auth, error] of [
      [viewer, "ADMIN_REQUIRED"],
      [missing, "PERMISSION_DENIED"],
    ]) {
      const r = await f.api("GET", url, undefined, auth);
      assert.equal(r.status, 403);
      assert.equal(r.body.error, error);
    }
  }
  assert.equal((await read(certs, all)).items.length, 4);
  assert.equal((await read(detail, all)).certificate.deployment_count, 2);
  assert.equal((await read(sites, all)).gateways.length, 2);
  assert.deepEqual((await read(certs, empty)).items, []);
  assert.deepEqual(await read(sites, empty), { v: 1, items: [], gateways: [] });
  const items = (await read(certs + "?source=manual&status=pending")).items;
  assert.deepEqual(
    items.map((c: any) => c.id).sort(),
    [shared, siteOnly].sort(),
  );
  assert.equal(items.find((c: any) => c.id === shared).deployment_count, 1);
  assert.equal(
    items.find((c: any) => c.id === shared).deployment_status,
    "succeeded",
  );
  const c = (await read(detail)).certificate;
  assert.equal(c.deployment_count, 1);
  assert.deepEqual(
    c.deployments.map((d: any) => d.device_id),
    ["one"],
  );
  assert.deepEqual(
    (await read(certs + "/" + siteOnly)).certificate.deployments,
    [],
  );
  for (const id of [outside, unused, randomUUID()]) {
    const r = await f.api("GET", certs + "/" + id, undefined, limited);
    assert.equal(r.status, 404);
    assert.equal(r.body.error, "CERT_NOT_FOUND");
  }
  const scoped = await read(sites);
  assert.deepEqual(
    scoped.items.map((r: any) => r.device_id),
    ["one"],
  );
  assert.deepEqual(
    scoped.gateways.map((r: any) => r.device_id),
    ["one"],
  );
  assert.deepEqual(
    await read(sites + "?device_id=one&q=test&cert_id=" + siteOnly),
    scoped,
  );
  const denied = await f.api(
    "GET",
    sites + "?device_id=two",
    undefined,
    limited,
  );
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, "DEVICE_SCOPE_DENIED");
  assert.equal((await f.api("GET", dns, undefined, all)).status, 403);
  const targets = detail + "/deployments",
    gateway = "/cert-center/gateways/one";
  for (const [method, urls] of Object.entries({
    POST: [
      dns,
      certs,
      detail + "/issue",
      detail + "/deploy",
      targets,
      targets + "/x/deploy",
      sites,
      gateway + "/sync",
    ],
    PUT: [dns + "/x", detail, targets + "/x", sites + "/x", gateway],
    DELETE: [dns + "/x", detail, targets + "/x", sites + "/x"],
  }))
    for (const url of urls) {
      const r = await f.api(method, url, { v: 1 }, all);
      assert.equal(r.status, 403, url);
      assert.equal(r.body.error, "INTERACTIVE_LOGIN_REQUIRED", url);
    }
  db.prepare("UPDATE user_roles SET role_id='business' WHERE user_id=?").run(
    f.owner.id,
  );
  assert.equal(
    (await f.api("GET", certs, undefined, all)).body.error,
    "ADMIN_REQUIRED",
  );
});

function validFixture(name: string) {
  return JSON.parse(
    readFileSync(
      new URL(
        "../../../contracts/v1/fixtures/valid/" + name + ".json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}

async function operationAgent(
  f: Awaited<ReturnType<typeof fixture>>,
  headers: Record<string, string>,
) {
  const url = await f.app.listen({ host: "127.0.0.1", port: 0 });
  const key = token();
  f.store.db
    .prepare(
      "INSERT INTO device_tokens(token_hash,device_id,expires_at,scope) VALUES(?,'one',?,'agent-control-output')",
    )
    .run(hash(key), Date.now() + 120000);
  const authorization = "Bearer " + key;
  const agent = socket(url.replace("https:", "wss:") + "/agent/ws", {
    authorization,
    ...headers,
  });
  await once(agent.ws, "open");
  agent.send("agent.hello", {
    agent_version: "v1",
    server_url: url,
    capabilities: ["agent.address.v1"],
  });
  await agent.wait("agent.address.ready");
  return { ...agent, authorization, url };
}
async function dockerAgent(f: Awaited<ReturnType<typeof fixture>>) {
  const agent = await operationAgent(f, {
    "x-farhelm-docker-read": "v1",
    "x-farhelm-docker-manage": "v1",
    "x-farhelm-docker-compose": "v1",
    "x-farhelm-docker-config": "v1",
    "x-farhelm-host-config": "v1",
  });
  const { authorization } = agent;
  const bundle = (id: string) =>
    f.app.inject({
      method: "GET",
      url: "/api/agent/tasks/" + id + "/docker-bundle",
      headers: { authorization },
    });
  async function finish(id: string, compose: boolean) {
    let task = await agent.wait("task.assign");
    while (task.task_id !== id) task = await agent.wait("task.assign");
    assertValid("task", task);
    if (task.bundle_sha256) {
      const res = await bundle(id);
      assert.equal(res.statusCode, 200);
      assertValid("docker-bundle", res.json());
      assert.equal(hash(res.body), task.bundle_sha256);
      assert.equal((await bundle(id)).statusCode, 410);
    }
    const bytes = Buffer.from("ok"),
      ref = { sha256: hash(bytes), size: bytes.length };
    if (compose) {
      const res = await f.app.inject({
        method: "PUT",
        url: "/api/agent/tasks/" + id + "/artifacts/" + ref.sha256,
        headers: { authorization, "content-type": "application/octet-stream" },
        payload: bytes,
      });
      assert.equal(res.statusCode, 200, res.body);
    }
    const at = Date.now();
    const result = {
      status: "SUCCEEDED",
      started_at: at,
      finished_at: at,
      audit_complete: true,
      ...(compose
        ? {
            exit_code: 0,
            reason: null,
            cleanup: "process_group",
            stdout: ref,
            stderr: ref,
          }
        : { docker_result: "done" }),
    };
    for (const [i, kind] of ["accepted", "started", "finished"].entries()) {
      const event = {
        task_id: id,
        event_id: randomUUID(),
        at,
        kind,
        seq: i + 1,
        payload: kind === "finished" ? result : {},
      };
      agent.send("task.event", event);
      assert.equal((await agent.wait("event.ack")).event_id, event.event_id);
    }
    assert.equal(f.store.task(id).status, "SUCCEEDED");
    return task;
  }
  return { ...agent, bundle, finish };
}

test("host config and Docker queries use scoped tokens and revalidate after Agent replies", async (t) => {
  const f = await fixture();
  const agent = await dockerAgent(f);
  t.after(async () => {
    agent.ws.terminate();
    await f.close();
  });
  const grant = await f.create({
    permissions: [...dockerRead, "metrics.read"],
  });
  const basic = await f.create();
  const get = (url: string, auth = grant.secret) =>
    f.api("GET", url, undefined, auth);
  const host = "/devices/one/host-config";
  for (const url of [host, dockerBase + "environment"]) {
    assert.equal(
      (await get(url, basic.secret)).body.error,
      "PERMISSION_DENIED",
    );
    assert.equal(
      (await get(url.replace("/one/", "/two/"))).body.error,
      "DEVICE_SCOPE_DENIED",
    );
  }
  const pending = get(host);
  const { request_id } = await agent.wait("server.host_config.read");
  agent.send("agent.host_config.result", {
    request_id,
    data: validFixture("host-config-result").body.data,
  });
  assertValid("host-config-response", (await pending).body);
  const row = {
    id: "abc123",
    name: "demo",
    image: "demo:1",
    state: "running",
    status: "Up",
    created_at: 1,
    ports: [],
    compose_project: "api",
    compose_service: "web",
    managed: true,
    health: null,
  };
  const { v, device_id, ...environment } = validFixture("docker-response");
  for (const [path, kind, data] of [
    ["environment", "environment", environment],
    [
      "containers?q=demo&state=running&project=api",
      "containers",
      { items: [row] },
    ],
    [
      "containers/demo",
      "detail",
      {
        ...row,
        mounts: [],
        networks: [],
        restart_policy: "always",
        started_at: null,
        env: ["PASSWORD=hidden"],
      },
    ],
    [
      "containers/demo/logs?tail=3&since=1&timestamps=true",
      "logs",
      validFixture("docker-result").body.data,
    ],
    ["images", "images", { items: [] }],
    ["volumes", "volumes", { items: [] }],
    ["networks", "networks", { items: [] }],
    [
      "daemon-config",
      "daemon_config",
      validFixture("docker-config-result").body.data,
    ],
  ] as const) {
    const pending = get(dockerBase + path);
    const { request_id, query } = await agent.wait("agent.docker.query");
    assert.equal(query.kind, kind);
    agent.send("agent.docker.result", { request_id, data });
    const r = await pending;
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assertValid("docker-response", r.body);
    if (kind === "detail") assert.deepEqual(r.body.env, ["PASSWORD=******"]);
  }
  const stale = get(dockerBase + "environment");
  const query = await agent.wait("agent.docker.query");
  await f.api("POST", "/api-tokens/" + grant.token.id + "/revoke", { v: 1 });
  agent.send("agent.docker.result", {
    request_id: query.request_id,
    data: environment,
  });
  assert.equal((await stale).body.error, "API_TOKEN_INVALID");
});

test("Docker catalog reads and references respect scope, catalog mutations require interactive login", async (t) => {
  const f = await fixture();
  const agent = await dockerAgent(f);
  t.after(async () => {
    agent.ws.terminate();
    await f.close();
  });
  const limited = await f.create({ permissions: dockerManage }),
    global = await f.create({ permissions: dockerManage, device_scope: "*" });
  const registries = "/docker/registries",
    templates = "/docker/templates";
  const get = async (path: string, auth = limited.secret) =>
    (await f.api("GET", path, undefined, auth)).body;
  const template = (
    await f.api("POST", templates, {
      ...validFixture("docker-template-request"),
      slug: "api-token-demo",
    })
  ).body.template;
  const registry = validFixture("docker-registry");
  const own = (await f.api("POST", registries, registry)).body.registry;
  const other = (
    await f.api("POST", registries, { ...registry, name: "other" })
  ).body.registry;
  for (const [device, id] of [
    ["one", own.id],
    ["two", other.id],
  ]) {
    f.store.db
      .prepare(
        `INSERT INTO docker_stacks(id,device_id,name,compose_yaml,registry_ids_json,created_by,created_at,updated_at)
      VALUES(?,?,'example','services: {}',?,?,1,1)`,
      )
      .run(randomUUID(), device, JSON.stringify([id]), f.owner.id);
  }
  assert.deepEqual(
    (await get("/docker/stacks")).items.map((s: any) => s.device_id),
    ["one"],
  );
  assert.equal(
    (await get("/docker/stacks?device_id=two")).error,
    "DEVICE_SCOPE_DENIED",
  );
  assert.equal((await get(registries, global.secret)).items.length, 2);
  assert.deepEqual((await get(registries)).items, [own]);
  const builtin = (await get(templates)).items;
  assert.ok(
    builtin.length && builtin.every((x: any) => x.source === "builtin"),
  );
  assert.deepEqual(
    (await get(templates + "/" + builtin[0].id)).template,
    builtin[0],
  );
  assert.deepEqual(
    (await get(templates + "/" + template.id, global.secret)).template,
    template,
  );
  for (const path of [
    templates + "?source=custom",
    templates + "/" + template.id,
  ])
    assert.equal((await get(path)).error, "GLOBAL_SCOPE_REQUIRED");
  const create = validFixture("docker-stack-request");
  for (const extra of [
    { registry_ids: [other.id] },
    { template_id: template.id, template_version: template.version },
  ]) {
    const r = await f.api(
      "POST",
      stacks,
      { ...create, ...extra },
      limited.secret,
      randomUUID(),
    );
    assert.equal(r.status, 403);
    assert.equal(r.body.error, "GLOBAL_SCOPE_REQUIRED");
  }
  for (const [url, id] of [
    [templates, template.id],
    [registries, own.id],
  ]) {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const r = await f.api(
        method,
        method === "POST" ? url : url + "/" + id,
        { v: 1 },
        global.secret,
        randomUUID(),
      );
      assert.equal(r.status, 403);
      assert.equal(r.body.error, "API_TOKEN_ENDPOINT_DENIED");
    }
  }
});

test("Docker writes require manage and idempotency, audit token identity, deliver and settle Agent tasks", async (t) => {
  const f = await fixture();
  const agent = await dockerAgent(f);
  t.after(async () => {
    agent.ws.terminate();
    await f.close();
  });
  const grant = await f.create({ permissions: dockerManage }),
    reader = await f.create({ permissions: dockerRead });
  const create = validFixture("docker-stack-request");
  const get = async (path: string) => {
    const r = await f.api("GET", path, undefined, reader.secret);
    assert.equal(r.status, 200);
    assertValid("docker-stack-response", r.body);
    return r.body;
  };
  const checked = new Set<string>();
  const write = async (path: string, body: object, method = "POST") => {
    const key = randomUUID(),
      payload = { v: 1, ...body };
    if (!checked.has(path)) {
      const denied = await f.api(method, path, payload, reader.secret, key);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error, "PERMISSION_DENIED");
      const noKey = await f.api(method, path, payload, grant.secret);
      assert.equal(noKey.status, 400);
      assert.equal(noKey.body.error, "INVALID_STRING");
    }
    const r = await f.api(method, path, payload, grant.secret, key);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const compose = path !== action;
    assertValid(compose ? "docker-stack-response" : "command-response", r.body);
    const id = r.body.task_id;
    if (!checked.has(path)) {
      const replay = await f.api(method, path, payload, grant.secret, key);
      assert.equal(replay.body.task_id, id);
      checked.add(path);
    }
    const audits = f.store.db
      .prepare(
        "SELECT actor_id,device_id,request_context FROM audit WHERE task_id=? AND action=?",
      )
      .all(id, compose ? "docker.stack.requested" : "docker.requested");
    assert.equal(audits.length, 1);
    assert.equal(audits[0]!.actor_id, f.owner.id);
    assert.equal(audits[0]!.device_id, "one");
    assert.equal(
      JSON.parse(String(audits[0]!.request_context)).api_token_id,
      grant.token.id,
    );
    const task = await agent.finish(id, compose);
    assert.equal(
      task.operation,
      "operation" in body ? body.operation : "deploy",
    );
    return r.body;
  };
  assert.equal(
    (
      await f.api(
        "POST",
        stacks.replace("one", "two"),
        create,
        grant.secret,
        "bad",
      )
    ).body.error,
    "DEVICE_SCOPE_DENIED",
  );
  for (const operation of ["start", "stop", "restart", "remove"])
    await write(action, { operation });
  const { stack } = await write(stacks, create),
    path = stacks + "/" + stack.id;
  assert.equal((await get(stacks + "?q=orders")).items[0].id, stack.id);
  assert.equal(
    (await get("/docker/stacks?device_id=one")).items[0].id,
    stack.id,
  );
  assert.equal((await get(path)).stack.compose_yaml, create.compose_yaml);
  await write(
    path,
    { revision: stack.revision, compose_yaml: "services: {}" },
    "PUT",
  );
  assert.equal(
    (await get(path + "/revisions/1")).revision.compose_yaml,
    create.compose_yaml,
  );
  for (const operation of ["deploy", "pull_up", "stop", "restart"])
    await write(path + "/actions", { operation });
  await write(path + "/rollback", { target_revision: 1 });
  assert.equal((await get(path)).stack.compose_yaml, create.compose_yaml);
  await write(path + "/actions", { operation: "down", delete_stack: true });
  assert.deepEqual((await get(stacks)).items, []);
  const narrowed = await f.api(
    "POST",
    stacks,
    { ...create, name: "narrowed" },
    grant.secret,
    "narrow",
  );
  assert.equal(narrowed.status, 200);
  const edit = (revision: number, device_scope: string[]) =>
    f.api(
      "PUT",
      "/api-tokens/" + grant.token.id,
      f.input({ revision, device_scope, permissions: dockerManage }),
    );
  assert.equal((await edit(0, ["two"])).status, 200);
  assert.equal((await agent.bundle(narrowed.body.task_id)).statusCode, 410);
  assert.equal((await edit(1, ["one"])).status, 200);
  const pending = await f.api("POST", stacks, create, grant.secret, "pending");
  assert.equal(pending.status, 200);
  await f.api("POST", "/api-tokens/" + grant.token.id + "/revoke", { v: 1 });
  assert.equal((await agent.bundle(pending.body.task_id)).statusCode, 410);
});

test("operation grants enforce dependencies on create and update and never expose administrative routes", async (t) => {
  const f = await fixture();
  t.after(f.close);
  const catalog = (await f.api("GET", "/api-tokens")).body.permissions.map(
    (p: any) => p.id,
  );
  assert.deepEqual(
    new Set(catalog),
    new Set(PERMISSIONS.filter((p) => p !== "terminal.sudo")),
  );
  const permissions = catalog.filter((p: string) => p !== "terminal.sudo");
  const grant = await f.create({ permissions });
  assert.equal(
    (await f.api("GET", "/me", undefined, grant.secret)).body.role,
    "ops",
  );
  for (const prerequisite of [
    "devices.read",
    "services.read",
    "files.read",
    "processes.read",
    "processes.terminate",
    "network.inspect",
    "alerts.read",
    "docker.read",
  ]) {
    for (const edit of [false, true]) {
      const r = await f.api(
        edit ? "PUT" : "POST",
        edit ? "/api-tokens/" + grant.token.id : "/api-tokens",
        f.input({
          permissions: permissions.filter((p: string) => p !== prerequisite),
          ...(edit ? { revision: 0 } : {}),
        }),
      );
      assert.equal(r.status, 400, prerequisite);
      assert.equal(r.body.error, "TOKEN_PERMISSION_DEPENDENCY");
    }
  }
  const doc = (await f.api("GET", "/openapi.json")).body;
  for (const [method, path] of [
    ["GET", "/notifications"],
    ["POST", "/notifications/read"],
    ["PUT", "/devices/one/files/settings"],
    ["GET", "/devices/one/files/settings"],
    ["PUT", "/devices/one/files/backup-policy"],
    ["PUT", "/devices/one/services/settings"],
    ["PUT", "/devices/one/services/orders.service/authorizations"],
    ["POST", "/me/password"],
    ["POST", "/me/totp/enable"],
    ["POST", "/system/upgrade"],
    ["POST", "/api-tokens"],
    ["POST", "/agent-releases/sync"],
    ["GET", "/access"],
  ] as const) {
    const res = await f.api(
      method,
      path,
      method === "GET" ? undefined : { v: 1 },
      grant.secret,
    );
    assert.equal(res.status, 403, path);
    assert.equal(
      doc.paths[
        "/api/v1" +
          path.replace("/one/", "/{id}/").replace("orders.service", "{unit}")
      ]?.[method.toLowerCase()],
      undefined,
    );
  }
  for (const [method, path] of [
    ["post", "files/operations/prepare"],
    ["post", "services/{unit}/control"],
    ["post", "processes/{ref}/terminate"],
    ["post", "network/diagnostics"],
    ["put", "files/edits/stage/{idStage}/{index}"],
    ["get", "files/transfers/{transfer}/chunks/{index}"],
  ] as const) {
    const op = doc.paths["/api/v1/devices/{id}/" + path][method];
    assert.ok(Object.values<any>(op.responses["200"].content)[0].schema.$ref);
    if (method !== "get")
      assert.ok(
        op.requestBody.content[
          method === "put" ? "application/octet-stream" : "application/json"
        ].schema.$ref,
      );
  }
  assert.ok(
    doc.paths["/api/v1/alert-rules/{id}"].delete.requestBody.content[
      "application/json"
    ].schema.$ref,
  );
  assert.ok(
    doc.paths["/api/v1/devices/{id}/files/preview"].post.responses["200"]
      .content["image/png"],
  );
});

test("alert token actions, rules and windows respect source, device, global ownership and audit", async (t) => {
  const f = await fixture();
  t.after(f.close);
  const permissions = [
    "devices.read",
    "alerts.read",
    "alerts.handle",
    "alerts.manage",
  ];
  const local = await f.create({ permissions }),
    global = await f.create({ permissions, device_scope: "*" }),
    reader = await f.create({ permissions: permissions.slice(0, 2) });
  const call = async (
    method: string,
    path: string,
    body?: object,
    status = 200,
    auth = local.secret,
  ) => {
    const r = await f.api(method, path, body, auth);
    assert.equal(r.status, status, path + " " + JSON.stringify(r.body));
    return r.body;
  };
  const db = f.store.db;
  const { id, ...base } = JSON.parse(
    String(
      db
        .prepare("SELECT body FROM alert_rules WHERE id='default-offline'")
        .get()!.body,
    ),
  );
  const ids = [randomUUID(), randomUUID()];
  for (const [i, device] of ["one", "two"].entries()) {
    db.prepare(
      "INSERT INTO alerts(id,device_id,kind,subject,label,rule_id,rule_json,severity,first_at,opened_at,last_at,last_bad_at,value,peak,samples,reason,reminded_at) VALUES(?,?,'offline','','',?,?,'critical',1,1,1,1,1,1,1,'offline',1)",
    ).run(ids[i]!, device, id, JSON.stringify({ ...base, id }));
  }
  const alert = "/alerts/" + ids[0];
  await call(
    "POST",
    alert + "/acknowledge",
    { v: 1, revision: 1 },
    403,
    reader.secret,
  );
  await call(
    "POST",
    "/alerts/batch/acknowledge",
    { v: 1, items: ids.map((id) => ({ id, revision: 1 })) },
    403,
  );
  await call("POST", alert + "/acknowledge", { v: 1, revision: 1 });
  await call("POST", alert + "/comments", {
    v: 1,
    revision: 2,
    note: "verified",
  });
  await call("POST", alert + "/silence", {
    v: 1,
    revision: 3,
    ends_at: Date.now() + 60000,
  });
  await call("POST", alert + "/resolve", { v: 1, revision: 4 });
  const detail = await call("GET", alert);
  assertValid("alert-detail", detail);
  assert.equal(detail.alert.status, "resolved");
  await call(
    "POST",
    "/alerts/" + ids[1] + "/resolve",
    { v: 1, revision: 1 },
    403,
  );
  const rule = { ...base, scope: "device", target: "one", revision: 0 };
  await call(
    "POST",
    "/alert-rules",
    { v: 1, rule: { ...rule, target: "two" } },
    403,
  );
  await call("PUT", "/alert-rules/" + id, { v: 1, rule: base }, 403);
  await call(
    "PUT",
    "/alert-rules/" + id,
    { v: 1, rule: base },
    200,
    global.secret,
  );
  await call("POST", "/alert-rules", { v: 1, rule });
  const list = (await call("GET", "/alert-rules")).items;
  assert.equal(list.length, 1);
  const owned = "/alert-rules/" + list[0].id;
  await call(
    "PUT",
    owned,
    { v: 1, rule: { ...rule, revision: 1, target: "two" } },
    403,
  );
  await call("PUT", owned, {
    v: 1,
    rule: { ...rule, revision: 1, name: "local" },
  });
  await call("DELETE", owned, { v: 1, revision: 2 });
  const window = { v: 1, scope: "all", ends_at: Date.now() + 60000 };
  await call("POST", "/alert-silences", window, 403);
  await call(
    "POST",
    "/alert-silences",
    { ...window, scope: "rule", target: id },
    403,
  );
  await call(
    "POST",
    "/alert-silences",
    { ...window, scope: "device", target: "two" },
    403,
  );
  const all = await call("POST", "/alert-silences", window, 200, global.secret);
  const own = await call("POST", "/alert-silences", {
    ...window,
    scope: "device",
    target: "one",
  });
  assert.ok(
    (await call("GET", "/alert-silences")).items.every(
      (s: any) => s.device_id === "one",
    ),
  );
  await call("DELETE", "/alert-silences/" + all.id, { v: 1 }, 403);
  await call("DELETE", "/alert-silences/" + own.id, { v: 1 });
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM audit WHERE action='alert.action' AND device_id='one' AND json_extract(request_context,'$.api_token_id')=?",
      )
      .get(local.token.id)?.n,
    9,
  );
  db.prepare("DELETE FROM user_roles WHERE user_id=?").run(f.owner.id);
  await call("GET", "/alert-rules", undefined, 403);
  await call(
    "DELETE",
    "/alert-silences/" + all.id,
    { v: 1 },
    403,
    global.secret,
  );
});

test("authorized process signals and configured diagnostics reach the Agent and retain token attribution", async (t) => {
  const f = await fixture(),
    db = f.store.db;
  const agent = await operationAgent(f, {
    "x-farhelm-processes": "v1",
    "x-farhelm-process-signal": "v1",
    "x-farhelm-network-diagnostics": "v1",
  });
  t.after(async () => {
    agent.ws.terminate();
    await f.close();
  });
  const permissions = [
    "devices.read",
    "processes.read",
    "processes.terminate",
    "network.inspect",
    "network.diagnose",
  ];
  const grant = await f.create({ permissions });
  const path = "/devices/one/processes/" + "a".repeat(32);
  const post = (p: string, body: object) =>
    f.api("POST", p, { v: 1, ...body }, grant.secret, "signal-1");
  assert.equal(
    (await post(path + "/prepare", { signal: "Kill", previous: randomUUID() }))
      .status,
    403,
  );
  assert.equal(
    (await post(path.replace("one", "two") + "/prepare", { signal: "Term" }))
      .status,
    403,
  );
  async function prepareSignal(input: object) {
    const pending = post(path + "/prepare", input);
    const q = await agent.wait("agent.processes.query");
    agent.send("agent.processes.result", {
      request_id: q.request_id,
      data: validFixture("process-result").body.data,
    });
    const prepare = await agent.wait("agent.processes.prepare");
    agent.send("agent.processes.prepared", {
      request_id: prepare.request_id,
      data: { ready: true },
    });
    const pin = await pending;
    assert.equal(pin.status, 200);
    return pin.body;
  }
  const pin = await prepareSignal({ signal: "Term" });
  const submit = await post(path + "/terminate", {
    signal: "Term",
    reason: "test",
    confirmation: pin.confirmation,
  });
  assert.equal(submit.status, 200, JSON.stringify(submit.body));
  assert.equal((await agent.wait("task.assign")).task_id, pin.task_id);
  assert.equal(
    (
      await f.api(
        "GET",
        path + "/operations/" + pin.task_id,
        undefined,
        grant.secret,
      )
    ).status,
    200,
  );

  const at = Date.now();
  for (const [i, kind] of ["accepted", "started", "finished"].entries()) {
    const event_id = randomUUID();
    agent.send("task.event", {
      event_id,
      task_id: pin.task_id,
      at,
      kind,
      seq: i + 1,
      payload:
        i === 2
          ? {
              status: "FAILED",
              outcome: "running",
              audit_complete: true,
              started_at: at,
              finished_at: at,
            }
          : {},
    });
    assert.equal((await agent.wait("event.ack")).event_id, event_id);
  }
  const update = await f.api(
    "PUT",
    "/api-tokens/" + grant.token.id,
    f.input({
      revision: grant.token.revision,
      permissions: [...permissions, "processes.force_terminate"],
    }),
  );
  assert.equal(update.status, 200);
  const force = await prepareSignal({ signal: "Kill", previous: pin.task_id });
  const kill = (pid: number) =>
    f.api(
      "POST",
      path + "/terminate",
      {
        v: 1,
        signal: "Kill",
        confirmation: force.confirmation,
        reason: "still running",
        confirm_pid: pid,
      },
      grant.secret,
      "signal-2",
    );
  assert.equal(
    (await kill(force.row.pid + 1)).body.error,
    "PROCESS_PID_MISMATCH",
  );
  assert.equal((await kill(force.row.pid)).status, 200);
  assert.equal((await agent.wait("task.assign")).signal, "Kill");
  const receipt = db
    .prepare(
      "SELECT request_context FROM audit WHERE action='task.finished' AND task_id=?",
    )
    .get(pin.task_id);
  assert.equal(
    JSON.parse(String(receipt?.request_context)).api_token_id,
    grant.token.id,
  );
  const config = validFixture("network-probes-update");
  config.config.revision = 0;
  assert.equal(
    (await f.api("PUT", "/devices/one/network-probes", config)).status,
    200,
  );
  const run = post("/devices/one/network/diagnostics", {
    kind: "probe",
    target: "0",
    revision: 1,
  });
  const diagnostic = await agent.wait("agent.network.diagnostics.query");
  agent.send("agent.network.diagnostics.result", {
    request_id: diagnostic.request_id,
    state: "timeout",
    stages: [],
  });
  const response = await run;
  assert.equal(response.status, 200);
  assertValid("network-diagnostics", response.body);
  for (const action of ["process.signal_requested", "network.diagnostic"]) {
    const rows = db
      .prepare("SELECT request_context FROM audit WHERE action=?")
      .all(action);
    assert.ok(rows.length);
    for (const row of rows)
      assert.equal(
        JSON.parse(String(row.request_context)).api_token_id,
        grant.token.id,
      );
  }
});

test("HTTPS file preview and transfers revalidate token authority across requests and Agent byte exchange", async (t) => {
  const f = await fixture(),
    agent = await operationAgent(f, {
      "x-farhelm-files": "v1",
      "x-farhelm-file-root": "v1",
      "x-farhelm-file-changes": "v1",
    });
  t.after(async () => {
    agent.ws.terminate();
    await f.close();
  });
  const permissions = [
    "devices.read",
    "files.read",
    "files.preview",
    "files.download",
  ];
  const grant = await f.create({ permissions }),
    other = await f.create({ permissions });
  const base = "/api/v1/devices/one/files";
  function call(path: string, body?: object, secret = grant.secret) {
    return new Promise<{ status: number; data: any }>((resolve, reject) => {
      const req = httpsRequest(
        agent.url + base + path,
        {
          ca,
          method: Buffer.isBuffer(body) ? "PUT" : body ? "POST" : "GET",
          headers: {
            authorization: "Bearer " + secret,
            ...(body
              ? {
                  "content-type": Buffer.isBuffer(body)
                    ? "application/octet-stream"
                    : "application/json",
                }
              : {}),
            "idempotency-key": "transfer-test",
          },
        },
        (res) => {
          const parts: Buffer[] = [];
          res.on("data", (chunk) => parts.push(chunk));
          res.on("end", () => {
            const bytes = Buffer.concat(parts);
            resolve({
              status: res.statusCode!,
              data: res.headers["content-type"]?.includes("json")
                ? JSON.parse(bytes.toString())
                : bytes,
            });
          });
        },
      );
      req.on("error", reject);
      req.end(
        Buffer.isBuffer(body)
          ? body
          : body
            ? JSON.stringify({ v: 1, ...body })
            : undefined,
      );
    });
  }
  const reply = async (kind: string, result: object, bytes?: Buffer) => {
    const q = await agent.wait("agent.files.query");
    assert.equal(q.kind, kind);
    if (bytes) {
      const put = await f.app.inject({
        method: "PUT",
        url: "/api/agent/files/" + q.request_id,
        headers: {
          authorization: agent.authorization,
          "content-type": "application/octet-stream",
        },
        payload: bytes,
      });
      assert.equal(put.statusCode, 200, put.body);
    }
    agent.send("agent.files.result", { request_id: q.request_id, result });
  };
  const roots = call("/roots");
  await reply("probe", {
    anchor: "1:1",
    mount: "/",
    free: 1000,
    writable: false,
  });
  const root_id = (await roots).data.roots[0].id;
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGt0AAAAASUVORK5CYII=",
    "base64",
  );
  const sha256 = hash(bytes),
    size = bytes.length,
    file = { root_id, path: "tmp/test.png", version: sha256 };
  const image = call("/preview", { ...file, mode: "image" });
  await reply("preview", { size, sha256 }, bytes);
  assert.deepEqual((await image).data, bytes);
  assert.equal(
    (await call("/transfers", { ...file, direction: "upload", size, sha256 }))
      .status,
    403,
  );
  const start = call("/transfers", { ...file, direction: "download", size });
  await reply("download", { offset: 0 });
  const transfer = (await start).data;
  assertValid("file-transfer", transfer);
  const path = "/transfers/" + transfer.id;
  assert.equal((await call(path, undefined, other.secret)).status, 404);
  const chunk = call(path + "/chunks/0");
  await reply("block", { offset: size, sha256 }, bytes);
  assert.deepEqual((await chunk).data, bytes);
  const done = call(path + "/commit", { sha256 });
  await reply("commit", { sha256, size });
  assert.equal((await done).data.status, "done");
  const uploader = await f.create({
    permissions: ["devices.read", "files.read", "files.upload"],
  });
  const upload = call(
    "/transfers",
    { direction: "upload", root_id, path: "tmp/new.png", size, sha256 },
    uploader.secret,
  );
  await reply("upload", { offset: 0 });
  const started = await upload;
  assert.equal(started.status, 200);
  const destination = "/transfers/" + started.data.id;
  const write = call(destination + "/chunks/0", bytes, uploader.secret);
  const block = await agent.wait("agent.files.query");
  assert.equal(block.kind, "block");
  const content = await f.app.inject({
    url: "/api/agent/files/" + block.request_id,
    headers: { authorization: agent.authorization },
  });
  assert.deepEqual(content.rawPayload, bytes);
  agent.send("agent.files.result", {
    request_id: block.request_id,
    result: { offset: size, sha256 },
  });
  assert.equal((await write).data.offset, size);
  const commit = call(destination + "/commit", { sha256 }, uploader.secret);
  await reply("commit", { size, sha256 });
  assert.equal((await commit).data.status, "committing");
  assert.equal(
    f.store.db
      .prepare(
        "SELECT count(*) n FROM audit WHERE action='file.transfer' AND task_id=? AND json_extract(request_context,'$.api_token_id')=?",
      )
      .get(started.data.id, uploader.token.id)?.n,
    2,
  );
  const second = call("/transfers", { ...file, direction: "download", size });
  await reply("download", { offset: 0 });
  const id = (await second).data.id;
  const change = await f.api(
    "PUT",
    "/api-tokens/" + grant.token.id,
    f.input({
      revision: grant.token.revision,
      permissions: ["devices.read", "files.read"],
    }),
  );
  assert.equal(change.status, 200);
  assert.equal((await call("/transfers/" + id + "/chunks/0")).status, 403);
  assert.equal(
    (await call("/preview", { ...file, mode: "image" })).status,
    403,
  );
  assert.equal(
    f.store.db
      .prepare(
        "SELECT count(*) n FROM audit WHERE action='file.transfer' AND json_extract(detail_json,'$.result')!='failed' AND json_extract(request_context,'$.api_token_id')=?",
      )
      .get(grant.token.id)?.n,
    4,
  );
});
