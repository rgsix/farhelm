import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";
import test from "node:test";
import {
  schemaFiles,
  getValidator,
  validate,
  assertValid,
} from "./validate.mjs";

const root = new URL("../../contracts/v1/", import.meta.url);
const read = (name) => JSON.parse(readFileSync(new URL(name, root), "utf8"));
const base = "https://fleet.local/contracts/v1/";
const fixtures = read("fixtures/manifest.json");

test("API token grants require device and Docker read permissions for Docker management", () => {
  for (const schema of ["api-token-create", "api-token-update"]) {
    const input = read("fixtures/valid/" + schema + ".json");
    const grant = (...permissions) =>
      validate(schema, { ...input, permissions });
    assert.ok(grant("devices.read", "docker.read"));
    assert.ok(grant("devices.read", "docker.read", "docker.manage"));
    assert.equal(grant("docker.read"), false);
    assert.equal(grant("devices.read", "docker.manage"), false);
  }
});

test("Agent sync exposes bounded status, fixed source and digest-only package identity in audit", () => {
  const response = read("fixtures/valid/agent-releases-response.json");
  const { sync, releases } = response;
  const valid = (fields) =>
    validate("agent-releases-response", {
      ...response,
      sync: { ...sync, ...fields },
    });
  for (const state of ["idle", "syncing", "up_to_date"])
    assert.ok(valid({ state, last_error: null, retry_after: null }));
  for (const change of [
    { enabled: 1 },
    { state: "upgrading" },
    { last_synced_at: -1 },
    { retry_after: "tomorrow" },
    { latest_remote_version: "v1.2.3-rc" },
    { last_error: "https://example.invalid/signed" },
    { last_error: "unexpected" },
  ])
    assert.equal(valid(change), false);
  assert.equal(validate("agent-releases-response", { v: 1, releases }), false);
  assertValid("agent-release-response", { v: 1, release: releases[0] });
  assert.equal(
    validate("agent-release-response", {
      v: 1,
      release: { ...releases[0], source: "remote" },
    }),
    false,
  );
  const audit = read("fixtures/valid/agent-release-synced-audit.json");
  for (const detail of [
    { url: "https://example.invalid" },
    { size: 0 },
    { sha256: "invalid" },
  ])
    assert.equal(
      validate("audit", { ...audit, detail: { ...audit.detail, ...detail } }),
      false,
    );
});

test("certificate center rejects secret projections, mixed providers, unbounded domains and unsafe targets", () => {
  const request = getValidator("cert-center-request"),
    response = getValidator("cert-center-response");
  const sample = (name) => read("fixtures/valid/cert-center-" + name + ".json");
  const acme = sample("acme"),
    target = sample("target"),
    { certificate } = sample("detail");
  for (const domains of [
    [],
    Array.from({ length: 33 }, (_, i) => i + ".example.com"),
    ["*.*.example.com"],
    ["*.com"],
    ["127.0.0.1"],
    ["bad_name.example.com"],
  ])
    assert.equal(request({ ...acme, domains }), false);
  for (const bad of [
    { target_dir: "/etc" },
    { target_dir: "./folder" },
    { target_dir: "a\\b" },
    { target_dir: "web/$HOME" },
    { target_dir: "web:rw" },
    { key_filename: "../key" },
    { reload_action: "stop" },
    { reload_kind: "docker_container", reload_action: "reload" },
    { reload_kind: "none" },
  ])
    assert.equal(request({ ...target, ...bad }), false);
  for (const [provider, credentials] of [
    ["cloudflare", { api_token: "fixture" }],
    ["aliyun", { access_key_id: "fixture", access_key_secret: "fixture" }],
    ["tencent", { secret_key: "fixture", secret_id: "fixture" }],
  ]) {
    const create = { v: 1, provider, name: "example", credentials };
    assertValid("cert-center-request", create);
    assert.equal(
      request({
        ...create,
        provider: provider === "cloudflare" ? "aliyun" : "cloudflare",
      }),
      false,
    );
    assert.equal(
      request({ ...create, credentials: { ...credentials, unknown: "x" } }),
      false,
    );
  }
  const providers = sample("providers");
  for (const field of [
    "key_pem",
    "key_enc",
    "acme_account_key_enc",
    "credentials",
    "credentials_enc",
  ]) {
    assert.equal(
      response({ v: 1, certificate: { ...certificate, [field]: "private" } }),
      false,
    );
    assert.equal(
      response({
        v: 1,
        items: [{ ...providers.items[0], [field]: "private" }],
      }),
      false,
    );
  }
  const audit = read("fixtures/valid/audit-cert-center.json");
  for (const action of [
    "cert_center.dns_provider_changed",
    "cert_center.certificate_changed",
    "cert_center.certificate_issued",
    "cert_center.deployment_changed",
    "cert_center.deployed",
  ])
    assert.equal(
      validate("audit", {
        ...audit,
        action,
        detail: { ...audit.detail, key_pem: "private" },
      }),
      false,
    );
});

