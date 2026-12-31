import "reflect-metadata";
import { after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { WebSocket } from "ws";
import { day, type AcmeIssuer } from "../src/cert-center-acme.js";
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
export const password = "cert-center-test1",
  base = "/api/v1/cert-center";
export const domains = ["example.com", "*.example.com"];
const alg = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
export const keyPair = () =>
  crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
export function params(days: number, names: string[]) {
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
export async function pem(days = 90, names = domains, cn = "example.com") {
  const keys = await keyPair();
  const cert = await X509CertificateGenerator.createSelfSigned({
    name: "CN=" + cn,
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
export async function fixture(t: TestContext, issuer?: AcmeIssuer) {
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
  const connect = async ({
    compose = true,
    changes = true,
    systemRoot = false,
  } = {}) => {
    if (!app.server.listening) await app.listen({ host: "127.0.0.1", port: 0 });
    const agent = new WebSocket(
      "wss://localhost:" + (app.server.address() as any).port + "/agent/ws",
      {
        ca: readFileSync(join(root, "tls/ca.crt")),
        headers: {
          authorization: "Bearer " + deviceToken,
          "x-farhelm-files": "v1",
          ...(systemRoot ? { "x-farhelm-file-root": "v1" } : {}),
          ...(changes ? { "x-farhelm-file-changes": "v1" } : {}),
          "x-farhelm-docker-read": "v1",
          "x-farhelm-docker-manage": "v1",
          "x-farhelm-services": "v1",
          "x-farhelm-service-control": "v1",
        },
      },
    );
    socket = agent;
    await once(agent, "open");
    const mock = mockAgent(s, agent, deviceToken, admin);
    agent.send(
      JSON.stringify({
        v: 1,
        type: "agent.hello",
        body: {
          agent_version: "cert-test",
          capabilities: compose ? ["docker_compose"] : [],
        },
      }),
    );
    for (let i = 0; i < 200; i++) {
      const r = await app.inject({
        url: "/api/v1/devices/device/files/favorites",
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

function mockAgent(
  s: Awaited<ReturnType<typeof buildServer>>,
  socket: WebSocket,
  access: string,
  admin: string,
) {
  const { db } = s.store;
  const files = new Map<
    string,
    { kind: string; mode: number; version: string; bytes: Buffer }
  >();
  const stages = new Map<string, Buffer>(),
    tasks = new Map<string, any>();
  const flags = { corrupt: false, revoke: false, deny: false, skipped: false };
  const probes: string[] = [];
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
    if (kind === "probe") {
      probes.push(b.root);
      return {
        anchor: b.root === "/" ? "1:1" : "2:" + b.root,
        mount: "/",
        free: 1048576,
        writable: b.root !== "/" && b.root !== "/readonly",
      };
    }
    assert.ok(b.root === "/srv/certs" || b.root === "/");
    const item = files.get(path);
    if (kind === "stat" && b.root === "/") {
      assert.doesNotMatch(path, /\.pem$/);
      if (["var", "var/lib", "var/lib/farhelm-certs"].includes(path))
        return {
          kind: "dir",
          mode: 0o700,
          version: hash(path),
          uid: 1,
          gid: 1,
          modified: 1,
          mount: "/",
          size: 0,
          name: path.split("/").at(-1),
        };
    }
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
        db.exec(`UPDATE file_roots SET actions='["read"]'`);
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
      if (plan.certificate) assert.equal(plan.op, "replace");
      else if (plan.version) assert.equal(item!.version, plan.version);
      else assert.equal(item, undefined);
      return {
        stamp: hash(canonical(plan)),
        before: item ? hash(item.bytes) : null,
        mode: item?.mode ?? null,
        gid: item ? 1 : null,
        count: 1,
        size: item?.bytes.length ?? 0,
        backup: plan.op === "replace" && !plan.certificate,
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
      if (plan.certificate) {
        const key = bytes.toString().includes("PRIVATE KEY");
        assert.equal(plan.certificate, key ? "key" : "chain");
        files.set(path, {
          kind: "file",
          mode: key ? 0o600 : 0o644,
          version,
          bytes,
        });
      } else {
        if (bytes.toString().includes("PRIVATE KEY"))
          assert.equal(item!.mode, 0o600);
        Object.assign(item!, { bytes, version });
      }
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
    probes,
    files,
    stages,
    tasks,
    flags,
    plans,
    acks,
    check() {
      if (failure) throw failure;
    },
    async disconnect() {
      const closed = once(socket, "close");
      socket.close();
      await closed;
      for (let i = 0; i < 100; i++) {
        const result = await s.app.inject({
          url: "/api/v1/devices/device/files/roots",
          headers: { authorization: "Bearer " + admin },
        });
        if (result.json().error === "AGENT_OFFLINE") return;
        await delay(10);
      }
      assert.fail("Agent did not disconnect");
    },
    async bundle(id: string, expected = 200) {
      const response = await s.app.inject({
        url: "/api/agent/tasks/" + id + "/docker-bundle",
        headers: { authorization: "Bearer " + access },
      });
      assert.equal(response.statusCode, expected);
      if (expected === 200)
        assert.equal(hash(response.rawPayload), tasks.get(id).bundle_sha256);
      return response.json();
    },
    async succeedCompose(id: string) {
      const bytes = Buffer.from("done"),
        ref = { sha256: hash(bytes), size: bytes.length };
      const res = await s.app.inject({
        method: "PUT",
        url: "/api/agent/tasks/" + id + "/artifacts/" + ref.sha256,
        headers: {
          authorization: "Bearer " + access,
          "content-type": "application/octet-stream",
        },
        payload: bytes,
      });
      assert.equal(res.statusCode, 200, res.body);
      finish(id, {
        exit_code: 0,
        reason: null,
        cleanup: "process_group",
        stdout: ref,
        stderr: ref,
      });
      for (
        let i = 0;
        i < 200 && s.store.task(id).status !== "SUCCEEDED" && !failure;
        i++
      )
        await delay(10);
      if (failure) throw failure;
      assert.equal(s.store.task(id).status, "SUCCEEDED");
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
