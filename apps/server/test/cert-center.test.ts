import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, X509Certificate } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  Pkcs10CertificateRequest,
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { Client } from "../src/acme-native.js";
import {
  accountKey,
  day,
  issueDnsCertificate,
  parsePem,
  validity,
  type AcmeIssuer,
} from "../src/cert-center-acme.js";
import { dnsProvider } from "../src/dns-providers.js";
import { Credentials } from "../src/credentials.js";
import { buildServer } from "../src/server.js";
import { hash } from "../src/util.js";
import {
  domains,
  fixture,
  keyPair,
  params,
  password,
  pem,
} from "./cert-center-fixture.js";
const providers = "/dns-providers",
  certs = "/certificates";
const dns = {
  v: 1,
  name: "primary",
  provider: "cloudflare",
  credentials: { api_token: "sensitive-credential" },
};
const acme = {
  v: 1,
  name: "edge",
  source: "acme_dns",
  domains,
  acme_email: "admin@example.com",
};
test("manual PEM checks are strict, metadata is public, revisions and deletes are guarded", async (t) => {
  const { api, db, config, audit } = await fixture(t);
  const draft = {
    v: 1,
    name: "portal",
    source: "manual",
    ...(await pem(15, ["*.example.com"])),
  };
  const another = await pem();
  for (const [bad, error] of [
    [{ cert_pem: "broken" }, "INVALID_CERT_PEM"],
    [{ cert_pem: draft.cert_pem + draft.key_pem }, "INVALID_CERT_PEM"],
    [
      {
        cert_pem:
          draft.cert_pem +
          "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----",
      },
      "INVALID_CERT_PEM",
    ],
    [{ cert_pem: "a".repeat(256 * 1024 + 1) }, "INVALID_CERT_PEM"],
    [{ key_pem: "broken" }, "INVALID_KEY_PEM"],
    [{ key_pem: another.key_pem }, "CERT_KEY_MISMATCH"],
    [{ key_pem: draft.key_pem + draft.key_pem }, "INVALID_KEY_PEM"],
  ] as const)
    assert.equal(
      (await api(certs, { ...draft, ...bad }, "POST", 400)).error,
      error,
    );
  const c = (await api(certs, draft)).certificate,
    path = certs + "/" + c.id;
  assert.equal(c.status, "expiring");
  assert.equal(c.days_remaining, 15);
  assert.equal(c.auto_renew, false);
  assert.deepEqual(new Set(c.domains), new Set(domains));
  assert.equal(c.fingerprint, hash(new X509Certificate(draft.cert_pem).raw));
  assert.equal(new X509Certificate(c.cert_pem).subject, c.subject);
  const key = String(
    db.prepare("SELECT key_enc FROM managed_certificates").get()!.key_enc,
  );
  const creds = new Credentials(config.dataDir, true);
  assert.equal(creds.open("managed-cert:" + c.id, key).pem, draft.key_pem);
  assert.throws(() => creds.open("managed-cert:" + randomUUID(), key));
  const listed = (await api(certs + "?q=EXAMPLE&source=manual&status=expiring"))
    .items;
  assert.equal(listed.length, 1);
  assert.ok(!("cert_pem" in listed[0]));
  assert.equal((await api(certs + "?q=missing")).items.length, 0);
  assert.equal(
    (await api(path + "/issue", { v: 1, revision: 1 }, "POST", 409)).error,
    "CERT_NOT_ACME",
  );
  await api(path, { v: 1, revision: 1, key_pem: another.key_pem }, "PUT", 400);
  const revision = (
    await api(path, { v: 1, revision: 1, renew_before_days: 7 }, "PUT")
  ).certificate.revision;
  assert.equal((await api(path)).certificate.status, "valid");
  assert.equal(
    (await api(path, { v: 1, revision: 1, name: "old" }, "PUT", 409)).error,
    "REVISION_CONFLICT",
  );
  const expired = await pem(-1);
  assert.equal(
    (await api(path, { v: 1, revision, ...expired }, "PUT")).certificate.status,
    "expired",
  );
  await api(path, { v: 1, revision: revision + 1 }, "DELETE");
  await api(path, undefined, "GET", 404);
  assert.equal(validity(30 * day, 30, 0), "expiring");
  assert.equal(validity(0, 30, 0), "expired");
  assert.ok(audit().has("cert_center.certificate_changed"));
});