test("HTTPS site and shared gateway contracts restrict Caddy inputs, projections and audit operations", () => {
  const request = getValidator("cert-center-request"),
    response = getValidator("cert-center-response");
  const create = read("fixtures/valid/cert-center-site-create.json"),
    update = read("fixtures/valid/cert-center-gateway-update.json"),
    result = read("fixtures/valid/cert-center-site.json");
  const { gateway, ...automatic } = create;
  const certs_subdir = "var/lib/farhelm-certs/farhelm-gateway";
  assertValid("cert-center-request", automatic);
  assertValid("cert-center-request", { ...create, gateway: { certs_subdir } });
  assertValid("cert-center-request", { v: 1, device_id: create.device_id });
  assertValid("cert-center-response", {
    ...result,
    gateway: {
      ...result.gateway,
      root_path: "/",
      certs_subdir,
      certs_host_dir: "/" + certs_subdir,
    },
  });
  for (const path of [
    "",
    "/etc",
    "a//b",
    "a/../b",
    "a:b",
    "a/$b",
    "a\nb",
    "a/./b",
  ]) {
    assert.equal(
      request({ ...create, gateway: { ...gateway, certs_subdir: path } }),
      false,
      path,
    );
    assert.equal(
      response({
        ...result,
        gateway: { ...result.gateway, certs_subdir: path },
      }),
      false,
      path,
    );
  }
  for (const upstream of [
    "1",
    "65535",
    "localhost:80",
    "127.0.0.1:8080",
    "http://app:80",
    "https://host.example.org:443",
    "[::]:80",
    "[::ffff:192.0.2.1]:8080",
    "http://[1:2:3:4:5:6:7::]:443",
    "https://[2001:db8::1]:8443",
  ]) {
    assertValid("cert-center-request", { ...create, upstream });
    assertValid("cert-center-request", {
      v: 1,
      revision: 1,
      upstream,
      enabled: false,
    });
  }
  for (const upstream of [
    8080,
    "0",
    "65536",
    "proxy:0",
    "proxy:65536",
    "x:80\n",
    "x:80 #",
    "x:80;foo",
    "x:80{uri}",
    "x:80$VAR",
    "bad host:80",
    "ftp://x:80",
    "http://x:80/",
    "x:80?q",
    "10.0.0.999:1",
    "2001:db8::1:80",
    "[fe80::1%en0]:443",
    "[1:2:3]:80",
    "[1::2::3]:80",
  ])
    assert.equal(request({ ...create, upstream }), false, String(upstream));
  for (const domain of [
    "*.example.org",
    "127.0.0.1",
    "X.example.org",
    "x..example.org",
    "x.example.org:443",
    "x.example.org\n",
    "x.org {",
    "x".repeat(64) + ".org",
  ])
    assert.equal(request({ ...create, domain }), false, domain);
  for (const bad of [
    { bind_address: "localhost" },
    { bind_address: "[::]" },
    { http_port: 0 },
    { https_port: 65536 },
    { https_port: "443" },
    { stack_id: result.gateway.stack_id },
  ]) {
    assert.equal(request({ ...update, ...bad }), false);
    assert.equal(
      request({ ...create, gateway: { ...create.gateway, ...bad } }),
      false,
    );
  }
  assert.equal(request({ v: 1, enabled: true }), false);
  assert.equal(request({ v: 1, bind_address: "::" }), false);
  assert.equal(request({ ...update, root_id: create.gateway.root_id }), false);
  assertValid("cert-center-response", {
    v: 1,
    gateway: result.gateway,
    task_id: result.task_id,
  });
  assertValid("cert-center-response", {
    v: 1,
    task_id: null,
    gateway_synced: false,
  });
  assert.equal(response({ v: 1, task_id: null, gateway_synced: true }), false);
  for (const bad of [
    { upstream: "80" },
    { upstream: "localhost:80" },
    { enabled: 1 },
    { cert_pem: "secret" },
    { deployment_status: "done" },
    { revision: 0 },
  ])
    assert.equal(
      response({ ...result, site: { ...result.site, ...bad } }),
      false,
    );
  for (const field of ["site", "gateway", "deployment"]) {
    assert.equal(
      response({ ...result, [field]: { ...result[field], key_enc: "secret" } }),
      false,
    );
  }
  for (const [kind, invalid] of [
    ["site", "sync"],
    ["gateway", "delete"],
  ]) {
    const row = read("fixtures/valid/audit-cert-center-" + kind + ".json");
    assert.equal(
      validate("audit", {
        ...row,
        detail: { ...row.detail, operation: invalid },
      }),
      false,
    );
    assert.equal(
      validate("audit", {
        ...row,
        detail: { ...row.detail, upstream: "private" },
      }),
      false,
    );
  }
});

