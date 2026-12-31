import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createRequire } from "node:module";
import { assertValid } from "../../../tests/contracts/validate.mjs";
import { builtinAppTemplates } from "../src/builtin-app-templates.js";
import { buildServer } from "../src/server.js";

// Test only. Reuse the web workspace's YAML parser without a runtime dependency.
const { parse } = createRequire(
  new URL("../../web/package.json", import.meta.url),
)("yaml");
const base = "/api/v1/docker/templates";
const param = {
  key: "APP_PASSWORD",
  label: "密码",
  default_value: "",
  required: true,
  secret: true,
  generate: true,
};
const draft = {
  v: 1,
  slug: "test-app",
  name: "Test app",
  category: "web",
  description: "custom site",
  compose_yaml:
    "services:\n  web:\n    image: nginx:alpine\n    privileged: true\n",
  params: [param],
};
async function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), "farhelm-templates-")),
    password = "templates-test1-password";
  const { app, store } = await buildServer({
    dataDir,
    deviceAccess: "ssh-only",
    webProtocol: "http",
    adminUsername: "admin",
    adminPassword: password,
    testMode: true,
  });
  t.after(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  async function login(username: string) {
    return (
      await app.inject({
        method: "POST",
        url: "/api/v1/login",
        payload: { username, password },
      })
    ).json().access_token;
  }
  const token = await login("admin");
  async function api(
    path = "",
    method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
    payload?: object,
    auth = token,
  ) {
    const res = await app.inject({
      method,
      url: base + path,
      headers: { authorization: "Bearer " + auth },
      payload,
    });
    assert.equal(res.headers["cache-control"], "no-store");
    const body = res.json();
    if (res.statusCode === 200) assertValid("docker-template-response", body);
    return { status: res.statusCode, body };
  }
  return { api, store, login, password };
}

