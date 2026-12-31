import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fixture, password, pem } from "./cert-center-fixture.js";
import { parsePem } from "../src/cert-center-acme.js";

type Context = Awaited<ReturnType<typeof fixture>>;
type Agent = Awaited<ReturnType<Context["connect"]>>;
const sites = "/sites",
  gateway = "/gateways/device",
  certificates = "/certificates";
const revision = (row: { revision: number }) => ({
  v: 1,
  revision: row.revision,
});

async function certificate(api: Context["api"], name: string) {
  return (
    await api(certificates, {
      v: 1,
      source: "manual",
      name,
      ...(await pem(90, [name], name)),
    })
  ).certificate;
}
async function setup(t: TestContext) {
  const ctx = await fixture(t);
  const cert = await certificate(ctx.api, "*.example.com");
  const create = {
    v: 1,
    device_id: "device",
    cert_id: cert.id,
    domain: "shop.example.com",
    upstream: "8080",
    gateway: { root_id: ctx.target.root_id },
  };
  return { ...ctx, cert, create };
}
async function deployed(agent: Agent, response: { task_id: string }) {
  const id = response.task_id;
  const task = await agent.assignment(id);
  assert.equal(task.action, "docker.compose");
  assert.equal(task.operation, "deploy");
  assert.equal(task.stack_name, "farhelm-https-gateway");
  const bundle = await agent.bundle(id);
  assert.doesNotMatch(JSON.stringify(bundle), /BEGIN |PRIVATE KEY|key_enc/);
  assert.deepEqual(bundle.env, []);
  await agent.succeedCompose(id);
  return bundle.compose_yaml as string;
}
function assertFiles(agent: Agent, cert: { id: string; fingerprint: string }) {
  const dir = "farhelm-gateway/" + cert.id;
  const key = agent.files.get(dir + "/privkey.pem")!,
    leaf = agent.files.get(dir + "/fullchain.pem")!;
  assert.equal(key.mode, 0o600);
  assert.equal(leaf.mode, 0o644);
  assert.equal(
    parsePem(leaf.bytes.toString(), key.bytes.toString()).fingerprint,
    cert.fingerprint,
  );
}

test("first HTTPS site finds the builtin root and the local installer's private directory", async (t) => {
  const { api, db, connect, create, cert } = await setup(t);
  const agent = await connect({ systemRoot: true });
  db.exec("DELETE FROM file_roots");
  const first = await api(sites, { ...create, gateway: undefined });
  assert.deepEqual(agent.probes, ["/"]);
  const dir = "var/lib/farhelm-certs/farhelm-gateway";
  assert.equal(first.gateway.root_path, "/");
  assert.equal(first.gateway.certs_subdir, dir);
  assert.equal(first.gateway.certs_host_dir, "/" + dir);
  assert.equal(first.deployment.target_dir, dir + "/" + cert.id);
  assert.equal(first.deployment.root_id, first.gateway.root_id);
  assert.equal(
    db.prepare("SELECT count(*) n FROM file_authorizations").get()?.n,
    0,
  );
  const yaml = await deployed(agent, first);
  assert.ok(yaml.includes('"/' + dir + ':/etc/caddy/certs:ro"'));
  assert.equal((await api(sites)).gateways[0].certs_subdir, dir);
  assert.equal(
    agent.files.get(dir + "/" + cert.id + "/privkey.pem")?.mode,
    0o600,
  );
});

test("gateway subdirectories reject unsafe bind sources, persist relative paths and cannot change on reuse", async (t) => {
  const { api, connect, create } = await setup(t);
  const agent = await connect({ systemRoot: true });
  const input = (certs_subdir: string) => ({
    ...create,
    gateway: { certs_subdir },
  });
  for (const path of [
    "/etc",
    "etc",
    "proc",
    "sys",
    "dev",
    "run",
    "etc/ssh/x",
    "etc/ssl/private",
    "var/lib/farhelm-agent",
    "a:b",
    "a/$HOME",
    "a/../b",
    "a\nb",
    "a//b",
    "a/.ssh",
  ]) {
    assert.equal(
      (await api(sites, input(path), "POST", 400)).error,
      "INVALID_GATEWAY_CONFIG",
      path,
    );
  }
  assert.equal(agent.plans.length, 0);
  const dir = "var/lib/farhelm-certs/custom-tls";
  const created = await api(sites, input(dir));
  assert.equal(created.gateway.certs_host_dir, "/" + dir);
  assert.ok(
    (await deployed(agent, created)).includes(
      "/" + dir + ":/etc/caddy/certs:ro",
    ),
  );
  assert.equal(
    (
      await api(
        sites,
        { ...input("elsewhere"), domain: "other.example.com" },
        "POST",
        400,
      )
    ).error,
    "INVALID_GATEWAY_CONFIG",
  );
  assert.deepEqual(agent.probes, ["/"]);
});