test("system upgrades accept only stable targets and bounded job states", () => {
  const sample = (name) =>
    read("fixtures/valid/system-upgrade-" + name + ".json");
  for (const kind of ["request", "trigger"]) {
    const check = getValidator("system-upgrade-" + kind);
    for (const target_tag of [
      "main",
      "v1.2.3-beta",
      "1.2.3",
      "v01.2.3",
      "--skip-backup",
      "v1.2.3/..",
      "https://example.org",
    ]) {
      assert.equal(check({ ...sample(kind), target_tag }), false);
    }
    for (const key of ["source", "url", "agent_binary", "skip_backup"]) {
      assert.equal(check({ ...sample(kind), [key]: true }), false);
    }
  }
  const response = sample("response");
  const { job } = response;
  const finished_at = job.updated_at + 5;
  for (const state of [
    "validating",
    "downloading",
    "building",
    "backing_up",
    "restarting",
  ]) {
    assertValid("system-upgrade-response", {
      ...response,
      job: { ...job, state },
    });
  }
  for (const state of ["failed", "rolled_back", "succeeded"]) {
    const terminal = {
      ...job,
      state,
      finished_at,
      updated_at: finished_at,
      to_version: state === "succeeded" ? job.target_version : null,
      backup_dir: state === "failed" ? null : "pre-upgrade-test",
      error: state === "succeeded" ? null : "升级失败",
    };
    assertValid("system-upgrade-response", { ...response, job: terminal });
    assert.equal(
      validate("system-upgrade-queued", { v: 1, job: terminal }),
      false,
    );
    assert.equal(
      validate("system-upgrade-response", {
        ...response,
        job: { ...terminal, finished_at: null },
      }),
      false,
    );
  }
  assertValid("system-upgrade-check-response", {
    v: 1,
    current_version: response.current_version,
    latest_release: null,
    no_release: true,
  });
  assert.equal(
    validate("system-upgrade-check-response", {
      ...sample("check-response"),
      no_release: true,
    }),
    false,
  );
  assert.equal(
    validate("system-upgrade-request", {
      ...sample("request"),
      totp_code: "ABCD-EFGH",
    }),
    false,
  );
  const audit = read("fixtures/valid/audit-system-upgrade-requested.json");
  assert.equal(
    validate("audit", {
      ...audit,
      detail: { ...audit.detail, password: "never" },
    }),
    false,
  );
});

for (const fixture of fixtures) {
  test(`${fixture.valid ? "accept" : "reject"} ${fixture.path}`, () => {
    const data = read("fixtures/" + fixture.path);
    const before = structuredClone(data);
    const validate = getValidator(base + fixture.schema);
    assert.equal(
      validate(data),
      fixture.valid,
      `${fixture.reason ?? ""}\n${JSON.stringify(validate.errors, null, 2)}`,
    );
    assert.deepEqual(
      data,
      before,
      "Validation must not strip fields, coerce types or insert defaults",
    );
  });
}