test("offline catalog has complete, parameterized Compose definitions and safe database bindings", async (t) => {
  const { api } = await fixture(t);
  const { items } = (await api()).body;
  assert.deepEqual(
    items.map((item: { slug: string }) => item.slug),
    [
      "nginx",
      "caddy",
      "caddy-proxy",
      "postgresql",
      "mysql",
      "mariadb",
      "redis",
      "minio",
      "gitea",
      "registry",
      "uptime-kuma",
      "prometheus",
      "grafana",
    ],
  );
  for (const item of builtinAppTemplates) {
    const { slug, params, compose_yaml } = item;
    assert.equal(item.id, "builtin:" + slug);
    const service = parse(compose_yaml).services[slug];
    assert.ok(service.image && service.ports.length);
    const names = params.map((p) => p.key);
    assert.equal(new Set(names).size, names.length);
    assert.deepEqual(
      new Set(Array.from(compose_yaml.matchAll(/\$\{(\w+)/g), (m) => m[1])),
      new Set(names),
    );
    for (const p of params)
      if (p.secret) {
        assert.equal(p.default_value, "");
        assert.equal(p.generate, true);
      }
    if (slug === "caddy-proxy") {
      const caddyfile = parse(compose_yaml).configs.caddyfile.content;
      assert.equal(service.ports.length, 2);
      assert.ok(
        service.ports.every((p: string) =>
          p.startsWith("${BIND_ADDRESS:-127.0.0.1}"),
        ),
      );
      assert.equal(service.volumes[0], "${SSL_DIR}:/etc/caddy/certs:ro");
      assert.equal(service.configs[0].target, "/etc/caddy/Caddyfile");
      assert.ok(
        caddyfile.includes(
          "tls /etc/caddy/certs/fullchain.pem /etc/caddy/certs/privkey.pem",
        ),
      );
      assert.ok(caddyfile.includes("reverse_proxy ${UPSTREAM}"));
    }
    if (item.category === "database") {
      assert.equal(
        params.find((p) => p.key === "BIND_ADDRESS")?.default_value,
        "127.0.0.1",
      );
      assert.match(
        service.ports[0],
        /^\$\{BIND_ADDRESS:-127\.0\.0\.1\}:\$\{PORT\}:/,
      );
      assert.ok(params.some((p) => p.secret));
    }
  }
  const filtered = await api("?category=database&q=POSTGRES&source=builtin");
  assert.deepEqual(filtered.body.items, [
    (await api("/builtin%3Apostgresql")).body.template,
  ]);
  assert.equal(filtered.body.items[0].slug, "postgresql");
  for (const path of ["?source=other", "?category=other", "?extra=bad"])
    assert.equal((await api(path)).status, 400);
  for (const method of ["PUT", "DELETE"] as const)
    assert.equal((await api("/builtin:nginx", method, { v: 1 })).status, 403);
  assert.equal((await api("/builtin:unknown")).status, 404);
});

test("custom templates use optimistic locking, advisory warnings and atomic metadata-only audit", async (t) => {
  const { api, store } = await fixture(t);
  const { template } = (await api("", "POST", draft)).body;
  const path = "/" + template.id;
  assert.equal(template.version, "1.0.0");
  assert.equal(template.revision, 1);
  assert.equal(template.warnings.length, 1);
  assert.deepEqual((await api(path)).body.template, template);
  assert.deepEqual(
    (await api("?source=custom&category=web&q=site")).body.items,
    [template],
  );
  assert.equal((await api("", "POST", draft)).status, 409);
  assert.equal(
    (await api("", "POST", { ...draft, slug: "nginx" })).status,
    409,
  );
  assert.equal((await api(path, "PUT", draft)).status, 400);
  const update = { ...draft, version: "2.0", revision: 1 };
  assert.equal((await api(path, "PUT", update)).body.template.revision, 2);
  assert.equal((await api(path, "PUT", update)).status, 409);
  assert.equal((await api(path, "DELETE", { v: 1, revision: 1 })).status, 409);
  assert.equal(
    (await api(path, "DELETE", { v: 1, revision: 2 })).body.ok,
    true,
  );
  assert.equal((await api(path)).status, 404);
  for (const { detail_json, ...entry } of store.db
    .prepare(
      "SELECT id,at,actor_id,device_id,task_id,action,detail_json FROM audit WHERE action LIKE 'docker.%'",
    )
    .all()) {
    assertValid("audit", { ...entry, detail: JSON.parse(String(detail_json)) });
  }
  const audit = store.db
    .prepare(
      "SELECT detail_json FROM audit WHERE action='docker.template.changed' ORDER BY rowid",
    )
    .all();
  assert.deepEqual(
    audit.map((row) => JSON.parse(String(row.detail_json))),
    ["create", "update", "delete"].map((operation) => ({
      operation,
      template_id: template.id,
    })),
  );
  store.db.exec(
    "CREATE TRIGGER reject_template BEFORE INSERT ON audit WHEN NEW.action='docker.template.changed' BEGIN SELECT RAISE(ABORT,'audit failed'); END",
  );
  assert.equal((await api("", "POST", draft)).status, 500);
  assert.deepEqual((await api("?source=custom")).body.items, []);
});

test("reject invalid parameters, secret defaults and oversized or empty YAML", async (t) => {
  const { api } = await fixture(t);
  for (const change of [
    { slug: "Bad slug" },
    { category: "other" },
    { name: " " },
    { version: " " },
    { compose_yaml: " " },
    { compose_yaml: "字".repeat(90000) },
    { params: [param, param] },
    { params: [{ ...param, key: "1BAD" }] },
    { params: [{ ...param, secret: false }] },
    {
      params: [
        {
          ...param,
          key: "MYSQL_PWD",
          secret: false,
          generate: false,
          default_value: "secret",
        },
      ],
    },
    {
      params: [
        {
          ...param,
          key: "DATABASE_URL",
          secret: false,
          generate: false,
          default_value: "postgres://u:p@db/app",
        },
      ],
    },
    {
      params: [
        {
          ...param,
          key: "ENDPOINT",
          secret: false,
          generate: false,
          default_value: "https://u:p@api.local",
        },
      ],
    },
    { params: [{ ...param, default_value: "not-empty" }] },
    { params: [{ ...param, required: "yes" }] },
    { params: [{ ...param, extra: true }] },
    { params: Array(257).fill(param) },
  ]) {
    assert.equal((await api("", "POST", { ...draft, ...change })).status, 400);
  }
});

test("only global docker users can access custom templates, scoped readers only see builtin templates, reads are limited", async (t) => {
  const { api, store, login, password } = await fixture(t);
  for (const [username, deviceScope] of [
    ["scoped", ["dev"]],
    ["global", "*"],
  ] as const)
    store.seedUser({
      username,
      password,
      role: "ops",
      deviceScope: deviceScope === "*" ? "*" : [...deviceScope],
    });
  const scoped = await login("scoped"),
    global = await login("global");
  assert.equal((await api("", "GET", undefined, scoped)).status, 403);
  const permissions = (list: string[]) =>
    store.db
      .prepare("UPDATE access_roles SET permissions=? WHERE id='ops'")
      .run(JSON.stringify(list));
  permissions(["devices.read", "docker.read"]);
  assert.equal((await api("", "POST", draft, global)).status, 403);
  permissions(["devices.read", "docker.read", "docker.manage"]);
  const { template } = (await api("", "POST", draft, global)).body;
  const scopedList = await api("", "GET", undefined, scoped);
  assert.equal(scopedList.status, 200);
  assert.ok(
    scopedList.body.items.every(
      (item: { source: string }) => item.source === "builtin",
    ),
  );
  assert.equal(
    (await api("?source=custom", "GET", undefined, scoped)).status,
    403,
  );
  assert.equal(
    (await api("?source=custom", "GET", undefined, scoped)).body.error,
    "GLOBAL_SCOPE_REQUIRED",
  );
  assert.equal(
    (await api("/" + template.id, "GET", undefined, scoped)).body.error,
    "GLOBAL_SCOPE_REQUIRED",
  );
  assert.equal(
    (await api("/missing-custom-id", "GET", undefined, scoped)).body.error,
    "GLOBAL_SCOPE_REQUIRED",
  );
  assert.equal(
    (await api("/builtin%3Apostgresql", "GET", undefined, scoped)).status,
    200,
  );
  assert.equal(
    (await api("?source=custom", "GET", undefined, global)).body.items.length,
    1,
  );
  for (const method of ["POST", "PUT", "DELETE"] as const)
    assert.equal(
      (
        await api(
          method === "POST" ? "" : "/" + template.id,
          method,
          draft,
          scoped,
        )
      ).body.error,
      "GLOBAL_SCOPE_REQUIRED",
    );
  assert.equal(
    (await api("/" + template.id, "DELETE", undefined, global)).body.ok,
    true,
  );
  for (let i = 1; i <= 114; i++)
    assert.equal(
      (await api("?source=builtin", "GET", undefined, scoped)).status,
      200,
    );
  assert.equal((await api("", "GET", undefined, scoped)).status, 429);
});