test("first site waits for durable file writes, shares the stack, merges domains and reloads on rotation", async (t) => {
  const { api, db, create, cert, connect, audit, drain } = await setup(t);
  const agent = await connect();
  const first = await api(sites, create);
  const { site, gateway: g, deployment: target } = first;
  assertFiles(agent, cert);
  assert.equal(agent.stages.size, 0);
  assert.equal(site.upstream, "host.docker.internal:8080");
  assert.equal(site.enabled, true);
  assert.equal(site.device_name, "host");
  assert.equal(site.cert_name, cert.name);
  assert.equal(site.cert_status, "valid");
  assert.equal(site.deployment_status, "succeeded");
  assert.equal(site.deployment_id, target.id);
  assert.equal(site.gateway_stack_id, g.stack_id);
  assert.deepEqual(
    [g.http_port, g.https_port, g.bind_address, g.site_count, g.revision],
    [80, 443, "0.0.0.0", 1, 1],
  );
  assert.equal(g.root_path, "/srv/certs");
  assert.equal(g.certs_host_dir, "/srv/certs/farhelm-gateway");
  assert.equal(target.target_dir, "farhelm-gateway/" + cert.id);
  assert.equal(target.auto_deploy, true);
  assert.equal(target.last_cert_fingerprint, cert.fingerprint);
  assert.equal(target.last_task_id, first.task_id);
  assert.equal(target.reload_kind, "docker_stack");
  assert.equal(target.reload_target, g.stack_id);
  assert.equal(target.reload_action, "restart");
  assert.equal(
    (await api(sites, create, "POST", 409)).error,
    "SITE_DOMAIN_EXISTS",
  );
  assert.equal(
    (await api(sites, { ...create, domain: "other.example.com" }, "POST", 409))
      .error,
    "DOCKER_STACK_BUSY",
  );
  const initial = await deployed(agent, first);
  assert.ok(initial.includes('io.farhelm.gateway.revision: "1"'));
  assert.match(
    initial,
    /caddy-gateway:\n    image: caddy:2-alpine\n    restart: unless-stopped/,
  );
  assert.match(initial, /host\.docker\.internal:host-gateway/);
  assert.match(
    initial,
    /source: caddyfile\n        target: \/etc\/caddy\/Caddyfile/,
  );
  assert.match(initial, /redir https:\/\/shop\.example\.com\{uri\} permanent/);
  const dir = "/etc/caddy/certs/" + cert.id;
  assert.ok(
    initial.includes("tls " + dir + "/fullchain.pem " + dir + "/privkey.pem"),
  );
  assert.match(initial, /reverse_proxy host\.docker\.internal:8080/);

  for (const domain of [
    "example.com",
    "a.b.example.com",
    "anexample.com",
    "shop.example.org",
  ])
    assert.equal(
      (await api(sites, { ...create, domain }, "POST", 400)).error,
      "CERT_DOMAIN_MISMATCH",
    );
  const second = await api(sites, {
    ...create,
    gateway: undefined,
    domain: "api.example.com",
    upstream: "127.0.0.1:8080",
  });
  assert.equal(second.site.upstream, "host.docker.internal:8080");
  assert.equal(second.deployment.id, target.id);
  assert.equal(second.gateway.stack_id, g.stack_id);
  assert.equal(second.gateway.site_count, 2);
  const yaml = await deployed(agent, second);
  assert.ok(yaml.includes('io.farhelm.gateway.revision: "2"'));
  assert.ok(yaml.includes("http://api.example.com {"));
  assert.ok(
    yaml.indexOf("http://api.example.com") <
      yaml.indexOf("http://shop.example.com"),
  );
  assert.equal(yaml.match(/https:\/\/[a-z]+\.example\.com \{/g)?.length, 2);
  assert.equal(yaml.match(/"0\.0\.0\.0:80:80"/g)?.length, 1);
  assert.equal(yaml.match(/"0\.0\.0\.0:443:443"/g)?.length, 1);
  assert.equal(
    yaml.match(/\/srv\/certs\/farhelm-gateway:\/etc\/caddy\/certs:ro/g)?.length,
    1,
  );
  assert.equal(db.prepare("SELECT * FROM docker_stacks").all().length, 1);
  assert.equal(db.prepare("SELECT * FROM cert_deployments").all().length, 1);

  const other = await certificate(api, "portal.example.net");
  const third = await api(sites, {
    ...create,
    cert_id: other.id,
    domain: "portal.example.net",
    upstream: "https://[2001:db8::1]:8443",
  });
  assertFiles(agent, other);
  assert.notEqual(third.deployment.id, target.id);
  assert.equal(third.gateway.stack_id, g.stack_id);
  const merged = await deployed(agent, third);
  assert.ok(merged.includes(dir + "/fullchain.pem"));
  assert.ok(merged.includes("/etc/caddy/certs/" + other.id + "/privkey.pem"));
  assert.ok(merged.includes("reverse_proxy https://[2001:db8::1]:8443"));
  assert.equal(
    db
      .prepare("SELECT * FROM docker_stack_revisions WHERE stack_id=?")
      .all(g.stack_id).length,
    3,
  );
  const filtered = await api(
    sites + "?device_id=device&cert_id=" + cert.id + "&q=API",
  );
  assert.deepEqual(
    filtered.items.map((x: any) => x.id),
    [second.site.id],
  );
  assert.equal(filtered.gateways[0].site_count, 3);
  assert.deepEqual(await api(sites + "?device_id=other"), {
    v: 1,
    items: [],
    gateways: [],
  });
  assert.equal((await api(sites + "?q=portal")).items[0].cert_id, other.id);

  const url = certificates + "/" + cert.id;
  assert.equal(
    (await api(url, revision(cert), "DELETE", 409)).error,
    "CERT_SITE_IN_USE",
  );
  assert.equal(
    (
      await api(
        url,
        { ...revision(cert), ...(await pem(90, ["other.org"], "other.org")) },
        "PUT",
        400,
      )
    ).error,
    "CERT_DOMAIN_MISMATCH",
  );
  const updated = (
    await api(
      url,
      {
        ...revision(cert),
        ...(await pem(90, ["*.example.com"], "*.example.com")),
      },
      "PUT",
    )
  ).certificate;
  await drain();
  assertFiles(agent, updated);
  const reload = (await api(url)).certificate.deployments[0];
  const task = await agent.assignment(reload.last_task_id);
  assert.equal(task.operation, "restart");
  assert.equal(task.stack_id, g.stack_id);
  await agent.succeedCompose(task.task_id);
  assert.ok(audit().has("cert_center.site_changed"));
});

test("site edits switch certificates, serialize competing writes and deploy only enabled sites", async (t) => {
  const { api, db, connect, create, audit } = await setup(t);
  const agent = await connect();
  const first = await api(sites, create);
  await deployed(agent, first);
  const path = sites + "/" + first.site.id;
  const next = await certificate(api, "news.example.org");
  const body = {
    ...revision(first.site),
    cert_id: next.id,
    domain: "news.example.org",
    upstream: "http://localhost:9000",
  };
  const [edit, conflict] = await Promise.all([
    api(path, body, "PUT"),
    api(path, body, "PUT", 409),
  ]);
  assert.equal(conflict.error, "REVISION_CONFLICT");
  assert.equal(edit.site.revision, 2);
  assert.notEqual(edit.deployment.id, first.deployment.id);
  assert.equal(edit.deployment.reload_target, first.gateway.stack_id);
  assert.equal(edit.site.upstream, "http://host.docker.internal:9000");
  assertFiles(agent, next);
  const yaml = await deployed(agent, edit);
  assert.ok(yaml.includes("https://news.example.org {"));
  assert.ok(!yaml.includes("shop.example.com"));
  assert.ok(!yaml.includes(create.cert_id));
  assert.equal(
    (await api(path, revision(first.site), "DELETE", 409)).error,
    "REVISION_CONFLICT",
  );
  assert.equal(
    (await api(gateway, revision(first.gateway), "PUT", 409)).error,
    "REVISION_CONFLICT",
  );
  const ports = await api(
    gateway,
    {
      ...revision(edit.gateway),
      bind_address: "::",
      http_port: 8081,
      https_port: 8443,
    },
    "PUT",
  );
  const moved = await deployed(agent, ports);
  assert.ok(moved.includes('"[::]:8081:80"'));
  assert.ok(moved.includes('"[::]:8443:443"'));
  assert.ok(
    moved.includes("redir https://news.example.org:8443{uri} permanent"),
  );
  assert.equal(
    (await api(gateway + "/sync", revision(edit.gateway), "POST", 409)).error,
    "REVISION_CONFLICT",
  );

  const disabled = await api(
    path,
    { ...revision(edit.site), enabled: false },
    "PUT",
  );
  assert.equal(disabled.site.enabled, false);
  const empty = await deployed(agent, disabled);
  assert.match(empty, /respond "No HTTPS sites configured" 404/);
  assert.doesNotMatch(empty, /\.pem|reverse_proxy|news\.example/);
  assert.equal(
    (await api(certificates + "/" + next.id, revision(next), "DELETE", 409))
      .error,
    "CERT_SITE_IN_USE",
  );
  const enabled = await api(
    path,
    { ...revision(disabled.site), enabled: true, upstream: "10.0.0.5:80" },
    "PUT",
  );
  assert.match(await deployed(agent, enabled), /reverse_proxy 10\.0\.0\.5:80/);
  const removed = await api(path, revision(enabled.site), "DELETE");
  assert.equal(removed.gateway_synced, true);
  const finalYaml = await deployed(agent, removed);
  assert.equal(finalYaml.split("content: |")[1], empty.split("content: |")[1]);
  assert.notEqual(finalYaml, empty);
  const list = await api(sites);
  assert.deepEqual(list.items, []);
  assert.equal(list.gateways[0].site_count, 0);
  assert.equal(
    (await api(path, revision(enabled.site), "DELETE", 404)).error,
    "SITE_NOT_FOUND",
  );
  await api(certificates + "/" + next.id, revision(next), "DELETE");
  assert.ok(audit().has("cert_center.gateway_changed"));
  const log = db
    .prepare(
      "SELECT action,task_id,detail_json FROM audit WHERE action IN ('cert_center.site_changed','cert_center.gateway_changed') ORDER BY id",
    )
    .all();
  assert.deepEqual(
    log.map((r) => JSON.parse(String(r.detail_json)).operation),
    ["create", "update", "update", "update", "update", "delete"],
  );
  assert.deepEqual(JSON.parse(String(log[2]!.detail_json)), {
    device_id: "device",
    stack_id: first.gateway.stack_id,
    operation: "update",
  });
  assert.equal(log.at(-1)?.task_id, removed.task_id);
  assert.deepEqual(JSON.parse(String(log.at(-1)?.detail_json)), {
    site_id: first.site.id,
    device_id: "device",
    cert_id: next.id,
    domain: next.name,
    operation: "delete",
  });
});

test("offline deletion is explicit, sync repairs a lost stack and missing shared target", async (t) => {
  const { api, db, connect, create, cert, audit } = await setup(t);
  let agent = await connect();
  const first = await api(sites, create);
  await deployed(agent, first);
  const second = await api(sites, { ...create, domain: "second.example.com" });
  await deployed(agent, second);
  await agent.disconnect();
  const offline = await api(
    sites + "/" + first.site.id,
    revision(first.site),
    "DELETE",
  );
  assert.deepEqual(offline, { v: 1, task_id: null, gateway_synced: false });
  const list = await api(sites);
  assert.equal(list.gateways[0].site_count, 1);
  assert.equal(
    (await api(gateway + "/sync", revision(list.gateways[0]), "POST", 409))
      .error,
    "AGENT_OFFLINE",
  );
  db.prepare("DELETE FROM docker_stacks WHERE id=?").run(
    first.gateway.stack_id,
  );
  const missing = await api(sites);
  assert.equal(missing.gateways[0].stack_id, null);
  agent = await connect();
  const restored = await api(gateway + "/sync", revision(missing.gateways[0]));
  assert.notEqual(restored.gateway.stack_id, first.gateway.stack_id);
  const yaml = await deployed(agent, restored);
  assert.ok(yaml.includes("second.example.com"));
  assert.ok(!yaml.includes("shop.example.com"));
  assertFiles(agent, cert);
  const url = certificates + "/" + cert.id;
  const dep = (await api(url)).certificate.deployments[0];
  assert.equal(dep.id, first.deployment.id);
  assert.equal(dep.reload_target, restored.gateway.stack_id);
  await api(url + "/deployments/" + dep.id, revision(dep), "DELETE");
  const lost = (await api(sites)).items[0];
  assert.equal(lost.deployment_id, null);
  assert.equal(lost.deployment_status, null);
  const repaired = await api(gateway + "/sync", revision(restored.gateway));
  await deployed(agent, repaired);
  const rebound = (await api(sites)).items[0];
  assert.notEqual(rebound.deployment_id, dep.id);
  assert.equal(rebound.deployment_status, "succeeded");
  assert.ok(rebound.revision > lost.revision);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  assert.ok(audit().has("cert_center.gateway_changed"));
});

test("rejects Caddyfile injection, malformed upstream addresses and unsafe gateway inputs before writing", async (t) => {
  const { api, db, create, connect } = await setup(t);
  const agent = await connect();
  for (const domain of [
    "EXAMPLE.com",
    "*.*.example.com",
    "*.example.com",
    "a..example.com",
    "127.0.0.1",
    "::1",
    "shop.example.com:443",
    "shop.example.com/path",
    "foo.example.com\n",
    "x.example.com {",
    '"shop.example.com"',
    "x".repeat(64) + ".example.com",
    "测.example.com",
  ])
    assert.equal(
      (await api(sites, { ...create, domain }, "POST", 400)).error,
      "INVALID_SITE_DOMAIN",
    );
  for (const upstream of [
    "0",
    "65536",
    8080,
    " 8080",
    "8080 ",
    "localhost:80\n",
    "a:80\n}\n:80 {",
    "localhost:80;",
    "x:80 #comment",
    "x:80{uri}",
    'x:80"',
    "x:80$FOO",
    "http://x:80/",
    "x:80?b",
    "http://user@x:80",
    "ftp://x:80",
    "x:80#y",
    "a..b:80",
    "-a:80",
    "300.2.1.1:80",
    "[abc]:80",
    "[fe80::1%en0]:80",
    "::1:80",
    "x:0",
    "x:65536",
  ])
    assert.equal(
      (await api(sites, { ...create, upstream }, "POST", 400)).error,
      "INVALID_SITE_UPSTREAM",
      String(upstream),
    );
  for (const bad of [
    { http_port: 0 },
    { http_port: 65536 },
    { https_port: 3.5 },
    { http_port: 443 },
    { https_port: "443" },
    { bind_address: "localhost" },
    { bind_address: "127.0.0.1\n" },
    { bind_address: "fe80::1%en0" },
    { bind_address: '::"' },
  ])
    assert.equal(
      (
        await api(
          sites,
          { ...create, gateway: { ...create.gateway, ...bad } },
          "POST",
          400,
        )
      ).error,
      "INVALID_GATEWAY_CONFIG",
    );
  db.exec("UPDATE file_roots SET path='/srv/$HOME:rw'");
  assert.equal(
    (await api(sites, create, "POST", 400)).error,
    "INVALID_GATEWAY_CONFIG",
  );
  assert.equal(agent.files.size, 0);
  assert.equal(agent.tasks.size, 0);
  assert.equal(db.prepare("SELECT * FROM cert_deployments").all().length, 0);
});

test("uses interactive admin, all four enabled root actions, issued material and both Agent capabilities", async (t) => {
  const { api, db, create, connect, admin, login, s } = await setup(t);
  s.store.seedUser({
    username: "viewer",
    password,
    role: "business",
    deviceScope: "*",
  });
  const other = await login("viewer");
  const response = await s.app.inject({
    method: "POST",
    url: "/api/v1/api-tokens",
    headers: { authorization: "Bearer " + admin },
    payload: {
      v: 1,
      name: "sites",
      permissions: ["devices.read"],
      device_scope: ["device"],
      expires_at: Date.now() + 3600000,
    },
  });
  assert.equal(response.statusCode, 200);
  const bearer = response.json().secret;
  assert.equal(
    (await api(sites, undefined, "GET", 403, other)).error,
    "ADMIN_REQUIRED",
  );
  assert.equal(
    (await api(sites, undefined, "GET", 403, bearer)).error,
    "API_TOKEN_ENDPOINT_DENIED",
  );
  for (const [url, method] of [
    [sites, "POST"],
    [sites + "/x", "PUT"],
    [sites + "/x", "DELETE"],
    [gateway, "PUT"],
    [gateway + "/sync", "POST"],
  ] as const) {
    assert.equal(
      (await api(url, create, method, 403, other)).error,
      "ADMIN_REQUIRED",
    );
    assert.equal(
      (await api(url, create, method, 403, bearer)).error,
      "INTERACTIVE_LOGIN_REQUIRED",
    );
  }
  assert.equal(
    (await api(sites, { ...create, gateway: undefined }, "POST", 409)).error,
    "AGENT_OFFLINE",
  );
  assert.equal(
    (await api(sites, { ...create, device_id: "other" }, "POST", 400)).error,
    "INVALID_CERT_ROOT",
  );
  assert.equal(
    (await api(sites, { ...create, device_id: "missing" }, "POST", 404)).error,
    "DEVICE_NOT_FOUND",
  );
  assert.equal((await api(sites, create, "POST", 409)).error, "AGENT_OFFLINE");
  const noCompose = await connect({ compose: false });
  assert.equal(
    (await api(sites, create, "POST", 409)).error,
    "DOCKER_COMPOSE_AGENT_UPDATE_REQUIRED",
  );
  assert.equal(noCompose.plans.length, 0);
  await noCompose.disconnect();
  const old = await connect({ changes: false });
  assert.equal(
    (await api(sites, create, "POST", 409)).error,
    "FILE_AGENT_UPDATE_REQUIRED",
  );
  await old.disconnect();
  const agent = await connect();
  assert.equal(
    (await api(sites, { ...create, gateway: undefined }, "POST", 409)).error,
    "FILE_AGENT_UPDATE_REQUIRED",
  );
  const provider = (
    await api("/dns-providers", {
      v: 1,
      name: "dns",
      provider: "cloudflare",
      credentials: { api_token: "fixture" },
    })
  ).provider;
  const pending = (
    await api(certificates, {
      v: 1,
      name: "pending",
      source: "acme_dns",
      domains: [create.domain],
      dns_provider_id: provider.id,
      acme_email: "admin@example.com",
      issue_now: false,
    })
  ).certificate;
  assert.equal(
    (await api(sites, { ...create, cert_id: pending.id }, "POST", 409)).error,
    "CERT_NOT_READY",
  );
  const actions = ["read", "write", "upload", "permissions"];
  for (const denied of actions.filter((x) => x !== "read")) {
    db.prepare("UPDATE file_roots SET actions=?").run(
      JSON.stringify(actions.filter((x) => x !== denied)),
    );
    assert.equal(
      (await api(sites, create, "POST", 403)).error,
      "CERT_ROOT_PERMISSION_DENIED",
    );
  }
  db.prepare("UPDATE file_roots SET actions=?").run(JSON.stringify(actions));
  db.exec("UPDATE devices SET revoked_at=1 WHERE id='device'");
  assert.equal((await api(sites, create, "POST", 409)).error, "DEVICE_REVOKED");
  assert.equal(agent.files.size, 0);
  assert.equal(agent.tasks.size, 0);
});

test("root actions are rechecked before releasing both staged keys and Compose bundles", async (t) => {
  const { api, db, connect, create } = await setup(t);
  const agent = await connect();
  agent.flags.revoke = true;
  assert.equal(
    (await api(sites, create, "POST", 403)).error,
    "CERT_ROOT_PERMISSION_DENIED",
  );
  assert.ok(agent.flags.skipped);
  assert.deepEqual(await api(sites), { v: 1, items: [], gateways: [] });
  assert.equal(agent.tasks.size, 0);
  agent.flags.revoke = false;
  db.exec(
    `UPDATE file_roots SET actions='["read","write","upload","permissions"]'`,
  );
  const created = await api(sites, create);
  await agent.assignment(created.task_id);
  db.exec(`UPDATE file_roots SET actions='["read"]'`);
  assert.equal(
    (await agent.bundle(created.task_id, 410)).error,
    "DOCKER_BUNDLE_UNAVAILABLE",
  );
  agent.failCompose(created.task_id);
  const status = () =>
    db
      .prepare("SELECT last_status FROM cert_deployments WHERE id=?")
      .get(created.deployment.id)?.last_status;
  for (let i = 0; i < 120 && status() === "succeeded"; i++) await delay(50);
  agent.check();
  assert.equal(status(), "partial");
});

test("failed file writes and failed audits never commit a site, replace an unrelated stack or dispatch a stale bundle", async (t) => {
  const { api, db, create, connect, actor, cert, audit } = await setup(t);
  const agent = await connect();
  const checkEmpty = () => {
    assert.deepEqual(agent.tasks.size, 0);
    assert.deepEqual(
      db
        .prepare(
          "SELECT id FROM tasks WHERE json_extract(task_json,'$.action')='docker.compose'",
        )
        .all(),
      [],
    );
    for (const table of [
      "docker_stacks",
      "docker_stack_revisions",
      "https_proxy_sites",
      "https_proxy_gateways",
      "cert_deployments",
    ])
      assert.equal(
        db.prepare("SELECT count(*) n FROM " + table).get()?.n,
        0,
        table,
      );
  };
  db.prepare(
    "INSERT INTO docker_stacks(id,device_id,name,compose_yaml,created_by,created_at,updated_at) VALUES(?,'device','farhelm-https-gateway','services: {}',?,1,1)",
  ).run(randomUUID(), actor);
  assert.equal(
    (await api(sites, create, "POST", 409)).error,
    "DOCKER_STACK_EXISTS",
  );
  assert.equal(agent.plans.length, 0);
  db.exec("DELETE FROM docker_stacks");
  agent.flags.corrupt = true;
  assert.equal((await api(sites, create, "POST", 409)).error, "FILE_INTEGRITY");
  checkEmpty();
  agent.flags.corrupt = false;
  db.exec(
    "CREATE TRIGGER reject_site BEFORE INSERT ON audit WHEN NEW.action='cert_center.site_changed' BEGIN SELECT RAISE(ABORT,'failure'); END",
  );
  await api(sites, create, "POST", 500);
  checkEmpty();
  db.exec("DROP TRIGGER reject_site");
  const prior = (
    await api(certificates + "/" + cert.id + "/deployments", {
      v: 1,
      device_id: create.device_id,
      root_id: create.gateway.root_id,
      target_dir: "farhelm-gateway/" + cert.id,
      auto_deploy: false,
    })
  ).deployment;
  const retry = await api(sites, create);
  assert.equal(retry.deployment.id, prior.id);
  assert.equal(retry.deployment.auto_deploy, true);
  assert.equal(retry.deployment.reload_target, retry.gateway.stack_id);
  await deployed(agent, retry);
  assertFiles(agent, cert);
  agent.flags.deny = true;
  const before = await api(sites);
  assert.equal(
    (
      await api(
        sites + "/" + retry.site.id,
        { ...revision(retry.site), upstream: "9999" },
        "PUT",
        409,
      )
    ).error,
    "FILE_PROTECTED",
  );
  const after = await api(sites);
  assert.equal(after.items[0].deployment_status, "failed");
  assert.equal(after.items[0].upstream, before.items[0].upstream);
  assert.equal(after.items[0].revision, before.items[0].revision);
  assert.deepEqual(after.gateways, before.gateways);
  assert.equal(agent.tasks.size, 1);
  assert.ok(audit().has("cert_center.deployed"));
});