test("every public schema has at least one positive fixture", () => {
  for (const schema of schemaFiles.filter((x) => x !== "common.schema.json")) {
    assert.ok(
      fixtures.some((x) => x.schema === schema && x.valid),
      `No positive fixture for ${schema}`,
    );
  }
});

test("all concrete object declarations are closed", () => {
  function check(node, path) {
    if (!node || typeof node !== "object") return;
    if (node.type === "object")
      assert.equal(
        node.additionalProperties,
        false,
        `${path} must reject unknown fields`,
      );
    for (const [key, value] of Object.entries(node))
      check(value, path + "/" + key);
  }
  for (const name of schemaFiles) check(read(name), name);
});

test("unknown fields are rejected recursively in every positive fixture", () => {
  let checked = 0;
  function paths(node, at = []) {
    if (Array.isArray(node))
      return node.flatMap((value, i) => paths(value, [...at, i]));
    if (node && typeof node === "object")
      return [
        at,
        ...Object.entries(node).flatMap(([key, value]) =>
          paths(value, [...at, key]),
        ),
      ];
    return [];
  }
  for (const fixture of fixtures.filter((f) => f.valid)) {
    const data = read("fixtures/" + fixture.path);
    const validate = getValidator(base + fixture.schema);
    for (const path of paths(data)) {
      const mutated = structuredClone(data);
      let target = mutated;
      for (const key of path) target = target[key];
      target.__unexpected_contract_field = true;
      assert.equal(
        validate(mutated),
        false,
        `${fixture.path}/${path.join("/")} accepted an unknown field`,
      );
      checked++;
    }
  }
  assert.ok(checked >= 70, `Insufficient nested coverage: ${checked}`);
});

function canonicalize(value) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number")
      assert.ok(
        Number.isSafeInteger(value),
        "Only safe integers belong in task canonicalization",
      );
    if (typeof value === "string")
      assert.ok(
        value.isWellFormed(),
        "Canonical strings must be Unicode scalar values",
      );
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return "[" + value.map(canonicalize).join(",") + "]";
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + canonicalize(value[k]))
      .join(",") +
    "}"
  );
}
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
function taskHash(task) {
  const { payload_hash, ...immutable } = task;
  return sha256(Buffer.from(canonicalize(immutable), "utf8"));
}

test("canonical task fixture fixes exact UTF-8 bytes and SHA256", () => {
  const vector = read("fixtures/canonical-task.json");
  const { payload_hash, ...immutable } = vector.task;
  assert.equal(canonicalize(immutable), vector.canonical_utf8);
  assert.equal(
    Buffer.from(vector.canonical_utf8, "utf8").toString("hex"),
    vector.canonical_hex,
  );
  assert.equal(taskHash(vector.task), vector.payload_hash);
  assert.equal(payload_hash, vector.payload_hash);
  const reversed = Object.fromEntries(Object.entries(vector.task).reverse());
  assert.equal(
    taskHash(reversed),
    payload_hash,
    "Wire key order must not change hash",
  );
  assert.equal(
    taskHash({ ...vector.task, payload_hash: "0".repeat(64) }),
    payload_hash,
    "Hash must exclude its own field",
  );
  assert.notEqual(
    taskHash({ ...vector.task, argv: [...vector.task.argv, "changed"] }),
    payload_hash,
  );
  assert.notEqual(
    taskHash({ ...vector.task, actor_id: "different-actor" }),
    payload_hash,
  );
});

test("schema rejects non-interoperable strings and non-integer numeric limits", () => {
  const vector = read("fixtures/canonical-task.json");
  const validate = getValidator(base + "task.schema.json");
  assert.equal(
    validate({ ...vector.task, argv: ["/bin/echo", "\ud800"] }),
    false,
    "Reject lone high surrogate",
  );
  assert.equal(
    validate({ ...vector.task, argv: ["/bin/echo", "\udfff"] }),
    false,
    "Reject lone low surrogate",
  );
  assert.equal(
    validate({ ...vector.task, argv: ["/bin/echo", "😀"] }),
    true,
    "Permit a valid Unicode scalar",
  );
  assert.equal(validate({ ...vector.task, timeout_ms: 100.5 }), false);
});