test("provider secrets, authorization, explicit pending issuance, disabled renewal and reference protection", async (t) => {
  const { s, api, db, login, admin, audit, config, drain, scan } =
    await fixture(t, async () => pem());
  s.store.seedUser({
    username: "viewer",
    password,
    role: "business",
    deviceScope: "*",
  });
  const other = await login("viewer");
  assert.equal(
    (await api(certs, undefined, "GET", 403, other)).error,
    "ADMIN_REQUIRED",
  );
  await api(providers, dns, "POST", 403, other);
  const tokenResponse = await s.app.inject({
    method: "POST",
    url: "/api/v1/api-tokens",
    headers: { authorization: "Bearer " + admin },
    payload: {
      v: 1,
      name: "test",
      permissions: ["devices.read"],
      device_scope: ["device"],
      expires_at: Date.now() + 3600000,
    },
  });
  assert.equal(tokenResponse.statusCode, 200);
  const bearer = tokenResponse.json().secret;
  assert.equal(
    (await api(providers, dns, "POST", 403, bearer)).error,
    "INTERACTIVE_LOGIN_REQUIRED",
  );
  assert.equal(
    (await api(certs, undefined, "GET", 403, bearer)).error,
    "API_TOKEN_ENDPOINT_DENIED",
  );
  await api(providers, { ...dns, provider: "constructor" }, "POST", 400);
  await api(
    providers,
    { ...dns, credentials: { secret_key: "bad" } },
    "POST",
    400,
  );
  const p = (await api(providers, dns)).provider,
    path = providers + "/" + p.id;
  assert.equal(
    (await api(providers, dns, "POST", 409)).error,
    "DNS_PROVIDER_NAME_EXISTS",
  );
  const encrypted = () =>
    String(
      db.prepare("SELECT credentials_enc FROM dns_providers").get()!
        .credentials_enc,
    );
  const enc = encrypted();
  assert.deepEqual(
    new Credentials(config.dataDir, true).open("dns-provider:" + p.id, enc),
    dns.credentials,
  );
  await api(path, { v: 1, revision: 1, name: "new" }, "PUT");
  await api(path, { v: 1, revision: 2, keep_credentials: true }, "PUT");
  assert.equal(enc, encrypted());
  await api(
    path,
    { v: 1, revision: 3, credentials: { api_token: "changed" } },
    "PUT",
  );
  assert.notEqual(enc, encrypted());
  assert.equal((await api(providers)).items[0].name, "new");
  await api(
    path,
    { v: 1, revision: 4, provider: "aliyun", keep_credentials: true },
    "PUT",
    400,
  );
  const draft = {
    ...acme,
    dns_provider_id: p.id,
    issue_now: false,
    auto_renew: false,
  };
  for (const bad of [
    { domains: ["a..com"] },
    { domains: ["example.com", "EXAMPLE.com"] },
    { domains: ["*.com"] },
    { domains: ["127.0.0.1"] },
    { domains: Array(33).fill("abc.com") },
    { acme_email: "ops@_bad" },
    { renew_before_days: 61 },
    { issue_now: 1 },
  ]) {
    await api(certs, { ...draft, ...bad }, "POST", 400);
  }
  const pending = (await api(certs, draft)).certificate,
    url = certs + "/" + pending.id;
  assert.equal(pending.status, "pending");
  assert.equal(pending.cert_pem, null);
  assert.equal(
    (await api(path, { v: 1, revision: 4 }, "DELETE", 409)).error,
    "DNS_PROVIDER_IN_USE",
  );
  assert.equal(
    (await api(url + "/issue", { v: 1, revision: 1 })).certificate.status,
    "issuing",
  );
  await drain();
  const current = (await api(url)).certificate;
  assert.equal(current.status, "valid");
  assert.equal(current.next_attempt_at, null);
  db.exec("UPDATE managed_certificates SET expires_at=0");
  scan();
  await drain();
  assert.equal((await api(url)).certificate.status, "expired");
  await api(url, { v: 1, revision: current.revision }, "DELETE");
  await api(path, { v: 1, revision: 4 }, "DELETE");
  assert.equal((await api(providers)).items.length, 0);
  assert.ok(audit().has("cert_center.dns_provider_changed"));
});

