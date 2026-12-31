import "reflect-metadata";
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  createPrivateKey,
  randomBytes,
  randomUUID,
  X509Certificate,
} from "node:crypto";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  Pkcs10CertificateRequest,
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { WebSocket } from "ws";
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
import { canonical, hash, token } from "../src/util.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";

const root = mkdtempSync(join(tmpdir(), "farhelm-certs-"));
execFileSync(
  "bash",
  [
    fileURLToPath(
      new URL("../../../deploy/dev/generate-tls.sh", import.meta.url),
    ),
    join(root, "tls"),
  ],
  { stdio: "ignore" },
);
after(() => rmSync(root, { recursive: true, force: true }));
const password = "cert-center-test1",
  base = "/api/v1/cert-center",
  providers = "/dns-providers",
  certs = "/certificates";
const domains = ["example.com", "*.example.com"];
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
const alg = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const keyPair = () => crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
function params(days: number, names: string[]) {
  return {
    serialNumber: randomBytes(12).toString("hex"),
    signingAlgorithm: alg,
    notBefore: new Date(Date.now() - 2 * day),
    notAfter: new Date(Date.now() + days * day),
    extensions: [
      new SubjectAlternativeNameExtension(
        names.map((value) => ({ type: "dns" as const, value })),
      ),
    ],
  };
}
async function pem(days = 90, names = domains) {
  const keys = await keyPair();
  const cert = await X509CertificateGenerator.createSelfSigned({
    name: "CN=example.com",
    keys,
    ...params(days, names),
  });
  const key = createPrivateKey({
    key: Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
    format: "der",
    type: "pkcs8",
  });
  return {
    cert_pem: cert.toString("pem") + "\n",
    key_pem: key.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}
async function fixture(t: TestContext, issuer?: AcmeIssuer) {
  const dataDir = mkdtempSync(join(root, "data-")),
    created: string[] = [],
    removed: string[] = [];
  const config = {
    dataDir,
    tlsCert: join(root, "tls/server.crt"),
    tlsKey: join(root, "tls/server.key"),
    testMode: true,
    adminUsername: "admin",
    adminPassword: password,
    certCenterPropagationMs: 0,
    certCenterAcmeIssuer:
      issuer ??
      (async () => {
        throw Error("unexpected external order");
      }),
    dnsFetch: async (url: string, init: RequestInit) => {
      assert.equal(
        new Headers(init.headers).get("authorization"),
        "Bearer sensitive-credential",
      );
      if (init.method === "GET")
        return Response.json({
          success: true,
          result: [{ name: "example.com", id: "zone" }],
        });
      if (init.method === "POST") {
        const data = JSON.parse(String(init.body));
        assert.equal(data.name, "_acme-challenge.example.com");
        created.push(JSON.parse(data.content));
        return Response.json({
          success: true,
          result: { id: String(created.length) },
        });
      }
      removed.push(url.split("/").at(-1)!);
      return Response.json({ success: true, result: {} });
    },
  };
  const s = await buildServer(config),
    {
      app,
      store: { db },
    } = s;
  let socket: WebSocket | undefined;
  t.after(async () => {
    socket?.terminate();
    await s.close();
  });
  const login = async (username: string) =>
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/login",
        payload: { username, password },
      })
    ).json().access_token;
  const admin = await login("admin");
  const rootId = randomUUID(),
    deviceToken = token(),
    actor = String(
      db.prepare("SELECT id FROM users WHERE username='admin'").get()!.id,
    );
  db.exec(
    "INSERT INTO devices(id,name,public_key,created_at) VALUES('device','host','device',1),('other','other','other',1)",
  );
  db.prepare(
    "INSERT INTO device_tokens(token_hash,device_id,expires_at,scope) VALUES(?,'device',?,'agent-control-output')",
  ).run(hash(deviceToken), Date.now() + 300000);
  const actions = JSON.stringify(["read", "write", "upload", "permissions"]);
  db.prepare(
    "INSERT INTO file_roots VALUES(?,'device','TLS','/srv/certs','1:2',NULL,?,1)",
  ).run(rootId, actions);
  db.prepare("INSERT INTO file_authorizations VALUES(?,'user',?,?)").run(
    rootId,
    actor,
    actions,
  );
  const target = {
    v: 1,
    device_id: "device",
    root_id: rootId,
    target_dir: "ssl/site",
  };
  async function api(
    path: string,
    payload?: object,
    method: "GET" | "POST" | "PUT" | "DELETE" = payload ? "POST" : "GET",
    expected = 200,
    auth = admin,
  ) {
    const res = await app.inject({
      method,
      url: base + path,
      payload,
      headers: { authorization: "Bearer " + auth },
    });
    assert.equal(res.headers["cache-control"], "no-store");
    assert.doesNotMatch(
      res.body,
      /PRIVATE KEY|sensitive-credential|credentials_enc|key_pem|key_enc|account_key|upstream-private/,
    );
    assert.equal(res.statusCode, expected, res.body.slice(0, 140));
    const body = res.json();
    if (expected === 200) {
      assertValid("cert-center-response", body);
      if (payload) assertValid("cert-center-request", payload);
    }
    return body;
  }
  const audit = () => {
    const rows = db
      .prepare(
        "SELECT id,at,actor_id,device_id,task_id,action,detail_json FROM audit WHERE action LIKE 'cert_center.%'",
      )
      .all();
    assert.ok(rows.length);
    for (const { detail_json, ...info } of rows)
      assertValid("audit", {
        ...info,
        detail: JSON.parse(String(detail_json)),
      });
    for (const sql of [
      "SELECT * FROM audit",
      "SELECT * FROM tasks",
      "SELECT * FROM managed_certificates",
      "SELECT * FROM dns_providers",
    ]) {
      assert.doesNotMatch(
        JSON.stringify(db.prepare(sql).all()),
        /PRIVATE KEY|sensitive-credential|upstream-private/,
      );
    }
    return new Set(rows.map((r) => r.action));
  };
  const connect = async () => {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const agent = new WebSocket(
      "wss://localhost:" + (app.server.address() as any).port + "/agent/ws",
      {
        ca: readFileSync(join(root, "tls/ca.crt")),
        headers: {
          authorization: "Bearer " + deviceToken,
          "x-farhelm-files": "v1",
          "x-farhelm-file-changes": "v1",
          "x-farhelm-docker-read": "v1",
          "x-farhelm-docker-manage": "v1",
          "x-farhelm-services": "v1",
          "x-farhelm-service-control": "v1",
        },
      },
    );
    socket = agent;
    await once(agent, "open");
    const mock = mockAgent(s, agent, deviceToken);
    agent.send(
      JSON.stringify({
        v: 1,
        type: "agent.hello",
        body: { agent_version: "cert-test", capabilities: ["docker_compose"] },
      }),
    );
    for (let i = 0; i < 200; i++) {
      const r = await app.inject({
        url: "/api/v1/devices/device/files/roots",
        headers: { authorization: "Bearer " + admin },
      });
      if (r.statusCode === 200) return mock;
      await delay(10);
    }
    throw Error("Agent did not become ready");
  };
  return {
    s,
    config,
    db,
    actor,
    target,
    created,
    removed,
    admin,
    api,
    audit,
    login,
    connect,
    drain: s.testHooks!.drainCertificates,
    scan: s.testHooks!.scanCertificates,
  };
}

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