function privateKey(seedHex) {
  return createPrivateKey({
    key: Buffer.from("302e020100300506032b657004220420" + seedHex, "hex"),
    format: "der",
    type: "pkcs8",
  });
}
function publicKey(rawHex) {
  return createPublicKey({
    key: Buffer.from("302a300506032b6570032100" + rawHex, "hex"),
    format: "der",
    type: "spki",
  });
}

test("Ed25519 matches RFC 8032 section 7.1 TEST 1 exactly", () => {
  const vector = read("fixtures/ed25519-rfc8032.json");
  const message = Buffer.from(vector.message_hex, "hex");
  const signature = Buffer.from(vector.signature_hex, "hex");
  const key = privateKey(vector.seed_hex);
  assert.equal(
    createPublicKey(key)
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("hex"),
    vector.public_key_hex,
  );
  assert.equal(sign(null, message, key).toString("hex"), vector.signature_hex);
  assert.equal(
    verify(null, message, publicKey(vector.public_key_hex), signature),
    true,
  );
  assert.equal(
    verify(
      null,
      Buffer.from("changed"),
      publicKey(vector.public_key_hex),
      signature,
    ),
    false,
  );
});

function challengeBytes(f) {
  return Buffer.from(
    [
      "fleet-v1",
      f.server_instance,
      f.purpose,
      f.challenge_id,
      f.nonce,
      f.public_key,
      f.device_id,
      f.enrollment_token_sha256,
      String(f.expires_at),
      "",
    ].join("\n"),
    "utf8",
  );
}

test("challenge signatures bind exact fields, empty lines and terminal LF", () => {
  const fixture = read("fixtures/challenge-signatures.json");
  const key = publicKey(fixture.public_key_hex);
  for (const vector of fixture.cases) {
    const bytes = challengeBytes(vector.fields);
    const signature = Buffer.from(vector.signature, "base64");
    assert.equal(bytes.toString("utf8"), vector.signing_payload_utf8);
    assert.equal(bytes.toString("hex"), vector.signing_payload_hex);
    assert.equal(bytes.toString("base64"), vector.response.signing_payload);
    assert.equal(bytes.at(-1), 10, "Terminal LF is mandatory");
    assert.equal(
      vector.fields.nonce,
      Buffer.from(vector.fields.nonce, "base64").toString("base64"),
    );
    assert.equal(Buffer.from(vector.fields.nonce, "base64").length, 32);
    assert.equal(
      vector.fields.enrollment_token_sha256,
      vector.enrollment_token ? sha256(vector.enrollment_token) : "",
    );
    assert.equal(
      sign(null, bytes, privateKey(fixture.seed_hex)).toString("base64"),
      vector.signature,
    );
    assert.equal(verify(null, bytes, key, signature), true);
    assert.equal(
      verify(null, bytes.subarray(0, -1), key, signature),
      false,
      "Dropping final LF changes the signed bytes",
    );
    assert.equal(
      verify(
        null,
        Buffer.from(bytes.toString().replaceAll("\n", "\r\n")),
        key,
        signature,
      ),
      false,
      "CRLF is not canonical",
    );
    assert.equal(
      verify(
        null,
        Buffer.from(bytes.toString().replace("fleet-v1", "fleet-v2")),
        key,
        signature,
      ),
      false,
      "Domain separation is signed",
    );
    for (const field of Object.keys(vector.fields)) {
      const altered = {
        ...vector.fields,
        [field]:
          field === "expires_at"
            ? vector.fields[field] + 1
            : String(vector.fields[field]) + "x",
      };
      assert.equal(
        verify(null, challengeBytes(altered), key, signature),
        false,
        `${field} must be bound`,
      );
    }
  }
});

test("frame limit is UTF-8 bytes, a transport invariant beyond JSON Schema", () => {
  const frame = {
    v: 1,
    type: "task.assign",
    body: read("fixtures/canonical-task.json").task,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(frame), "utf8") <= 65536);
  const unicode = "界".repeat(22000);
  assert.ok(unicode.length < 65536);
  assert.ok(Buffer.byteLength(unicode, "utf8") > 65536);
});

test("public helper accepts names and reports errors without mutating inputs", () => {
  const task = read("fixtures/canonical-task.json").task;
  assert.equal(validate("task", task), true);
  assert.equal(validate.errors, null);
  assert.equal(validate("task.schema.json", { ...task, uid: 0 }), false);
  assert.ok(validate.errors.length > 0);
  assert.strictEqual(assertValid("task", task), task);
  assert.throws(
    () => assertValid("task", { ...task, uid: 0 }),
    /contract mismatch/,
  );
  assert.throws(() => validate("nonexistent", {}), /Unknown Farhelm v1 schema/);
});