function fakeCa(input: Parameters<AcmeIssuer>[0], failAt?: string) {
  const real = new Client({
    directoryUrl: "https://ca.invalid/directory",
    accountKey: input.accountKey,
  });
  const challenges = domains.map((_, i) => ({
    type: "dns-01",
    status: "pending",
    token: "token-" + i,
    url: "https://ca.invalid/" + i,
  }));
  let certificate = "";
  const client = {
    async createAccount(body: any) {
      assert.deepEqual(body, {
        contact: ["mailto:admin@example.com"],
        termsOfServiceAgreed: true,
      });
    },
    async createOrder(body: any) {
      assert.deepEqual(
        body.identifiers,
        domains.map((value) => ({ type: "dns", value })),
      );
      return { status: "pending" };
    },
    async getAuthorizations() {
      return challenges.map((challenge, i) => ({
        wildcard: i === 1,
        status: "pending",
        identifier: { type: "dns", value: "example.com" },
        challenges: [challenge],
      }));
    },
    getChallengeKeyAuthorization: real.getChallengeKeyAuthorization.bind(real),
    async completeChallenge() {
      if (failAt === "complete") throw Error("upstream-private");
    },
    async waitForValidStatus() {
      if (failAt === "wait") throw Error("upstream-private");
    },
    async finalizeOrder(_: unknown, csr: Buffer) {
      const parsed = new Pkcs10CertificateRequest(csr);
      assert.deepEqual(
        parsed
          .getExtension<SubjectAlternativeNameExtension>("2.5.29.17")!
          .names.items.map((n) => n.value),
        domains,
      );
      const keys = await keyPair();
      certificate = (
        await X509CertificateGenerator.create({
          subject: "CN=example.com",
          issuer: "CN=Test CA",
          publicKey: parsed.publicKey,
          signingKey: keys.privateKey,
          ...params(90, domains),
        })
      ).toString("pem");
      return {};
    },
    async getCertificate() {
      return certificate;
    },
  };
  return {
    client: client as any,
    expected: () =>
      Promise.all(
        challenges.map((c) => real.getChallengeKeyAuthorization(c as any)),
      ),
  };
}
test("DNS-01 uses the client's exact digest, cleans both records on failure and persists retry gates", async (t) => {
  let attempts = 0;
  const expected: string[] = [];
  const { api, db, drain, created, removed, scan, audit } = await fixture(
    t,
    async (input) => {
      const fake = fakeCa(input, attempts++ === 0 ? "wait" : undefined);
      expected.push(...(await fake.expected()));
      return issueDnsCertificate(input, fake.client);
    },
  );
  const p = (await api(providers, dns)).provider;
  const c = (await api(certs, { ...acme, dns_provider_id: p.id })).certificate,
    url = certs + "/" + c.id;
  assert.equal(c.status, "issuing");
  await drain();
  const failed = (await api(url)).certificate;
  assert.equal(failed.status, "error");
  assert.equal(failed.last_error, "ACME_REQUEST_FAILED");
  assert.deepEqual(created, expected);
  assert.equal(new Set(created).size, 2);
  assert.deepEqual(removed, ["1", "2"]);
  assert.ok(failed.retry_allowed_at > Date.now());
  assert.equal(
    (
      await api(
        url + "/issue",
        { v: 1, revision: failed.revision },
        "POST",
        409,
      )
    ).error,
    "CERT_RETRY_LATER",
  );
  scan();
  await drain();
  assert.equal(attempts, 1);
  db.exec(
    "UPDATE managed_certificates SET next_attempt_at=0,retry_allowed_at=0",
  );
  scan();
  await drain();
  assert.equal(attempts, 2);
  const current = (await api(url)).certificate;
  assert.equal(current.status, "valid");
  assert.equal(current.last_error, null);
  assert.deepEqual(created, expected);
  assert.deepEqual(removed, ["1", "2", "3", "4"]);
  assert.ok(audit().has("cert_center.certificate_issued"));
});
test("a failed cleanup never skips the other record and partial provisioning is unwound", async () => {
  for (const mode of ["delete", "create"]) {
    let creates = 0,
      deletes = 0;
    const dnsAdapter = dnsProvider(
      { provider: "cloudflare", credentials: dns.credentials },
      async (_, init) => {
        if (init.method === "GET")
          return Response.json({
            success: true,
            result: [{ name: "example.com", id: "zone" }],
          });
        if (init.method === "POST") {
          creates++;
          if (mode === "create" && creates === 2) throw Error("private");
          return Response.json({
            success: true,
            result: { id: String(creates) },
          });
        }
        deletes++;
        if (mode === "delete" && deletes === 1) throw Error("private");
        return Response.json({ success: true, result: {} });
      },
    );
    const input = {
      domains,
      email: acme.acme_email,
      accountKey: accountKey(),
      dns: dnsAdapter,
      propagationMs: 0,
      signal: new AbortController().signal,
    };
    await assert.rejects(
      issueDnsCertificate(input, fakeCa(input, "complete").client),
      mode === "delete" ? /DNS_CLEANUP_FAILED/ : /DNS_REQUEST_FAILED/,
    );
    assert.equal(deletes, mode === "delete" ? 2 : 1);
  }
});