function mockAgent(
  s: Awaited<ReturnType<typeof buildServer>>,
  socket: WebSocket,
  access: string,
) {
  const { db } = s.store;
  const files = new Map<
    string,
    { kind: string; mode: number; version: string; bytes: Buffer }
  >();
  const stages = new Map<string, Buffer>(),
    tasks = new Map<string, any>();
  const flags = { corrupt: false, revoke: false, deny: false, skipped: false };
  const plans: string[] = [],
    acks = new Set<string>();
  let failure: unknown;
  const send = (type: string, body: object) =>
    socket.send(JSON.stringify({ v: 1, type, body }));
  function finish(task_id: string, outcome: object) {
    const at = Date.now();
    for (const [i, kind] of ["accepted", "started", "finished"].entries()) {
      const payload =
        i === 2
          ? {
              status: "SUCCEEDED",
              started_at: at,
              finished_at: at,
              audit_complete: true,
              ...outcome,
            }
          : {};
      const event = {
        event_id: randomUUID(),
        seq: i + 1,
        kind,
        task_id,
        at,
        payload,
      };
      assertValid("event", event);
      send("task.event", event);
    }
  }
  async function exchange(id: string, status = 200) {
    const r = await s.app.inject({
      url: "/api/agent/files/" + id,
      headers: { authorization: "Bearer " + access },
    });
    assert.equal(r.statusCode, status);
    return r.rawPayload;
  }
  async function file(b: any) {
    const { kind, plan, task, request_id } = b;
    const path = plan?.path ?? b.path;
    assert.equal(b.root, "/srv/certs");
    const item = files.get(path);
    if (kind === "stat")
      return !item
        ? { error: "FILE_NOT_FOUND" }
        : {
            kind: item.kind,
            mode: item.mode,
            version: item.version,
            uid: 1,
            gid: 1,
            modified: 1,
            mount: null,
            size: item.bytes.length,
            name: path.split("/").at(-1),
          };
    if (kind === "stage") {
      if (flags.revoke) {
        db.exec("DELETE FROM file_authorizations");
        await exchange(request_id, 403);
        flags.skipped = true;
        return { error: "FILE_PROTECTED" };
      }
      const data = await exchange(request_id);
      assert.equal(data.length, b.size);
      assert.equal(hash(data), b.digest);
      stages.set(b.stage, data);
      return {
        offset: b.size,
        sha256: flags.corrupt ? hash("corrupt") : b.digest,
      };
    }
    if (kind === "discard") {
      stages.delete(b.stage);
      return { cancelled: true };
    }
    if (kind === "prepare") {
      if (flags.deny) return { error: "FILE_PROTECTED" };
      if (plan.version) assert.equal(item!.version, plan.version);
      else assert.equal(item, undefined);
      return {
        stamp: hash(canonical(plan)),
        before: item ? hash(item.bytes) : null,
        mode: item?.mode ?? null,
        gid: item ? 1 : null,
        count: 1,
        size: item?.bytes.length ?? 0,
        backup: plan.op === "replace",
      };
    }
    assert.equal(kind, "apply");
    const { payload_hash, ...unsigned } = task;
    assert.equal(hash(canonical(unsigned)), payload_hash);
    assert.equal(
      task.target,
      hash(canonical([b.root, b.anchor, b.root_id, plan, b.stamp, b.policy])),
    );
    assert.equal(s.store.task(task.task_id).status, "SENT");
    assert.equal((await exchange(request_id)).toString(), task.task_id);
    assert.ok(
      db
        .prepare(
          "SELECT 1 FROM audit WHERE task_id=? AND action='file.change' AND json_extract(detail_json,'$.result')='authorized'",
        )
        .get(task.task_id),
    );
    plans.push(plan.op + ":" + path);
    const version = hash(randomUUID());
    if (plan.op === "mkdir" || plan.op === "create")
      files.set(path, {
        kind: plan.op === "mkdir" ? "dir" : "file",
        mode: plan.op === "mkdir" ? 0o700 : 0o600,
        version,
        bytes: Buffer.alloc(0),
      });
    else if (plan.op === "chmod")
      Object.assign(item!, { mode: plan.mode, version });
    else {
      assert.equal(plan.op, "replace");
      const bytes = stages.get(plan.stage)!;
      assert.equal(hash(bytes), plan.digest);
      if (bytes.toString().includes("PRIVATE KEY"))
        assert.equal(item!.mode, 0o600);
      Object.assign(item!, { bytes, version });
      stages.delete(plan.stage);
    }
    send("agent.files.result", { request_id, result: { applied: true } });
    // A query response is not a receipt. No following step can run yet.
    await delay(2);
    assert.equal(
      db
        .prepare("SELECT settle_by FROM file_operations WHERE task_id=?")
        .get(task.task_id)!.settle_by !== null,
      true,
    );
    finish(task.task_id, { file_result: "SUCCEEDED" });
  }
  async function receive(raw: string) {
    const env = JSON.parse(raw),
      { type, body } = env;
    const { request_id, query } = body;
    if (type === "error") assert.fail(body.code);
    if (type === "event.ack") acks.add(body.event_id);
    if (type === "agent.files.query") {
      assertValid("file-query", env);
      const result = await file(body);
      if (result) {
        const reply = { request_id, result };
        assertValid("file-result", {
          v: 1,
          type: "agent.files.result",
          body: reply,
        });
        send("agent.files.result", reply);
      }
    } else if (type === "agent.docker.query") {
      assertValid("docker-query", env);
      const data =
        query.container_id === "missing"
          ? { error: "DOCKER_NOT_FOUND" }
          : {
              id: "abc123",
              name: "proxy",
              image: "caddy:2",
              state: "running",
              status: "Up",
              created_at: 1,
              ports: [],
              compose_project: null,
              compose_service: null,
              managed: false,
              health: null,
              mounts: [],
              networks: [],
              restart_policy: "always",
              started_at: 1,
              env: [],
            };
      send("agent.docker.result", { request_id, data });
    } else if (type === "agent.services.query") {
      assertValid("service-query", env);
      const { v, device_id, source, favorite, can_logs, binding, ...detail } =
        JSON.parse(
          readFileSync(
            new URL(
              "../../../contracts/v1/fixtures/valid/service-detail.json",
              import.meta.url,
            ),
            "utf8",
          ),
        );
      const data =
        query.kind === "prepare"
          ? { ready: true }
          : {
              ...detail,
              revision: hash("unit"),
              blocked: "",
              actions: ["reload", "restart"],
            };
      send("agent.services.result", { request_id, data });
    } else if (type === "task.assign" && !tasks.has(body.task_id)) {
      assertValid("task", body);
      assert.equal(s.store.task(body.task_id).status, "SENT");
      tasks.set(body.task_id, body);
      if (body.action === "docker.container")
        finish(body.task_id, { docker_result: "done" });
      if (body.action === "service.control")
        finish(body.task_id, {
          service_result: "done",
          active: "active",
          sub: "running",
          verified: true,
        });
    }
  }
  socket.on("message", (raw) => {
    void receive(raw.toString()).catch((e) => {
      failure = e;
      socket.terminate();
    });
  });
  return {
    files,
    stages,
    tasks,
    flags,
    plans,
    acks,
    check() {
      if (failure) throw failure;
    },
    failCompose(id: string) {
      finish(id, {
        status: "FAILED",
        reason: "SPAWN_FAILED",
        cleanup: "not_started",
        exit_code: null,
        started_at: null,
        stdout: null,
        stderr: null,
      });
    },
    async assignment(id: string) {
      for (let i = 0; i < 100 && !tasks.has(id) && !failure; i++)
        await delay(10);
      if (failure) throw failure;
      assert.ok(tasks.has(id), "reload task missing");
      return tasks.get(id);
    },
  };
}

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
    assert.equal(
      (await deploy("partial")).last_error,
      "SERVICE_PERMISSION_DENIED",
    );
    db.prepare(
      "INSERT INTO service_authorizations VALUES('device','orders.service',1,?)",
    ).run(JSON.stringify([{ kind: "user", id: actor, actions: ["reload"] }]));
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