test("network probe rejection is an explicit bounded response", () => {
  const frame = {
    v: 1,
    type: "agent.network.probe.rejected",
    body: { revision: 2, code: "NETWORK_PROBE_CONFIG_REJECTED" },
  };
  assertValid("network-probe-envelope", frame);
  assertValid("network-probe-envelope", {
    ...frame,
    body: { ...frame.body, revision: null },
  });
  assert.equal(
    validate("network-probe-envelope", {
      ...frame,
      body: { ...frame.body, code: "untrusted error" },
    }),
    false,
  );
});

test("terminal reconnect protocol has bounded inventories and sequences, and closed message shapes", () => {
  const id = "64b17f72-3163-49d4-bf6d-88453dd8af29";
  const frames = [
    ["terminal.resume.list", { session_ids: [id] }],
    ["terminal.resume", { session_id: id, seq: 0 }],
    ["terminal.resumed", { session_id: id, input_seq: 0 }],
    ["terminal.resumed", {}],
    ["terminal.input_ack", { session_id: id, seq: 1 }],
    ["terminal.reconnecting", { retry_until: 1794800000000 }],
  ];
  for (const [type, body] of frames) {
    assertValid("terminal-envelope", { v: 1, type, body });
    assert.equal(
      validate("terminal-envelope", {
        v: 1,
        type,
        body: { ...body, unknown: true },
      }),
      false,
    );
  }
  assertValid("agent-terminal-envelope", {
    v: 1,
    type: "agent.terminal.resume.ready",
    body: {},
  });
  for (const session_ids of [[id, id], ["not-a-uuid"], Array(129).fill(id)])
    assert.equal(
      validate("terminal-envelope", {
        v: 1,
        type: "terminal.resume.list",
        body: { session_ids },
      }),
      false,
    );
  for (const seq of [-1, 0.1, 9007199254740992])
    assert.equal(
      validate("terminal-envelope", {
        v: 1,
        type: "terminal.resume",
        body: { session_id: id, seq },
      }),
      false,
    );
});

test("system roots are identified and certificate plans stay on the Agent channel", () => {
  const list = read("fixtures/valid/file-roots.json");
  const custom = list.roots[0];
  const system = {
    ...custom,
    builtin: true,
    path: "/",
    name: "服务器根目录",
    mount: "/",
  };
  assertValid("file-roots", {
    v: 1,
    roots: [system, { ...custom, builtin: false }],
  });
  for (const invalid of [
    { ...custom, builtin: true },
    { ...system, builtin: false },
    { ...system, builtin: 1 },
  ])
    assert.equal(validate("file-roots", { v: 1, roots: [invalid] }), false);
  const q = read("fixtures/valid/file-query.json");
  const { request_id, anchor } = q.body;
  q.body = { kind: "probe", root: "/", path: "", request_id };
  assertValid("file-query", q);
  const plan = {
    op: "replace",
    certificate: "key",
    path: "var/lib/farhelm-certs/privkey.pem",
    size: 128,
    stage: request_id,
    digest: "a".repeat(64),
  };
  q.body = {
    kind: "prepare",
    root: "/",
    root_id: request_id,
    request_id,
    anchor,
    plan,
  };
  assertValid("file-query", q);
  assert.equal(validate("file-plan", plan), false);
  for (const invalid of [
    { certificate: "other" },
    { size: 262145 },
    { path: "../key" },
    { op: "copy" },
    { content: "hidden" },
  ])
    assert.equal(
      validate("file-query", {
        ...q,
        body: { ...q.body, plan: { ...plan, ...invalid } },
      }),
      false,
    );
});

test("file stage discard is scoped and carries no content or plan", () => {
  const q = read("fixtures/valid/file-query.json");
  const { path, ...rest } = q.body;
  q.body = {
    ...rest,
    kind: "discard",
    stage: rest.request_id,
    root_id: rest.request_id,
  };
  assertValid("file-query", q);
  const valid = getValidator(base + "file-query.schema.json");
  for (const key of ["root_id", "anchor", "stage"]) {
    const copy = structuredClone(q);
    delete copy.body[key];
    assert.equal(valid(copy), false);
  }
  q.body.content = "forbidden";
  assert.equal(valid(q), false);
});