test("certificate targets bootstrap the system root without grants and publish write-only PEMs", async (t) => {
  const { api, db, connect, drain, target, audit } = await fixture(t);
  const agent = await connect({ systemRoot: true });
  const material = await pem();
  const c = (
    await api(certs, { v: 1, source: "manual", name: "tls", ...material })
  ).certificate;
  const collection = certs + "/" + c.id + "/deployments";
  const device = { v: 1, device_id: "device" };
  const first = (await api(collection, device)).deployment;
  assert.deepEqual(agent.probes, ["/"]);
  assert.equal(first.target_dir, "var/lib/farhelm-certs/" + c.id);
  assert.equal(
    db.prepare("SELECT path FROM file_roots WHERE id=?").get(first.root_id)
      ?.path,
    "/",
  );
  assert.equal(
    db.prepare("SELECT count(*) n FROM file_authorizations").get()?.n,
    0,
  );
  for (const path of [
    "etc/ssh/keys",
    "proc/keys",
    "var/lib/farhelm-agent",
    ".ssh",
    "etc/ssl/private",
    "a:b",
    "a/$home",
  ]) {
    assert.equal(
      (
        await api(
          collection,
          { ...device, root_id: first.root_id, target_dir: path },
          "POST",
          400,
        )
      ).error,
      "FILE_PROTECTED",
    );
  }
  const dir = "var/lib/farhelm-certs/example.com";
  const row = (
    await api(collection, {
      ...device,
      root_id: first.root_id,
      target_dir: dir,
    })
  ).deployment;
  await api(collection + "/" + row.id + "/deploy", {
    v: 1,
    revision: row.revision,
  });
  await drain();
  agent.check();
  const current = (await api(certs + "/" + c.id)).certificate.deployments.find(
    (d: any) => d.id === row.id,
  );
  assert.equal(current.last_status, "succeeded", current.last_error);
  assert.deepEqual(agent.plans, [
    "mkdir:" + dir,
    "replace:" + dir + "/privkey.pem",
    "replace:" + dir + "/fullchain.pem",
  ]);
  assert.equal(agent.files.get(dir + "/privkey.pem")?.mode, 0o600);
  assert.equal(agent.files.get(dir + "/fullchain.pem")?.mode, 0o644);
  assert.equal(
    parsePem(
      agent.files.get(dir + "/fullchain.pem")!.bytes.toString(),
      agent.files.get(dir + "/privkey.pem")!.bytes.toString(),
    ).fingerprint,
    c.fingerprint,
  );
  await api(collection, target);
  assert.equal(
    (
      await api(
        collection,
        { ...device, root_id: first.root_id, target_dir: "srv/certs/ssl/site" },
        "POST",
        409,
      )
    ).error,
    "CERT_PATH_IN_USE",
  );
  assert.ok(audit().has("cert_center.deployed"));
});

test(
  "Agent file stages, release gates, ordered durable receipts and all reload channels",
  { timeout: 60000 },
  async (t) => {
    const { api, db, actor, target, connect, drain, audit } = await fixture(t);
    const agent = await connect(),
      first = await pem();
    const c = (
        await api(certs, { v: 1, source: "manual", name: "web", ...first })
      ).certificate,
      url = certs + "/" + c.id,
      collection = url + "/deployments";
    for (const bad of [
      { target_dir: "/etc" },
      { target_dir: "a/../b" },
      { target_dir: "a\nb" },
      { key_filename: "a/b" },
      { cert_filename: "..pem" },
      { cert_filename: "privkey.pem" },
      {
        reload_kind: "docker_container",
        reload_target: "abc",
        reload_action: "reload",
      },
      {
        reload_kind: "systemd_service",
        reload_target: "bad",
        reload_action: "restart",
      },
      { device_id: "other" },
    ])
      await api(collection, { ...target, ...bad }, "POST", 400);
    const stackId = randomUUID();
    db.prepare(
      "INSERT INTO docker_stacks(id,device_id,name,compose_yaml,created_by,created_at,updated_at) VALUES(?,'other','web','services: {}',?,1,1)",
    ).run(stackId, actor);
    const stack = {
      reload_kind: "docker_stack",
      reload_target: stackId,
      reload_action: "restart",
    };
    await api(collection, { ...target, ...stack }, "POST", 404);
    db.exec("UPDATE docker_stacks SET device_id='device'");
    let row = (await api(collection, target)).deployment;
    const path = collection + "/" + row.id;
    await api(collection, target, "POST", 409);
    const update = async (input: object) => {
      row = (await api(path, { v: 1, revision: row.revision, ...input }, "PUT"))
        .deployment;
    };
    async function deployed(status: string) {
      await drain();
      agent.check();
      row = (await api(url)).certificate.deployments[0];
      assert.equal(row.last_status, status, row.last_error);
      return row;
    }
    async function deploy(status = "succeeded") {
      const result = await api(path + "/deploy", {
        v: 1,
        revision: row.revision,
      });
      assert.equal(result.certificate.deployments[0].last_status, "deploying");
      return deployed(status);
    }
    await deploy();
    assert.equal(row.last_task_id, null);
    const key = agent.files.get("ssl/site/privkey.pem")!,
      leaf = agent.files.get("ssl/site/fullchain.pem")!;
    assert.equal(key.mode, 0o600);
    assert.equal(leaf.mode, 0o644);
    assert.equal(
      parsePem(leaf.bytes.toString(), key.bytes.toString()).fingerprint,
      c.fingerprint,
    );
    assert.deepEqual(agent.plans.slice(0, 2), ["mkdir:ssl", "mkdir:ssl/site"]);
    assert.equal(agent.stages.size, 0);
    assert.ok(agent.acks.size >= 6);
    assert.equal(
      (await api(path + "/deploy", { v: 1, revision: 1 }, "POST", 409)).error,
      "REVISION_CONFLICT",
    );

    key.mode = 0o644;
    const second = await pem();
    await update({
      reload_kind: "docker_container",
      reload_target: "abc123",
      reload_action: "restart",
    });
    const rotated = (
      await api(url, { v: 1, revision: c.revision, ...second }, "PUT")
    ).certificate;
    assert.equal(rotated.deployments[0].last_status, "deploying");
    await deployed("succeeded");
    assert.ok(agent.plans.includes("chmod:ssl/site/privkey.pem"));
    assert.equal(key.mode, 0o600);
    assert.equal(row.last_cert_fingerprint, rotated.fingerprint);
    assert.equal(key.bytes.toString(), second.key_pem);
    const docker = await agent.assignment(row.last_task_id);
    assert.equal(docker.action, "docker.container");
    assert.equal(docker.operation, "restart");

    await update(stack);
    await api(url + "/deploy", { v: 1, revision: rotated.revision });
    await deployed("succeeded");
    const compose = await agent.assignment(row.last_task_id);
    assert.equal(compose.action, "docker.compose");
    assert.equal(compose.operation, "restart");
    assert.equal(compose.stack_id, stackId);
    assert.ok(!compose.bundle_sha256);
    agent.failCompose(row.last_task_id);
    for (let i = 0; i < 120 && row.last_status === "succeeded"; i++) {
      await delay(50);
      row = (await api(url)).certificate.deployments[0];
      agent.check();
    }
    assert.equal(row.last_status, "partial");
    assert.equal(row.last_error, "CERT_RELOAD_FAILED");

    await update({
      reload_kind: "systemd_service",
      reload_target: "orders.service",
      reload_action: "reload",
    });
    await deploy();
    const service = await agent.assignment(row.last_task_id);
    assert.equal(service.action, "service.control");
    assert.equal(service.operation, "reload");
    assert.equal(service.unit, "orders.service");
    await update({ reload_kind: "docker_container", reload_target: "missing" });
    assert.equal((await deploy("partial")).last_error, "DOCKER_NOT_FOUND");

    agent.flags.corrupt = true;
    assert.equal((await deploy("failed")).last_error, "FILE_INTEGRITY");
    assert.equal(agent.stages.size, 0);
    agent.flags.corrupt = false;
    agent.flags.deny = true;
    assert.equal((await deploy("failed")).last_error, "FILE_PROTECTED");
    agent.flags.deny = false;
    agent.flags.revoke = true;
    assert.equal(
      (await deploy("failed")).last_error,
      "CERT_ROOT_PERMISSION_DENIED",
    );
    assert.ok(agent.flags.skipped);
    await api(collection, { ...target, target_dir: "elsewhere" }, "POST", 403);
    await api(path, { v: 1, revision: row.revision }, "DELETE");
    assert.equal((await api(url)).certificate.deployments.length, 0);
    assert.ok(audit().has("cert_center.deployed"));
  },
);