test("Docker environment supports old and new Agent stack paths on both transports", () => {
  const result = read("fixtures/valid/docker-result.json");
  const { v, device_id, ...data } = read("fixtures/valid/docker-response.json");
  data.status = "not_installed";
  data.socket_mode = data.engine_version = data.api_version = null;
  result.body.data = data;
  for (const [stacks_dir, valid] of [
    [undefined, true],
    [null, true],
    ["/srv/stacks", true],
    ["", false],
    [42, false],
    ["x".repeat(4097), false],
  ]) {
    if (stacks_dir === undefined) delete data.stacks_dir;
    else data.stacks_dir = stacks_dir;
    assert.equal(validate("docker-result", result), valid);
    assert.equal(validate("docker-response", { v, device_id, ...data }), valid);
  }
});

test("Docker controls bind force and the container to the immutable digest", () => {
  const task = read("fixtures/valid/docker-control.json");
  assertValid("task", task);
  assert.equal(taskHash(task), task.payload_hash);
  assert.notEqual(taskHash({ ...task, force: true }), task.payload_hash);
  assert.notEqual(
    taskHash({ ...task, container_id: "other" }),
    task.payload_hash,
  );
  assert.equal(validate("task", { ...task, operation: "stop" }), false);
  const payload = read("fixtures/valid/docker-outcome.json");
  assert.equal(
    validate("docker-outcome", { ...payload, status: "SUCCEEDED" }),
    false,
  );
  assert.equal(
    validate("docker-outcome", { ...payload, audit_complete: true }),
    false,
  );
  const logs = read("fixtures/valid/docker-query.json");
  for (const tail of [0, 2001, "100"]) {
    logs.body.query.tail = tail;
    assert.equal(validate("docker-query", logs), false);
  }
});

test("Compose binds only metadata and a one-time bundle digest to the task", () => {
  const t = read("fixtures/valid/docker-compose.json");
  const bundle = read("fixtures/valid/docker-bundle.json");
  assertValid("task", t);
  assertValid("envelope", { v: 1, type: "task.assign", body: t });
  assert.equal(taskHash(t), t.payload_hash);
  assert.equal(sha256(canonicalize(bundle)), t.bundle_sha256);
  assert.notEqual(
    taskHash({ ...t, bundle_sha256: "0".repeat(64) }),
    t.payload_hash,
  );
  const { bundle_sha256, ...plain } = t;
  for (const operation of ["deploy", "pull_up"]) {
    assertValid("task", { ...t, operation });
    assert.equal(validate("task", { ...plain, operation }), false);
  }
  for (const operation of ["restart", "stop", "down"]) {
    assertValid("task", { ...plain, operation });
    assert.equal(validate("task", { ...t, operation }), false);
  }
  for (const extra of [
    { remove_files: false },
    { remove_volumes: true },
    { env: [] },
    { registries: [] },
    { compose_yaml: "secret" },
    { stack_name: "Foo" },
    { stack_name: "a".repeat(64) },
    { timeout_ms: 0 },
    { max_output_bytes: 1048577 },
  ])
    assert.equal(validate("task", { ...t, ...extra }), false);
  assertValid("task", {
    ...plain,
    operation: "down",
    remove_volumes: true,
    remove_files: true,
  });
  assertValid("docker-stack-request", {
    v: 1,
    revision: 1,
    env: [{ key: "TOKEN", keep: true }],
  });
  assert.equal(
    validate("docker-stack-request", {
      v: 1,
      revision: 1,
      env: [{ key: "TOKEN", keep: true, value: "changed" }],
    }),
    false,
  );
  assert.equal(
    validate("docker-bundle", {
      ...bundle,
      env: [{ key: "A\nB", value: "x" }],
    }),
    false,
  );
});