test(
  "scheduler reuses the encrypted account, rotates the leaf and deploys only opted-in targets",
  { timeout: 45000 },
  async (t) => {
    const accounts: string[] = [];
    const { api, db, connect, target, drain, scan, audit, config } =
      await fixture(t, async (input) => {
        accounts.push(input.accountKey);
        return issueDnsCertificate(input, fakeCa(input).client);
      });
    const agent = await connect();
    const p = (await api(providers, dns)).provider;
    const c = (
        await api(certs, { ...acme, dns_provider_id: p.id, issue_now: false })
      ).certificate,
      url = certs + "/" + c.id;
    scan();
    await drain();
    assert.equal(accounts.length, 0);
    await api(url + "/deployments", { ...target, target_dir: "" });
    await api(url + "/deployments", {
      ...target,
      target_dir: "opt-out",
      auto_deploy: false,
    });
    await api(url + "/deploy", { v: 1, revision: c.revision }, "POST", 409);
    await api(url + "/issue", { v: 1, revision: c.revision });
    await drain();
    agent.check();
    const detail = async () => (await api(url)).certificate;
    const before = await detail();
    assert.equal(before.status, "valid");
    const targetRow = (x: any) =>
      x.deployments.find((row: any) => row.auto_deploy);
    assert.equal(targetRow(before).last_status, "succeeded");
    const key = () => agent.files.get("privkey.pem")!.bytes.toString();
    const old = key();
    scan();
    await drain();
    assert.equal(accounts.length, 1);
    db.exec("UPDATE managed_certificates SET expires_at=1,next_attempt_at=0");
    scan();
    scan();
    await drain();
    agent.check();
    const after = await detail();
    assert.equal(accounts.length, 2);
    assert.equal(accounts[0], accounts[1]);
    const enc = String(
      db.prepare("SELECT acme_account_key_enc FROM managed_certificates").get()!
        .acme_account_key_enc,
    );
    assert.equal(
      new Credentials(config.dataDir, true).open("acme-account:" + c.id, enc)
        .pem,
      accounts[0],
    );
    assert.notEqual(key(), old);
    assert.notEqual(key(), accounts[0]);
    assert.notEqual(after.fingerprint, before.fingerprint);
    assert.equal(targetRow(after).last_cert_fingerprint, after.fingerprint);
    assert.equal(
      after.deployments.find((r: any) => !r.auto_deploy).last_status,
      "idle",
    );
    assert.equal(agent.files.has("opt-out"), false);
    assert.deepEqual(
      audit(),
      new Set([
        "cert_center.dns_provider_changed",
        "cert_center.certificate_changed",
        "cert_center.certificate_issued",
        "cert_center.deployment_changed",
        "cert_center.deployed",
      ]),
    );
  },
);
test("offline deployment fails visibly, privilege loss stops auto-deploy, and failed renewal preserves the current chain", async (t) => {
  let fail = false;
  const { api, db, drain, target } = await fixture(t, async () => {
    if (fail) throw Error("429 upstream-private");
    return pem();
  });
  const p = (await api(providers, dns)).provider;
  const c = (await api(certs, { ...acme, dns_provider_id: p.id })).certificate,
    url = certs + "/" + c.id;
  await drain();
  const valid = (await api(url)).certificate;
  const d = (await api(url + "/deployments", target)).deployment;
  await api(url + "/deploy", { v: 1, revision: valid.revision });
  await drain();
  const offline = (await api(url)).certificate.deployments[0];
  assert.equal(offline.last_status, "failed");
  assert.equal(offline.last_error, "AGENT_OFFLINE");
  db.exec('UPDATE file_roots SET actions=\'["read","write","upload"]\'');
  await api(url + "/issue", { v: 1, revision: valid.revision });
  await drain();
  const next = (await api(url)).certificate;
  assert.equal(next.deployments[0].last_error, "CERT_ROOT_PERMISSION_DENIED");
  fail = true;
  await api(url + "/issue", { v: 1, revision: next.revision });
  await drain();
  const error = (await api(url)).certificate;
  assert.equal(error.status, "error");
  assert.equal(error.last_error, "ACME_RATE_LIMITED");
  assert.equal(error.cert_pem, next.cert_pem);
  assert.equal(error.deployments[0].id, d.id);
  await api(url, { v: 1, revision: error.revision }, "DELETE");
  assert.equal(db.prepare("SELECT 1 FROM cert_deployments").get(), undefined);
});

test("in-flight orders block conflicting writes and shutdown unwinds DNS challenges", async (t) => {
  const started = Promise.withResolvers<void>();
  const { api, s, config, removed } = await fixture(t, async (input) => {
    const fake = fakeCa(input);
    fake.client.completeChallenge = async () => {
      started.resolve();
      await delay(60_000, undefined, { signal: input.signal });
    };
    return issueDnsCertificate(input, fake.client);
  });
  const p = (await api(providers, dns)).provider;
  const c = (await api(certs, { ...acme, dns_provider_id: p.id })).certificate,
    url = certs + "/" + c.id;
  await started.promise;
  for (const [path, method] of [
    [url + "/issue", "POST"],
    [url, "DELETE"],
    [url, "PUT"],
  ] as const)
    assert.equal(
      (await api(path, { v: 1, revision: c.revision }, method, 409)).error,
      "CERT_BUSY",
    );
  await api(
    providers + "/" + p.id,
    { v: 1, revision: p.revision, name: "changed" },
    "PUT",
    409,
  );
  await s.close();
  assert.deepEqual(removed, ["1", "2"]);
  const resumed = await buildServer(config);
  try {
    const row = resumed.store.db
      .prepare(
        "SELECT status,last_error,retry_allowed_at FROM managed_certificates",
      )
      .get()!;
    assert.equal(row.status, "error");
    assert.equal(row.last_error, "ACME_INTERRUPTED");
    assert.ok(Number(row.retry_allowed_at) > Date.now());
  } finally {
    await resumed.close();
  }
});
test("audit failure rolls back queued issuance and never releases work to the issuer", async (t) => {
  let called = false;
  const { api, db, drain } = await fixture(t, async () => {
    called = true;
    return pem();
  });
  const p = (await api(providers, dns)).provider;
  db.exec(
    "CREATE TRIGGER reject_issue BEFORE INSERT ON audit WHEN NEW.action='cert_center.certificate_issued' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END",
  );
  await api(certs, { ...acme, dns_provider_id: p.id }, "POST", 500);
  await drain();
  assert.equal(called, false);
  assert.equal((await api(certs)).items.length, 0);
});