test("templates keep generated secrets empty and bind provenance only at stack creation", () => {
  const request = read("fixtures/valid/docker-template-request.json");
  const param = {
    key: "PASSWORD",
    label: "Password",
    default_value: "",
    generate: true,
    secret: true,
  };
  assertValid("docker-template-request", {
    ...request,
    revision: 1,
    params: [param],
  });
  assertValid("docker-template-request", { v: 1, revision: 2 });
  for (const change of [
    { slug: "Bad slug" },
    { category: "unknown" },
    { compose_yaml: " " },
    { revision: 0 },
    { params: [{ ...param, secret: false }] },
    { params: [{ ...param, key: "1VAR" }] },
  ])
    assert.equal(
      validate("docker-template-request", { ...request, ...change }),
      false,
    );
  const { template } = read("fixtures/valid/docker-template-response.json");
  assert.equal(
    validate("docker-template-response", {
      v: 1,
      template: { ...template, source: "builtin" },
    }),
    false,
  );
  const stack = read("fixtures/valid/docker-stack-template.json");
  const { template_version, template_id, ...plain } = stack;
  assertValid("docker-stack-request", {
    ...stack,
    template_id: "builtin:nginx",
  });
  for (const body of [
    { ...plain, template_id },
    { ...plain, template_version },
    { v: 1, revision: 1, template_id, template_version },
  ])
    assert.equal(validate("docker-stack-request", body), false);
});

test("MFA challenges cannot grant sessions, and recovery codes only work for login or disable", () => {
  const challenge = read("fixtures/valid/login-mfa-required.json");
  const session = read("fixtures/valid/login-response.json");
  assertValid("login-response", session);
  assert.equal(validate("login-totp-response", challenge), false);
  assertValid("login-response", {
    ...session,
    user: { ...session.user, totp_enabled: true },
  });
  assert.equal(validate("login-response", { ...challenge, ...session }), false);
  assert.equal(
    validate("login-response", { ...challenge, mfa_required: false }),
    false,
  );
  assert.equal(
    validate("login-totp", {
      v: 1,
      challenge_token: challenge.challenge_token,
      code: "0000-OOOO",
    }),
    false,
  );
  const disable = read("fixtures/valid/totp-disable.json");
  assert.equal(validate("totp-recovery-codes", disable), false);
  assert.equal(validate("totp-enable", { v: 1, code: disable.code }), false);
  assert.equal(validate("totp-enable", { v: 1, code: 123456 }), false);
  assert.equal(validate("totp-reset", { v: 1 }), true);
  assert.equal(
    validate("totp-recovery-codes-response", {
      v: 1,
      recovery_codes: Array(8).fill(disable.code),
    }),
    false,
  );
});

test("API token operations share the permission catalog and enforce all read dependencies", () => {
  const catalog = read("api-token.schema.json").properties.permissions.items
    .enum;
  assert.deepEqual(
    read("api-tokens-response.schema.json").properties.permissions.items
      .properties.id.enum,
    catalog,
  );
  for (const schema of ["api-token-create", "api-token-update"]) {
    const input = read("fixtures/valid/" + schema + ".json");
    assert.deepEqual(
      read(schema + ".schema.json").properties.permissions.items.enum,
      catalog,
    );
    assertValid(schema, { ...input, permissions: catalog });
    for (const [base, children] of Object.entries({
      "devices.read": [
        "files.read",
        "services.read",
        "processes.read",
        "metrics.read",
        "alerts.read",
        "network.inspect",
        "docker.read",
      ],
      "files.read": [
        "files.preview",
        "files.download",
        "files.upload",
        "files.write",
        "files.delete",
        "files.permissions",
        "files.backup",
        "files.restore",
        "files.purge",
      ],
      "services.read": ["logs.read", "services.restart", "services.manage"],
      "processes.read": ["processes.terminate"],
      "processes.terminate": ["processes.force_terminate"],
      "alerts.read": ["alerts.handle", "alerts.manage"],
      "network.inspect": ["network.peers", "network.diagnose"],
      "docker.read": ["docker.manage"],
    })) {
      for (const child of children) {
        const permissions = [
          "devices.read",
          ...(child === "processes.force_terminate" ? ["processes.read"] : []),
          child,
        ].filter((p) => p !== base);
        assert.equal(validate(schema, { ...input, permissions }), false, child);
        assertValid(schema, { ...input, permissions: [...permissions, base] });
      }
    }
  }
  assertValid("file-preview-request", {
    ...read("fixtures/valid/file-preview-request.json"),
    mode: "image",
  });
});
