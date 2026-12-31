import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  registryAuth,
  registerDockerRegistries,
  visibleRegistryIds,
  type DockerAccess,
} from "./docker-registries.js";
import {
  analyzeComposeWarnings,
  isSensitiveEnv,
  maximumYaml,
} from "./compose-config.js";
import { templateOrigin } from "./app-templates.js";
import type { User } from "./types.js";
import {
  canonical,
  fail,
  hash,
  integer,
  keys,
  object,
  str,
  version,
} from "./util.js";

export { analyzeComposeWarnings } from "./compose-config.js";

type Options = DockerAccess & {
  access(
    req: FastifyRequest,
    permission: "docker.read" | "docker.manage",
  ): { id: string; user: User };
  deviceAuth(req: FastifyRequest): { id: string; token_hash: string };
  sessionHash(req: FastifyRequest): string;
  authorized(sessionHash: string, actor: string, device: string): boolean;
  session(id: string): { tokenHash: string };
  send(id: string, task: object): boolean;
  requireScope(user: User, id: string): void;
};
type Config = {
  compose_yaml: string;
  env_enc: string | null;
  registry_ids_json: string;
};
type Stack = Config & {
  id: string;
  device_id: string;
  name: string;
  description: string;
  revision: number;
  current_revision: number;
  last_status: string;
  last_task_id: string | null;
};
type Env = { key: string; value: string; secret: boolean };
const pendingStates = ["SENT", "ACCEPTED", "RUNNING"];
function parseEnv(raw: unknown, previous: Env[]): Env[] {
  if (!Array.isArray(raw) || raw.length > 256) fail(400, "INVALID_STACK_ENV");
  const seen = new Set<string>();
  const result = raw.map((item) => {
    const b = object(item);
    keys(b, ["key", "value", "secret", "keep"]);
    const key = str(b.key, 1, 128);
    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) ||
      seen.has(key) ||
      ("secret" in b && typeof b.secret !== "boolean") ||
      ("keep" in b && typeof b.keep !== "boolean")
    )
      fail(400, "INVALID_STACK_ENV");
    seen.add(key);
    if (b.keep) {
      const old = previous.find((e) => e.key === key);
      if (
        !old ||
        !(old.secret || isSensitiveEnv(old.key, old.value)) ||
        ("value" in b && b.value !== "")
      )
        fail(400, "INVALID_STACK_ENV_KEEP");
      return { ...old, secret: true };
    }
    const value = str(b.value, 0, 65536);
    return {
      key,
      value,
      secret: b.secret === true || isSensitiveEnv(key, value),
    };
  });
  if (Buffer.byteLength(JSON.stringify(result)) > 128 * 1024)
    fail(413, "STACK_ENV_TOO_LARGE");
  return result;
}
function registryIds(raw: unknown) {
  if (
    !Array.isArray(raw) ||
    raw.length > 16 ||
    new Set(raw).size !== raw.length
  )
    fail(400, "INVALID_REGISTRY_IDS");
  return raw.map((id) => str(id, 1, 128));
}
function summary(s: Stack) {
  const { env_enc, registry_ids_json, compose_yaml, ...fields } = s;
  return {
    ...fields,
    registry_ids: JSON.parse(registry_ids_json),
    warnings: analyzeComposeWarnings(compose_yaml),
  };
}
function operationOf(b: Record<string, any>) {
  if (!["deploy", "pull_up", "restart", "stop", "down"].includes(b.operation))
    fail(400, "INVALID_COMPOSE_OPERATION");
  for (const flag of ["remove_volumes", "delete_stack"])
    if (flag in b && (typeof b[flag] !== "boolean" || b.operation !== "down"))
      fail(400, "INVALID_COMPOSE_FLAG");

  return str(b.operation);
}

export function registerDockerStacks(app: FastifyInstance, d: Options) {
  const { store, rate, secrets } = d,
    { db } = store;
  const base = "/api/v1/devices/:id/docker/stacks",
    path = base + "/:stackId";
  const active = new Map<
    string,
    {
      connection: ReturnType<Options["session"]>;
      bundle?: string;
      expires: number;
      deadline: number;
      authorized: () => boolean;
      task: object;
    }
  >();
  function find(device: string, id: string) {
    return db
      .prepare(
        "SELECT s.*,d.name device_name FROM docker_stacks s JOIN devices d ON d.id=s.device_id WHERE s.device_id=? AND s.id=?",
      )
      .get(device, id) as Stack | undefined;
  }
  function history(id: string, revision: number) {
    const row = db
      .prepare(
        "SELECT stack_id,revision,compose_yaml,env_enc,registry_ids_json,note,task_id,created_by,created_at FROM docker_stack_revisions WHERE stack_id=? AND revision=?",
      )
      .get(id, revision) as Config | undefined;
    if (!row) fail(404, "STACK_REVISION_NOT_FOUND");
    return row;
  }
  function env(id: string, config: Config): Env[] {
    return config.env_enc
      ? JSON.parse(secrets.open("stack:" + id, config.env_enc).env!)
      : [];
  }
  function masked(id: string, config: Config) {
    return env(id, config).map((e) =>
      e.secret || isSensitiveEnv(e.key, e.value)
        ? { key: e.key, secret: true, value: "", has_value: e.value.length > 0 }
        : e,
    );
  }
  function response(taskId: string) {
    const row = store.task(taskId),
      task = JSON.parse(row.task_json);
    const current = find(row.device_id, task.stack_id);
    const stack = current ? summary(current) : null;
    return {
      v: 1,
      stack,
      task_id: taskId,
      status: row.status,
      warnings: stack?.warnings ?? [],
    };
  }

  function checkStack(id: string, name: string, current?: Stack) {
    if (current && pendingStates.includes(current.last_status))
      fail(409, "DOCKER_STACK_BUSY");
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name))
      fail(400, "INVALID_STACK_NAME");
    if (
      !current &&
      db
        .prepare("SELECT 1 FROM docker_stacks WHERE device_id=? AND name=?")
        .get(id, name)
    )
      fail(409, "DOCKER_STACK_EXISTS");
  }

  function submit(
    kind: "create" | "update" | "actions" | "rollback",
    id: string,
    user: User,
    b: Record<string, any>,
    key: string,
    stackId: string | null,
    authorized: () => boolean,
    persist?: (stackId: string, taskId: string) => void,
  ) {
    const create = kind === "create",
      action = kind === "actions",
      rollback = kind === "rollback";
    keys(b, [
      "v",
      "timeout_ms",
      ...(action
        ? ["operation", "remove_volumes", "delete_stack"]
        : rollback
          ? ["target_revision", "note"]
          : [
              ...(create
                ? ["name", "template_id", "template_version"]
                : ["revision"]),
              "description",
              "compose_yaml",
              "env",
              "registry_ids",
              "note",
            ]),
    ]);
    const operation = action ? operationOf(b) : "deploy";
    const digest = hash(
      canonical({ kind, device_id: id, stack_id: stackId, body: b }),
    );
    const prior = db
      .prepare(
        "SELECT request_hash,task_id FROM idempotency WHERE actor_id=? AND key=?",
      )
      .get(user.id, key);
    if (prior) {
      if (prior.request_hash !== digest) fail(409, "IDEMPOTENCY_CONFLICT");
      return { task_id: String(prior.task_id), sent: true };
    }
    const origin = create ? templateOrigin(store, b, user) : undefined;
    const stack_id = stackId ?? randomUUID();
    const current = find(id, stack_id);
    if (!create && !current) fail(404, "DOCKER_STACK_NOT_FOUND");
    if (
      kind === "update" &&
      integer(b.revision, 1, Number.MAX_SAFE_INTEGER) !== current?.revision
    )
      fail(409, "REVISION_CONFLICT");
    const stack_name = current?.name ?? str(b.name, 1, 63);
    checkStack(id, stack_name, current);
    const source = rollback
      ? history(
          stack_id,
          integer(b.target_revision, 1, Number.MAX_SAFE_INTEGER),
        )
      : current;
    const yaml = str(
      b.compose_yaml === undefined ? source?.compose_yaml : b.compose_yaml,
      1,
      maximumYaml,
    );
    if (!yaml.trim() || Buffer.byteLength(yaml) > maximumYaml)
      fail(400, "INVALID_COMPOSE_YAML");
    const note = str(b.note === undefined ? "" : b.note, 0, 1024);
    const description = str(
      b.description === undefined
        ? (current?.description ?? "")
        : b.description,
      0,
      2048,
    );
    const ids = registryIds(
      b.registry_ids === undefined
        ? JSON.parse(source?.registry_ids_json ?? "[]")
        : b.registry_ids,
    );
    const deploy = operation === "deploy" || operation === "pull_up";
    const previous = deploy && source ? env(stack_id, source) : [];
    const values = b.env === undefined ? previous : parseEnv(b.env, previous);
    const enc =
      b.env === undefined
        ? (source?.env_enc ?? null)
        : secrets.seal("stack:" + stack_id, {
            env: JSON.stringify(values),
          });
    const timeout_ms = integer(
      b.timeout_ms === undefined ? 300000 : b.timeout_ms,
      1000,
      3600000,
    );
    const connection = d.session(id);
    if (active.size >= 512) fail(429, "DOCKER_BUSY");
    d.availableStorage();
    const task_id = randomUUID(),
      created_at = Date.now();
    const allowedRegistries = visibleRegistryIds(store, user);
    const bundle = deploy
      ? canonical({
          compose_yaml: yaml,
          env: values.map(({ key, value }) => ({ key, value })),
          registries: registryAuth(d, ids, allowedRegistries),
          nonce: randomUUID(),
        })
      : undefined;
    if (bundle && Buffer.byteLength(bundle) > 2 * 1024 * 1024)
      fail(413, "COMPOSE_BUNDLE_TOO_LARGE");
    const immutable = {
      action: "docker.compose",
      device_id: id,
      actor_id: user.id,
      task_id,
      stack_id,
      stack_name,
      operation,
      created_at,
      expires_at: created_at + 30000,
      timeout_ms,
      max_output_bytes: 1048576,
      ...(bundle ? { bundle_sha256: hash(bundle) } : {}),
      ...(operation === "down"
        ? {
            remove_volumes: b.remove_volumes ?? false,
            remove_files: b.delete_stack ?? false,
          }
        : {}),
    };
    const task = {
      ...immutable,
      payload_hash: hash(canonical(immutable)),
    };
    const revision = (current?.current_revision ?? 0) + (action ? 0 : 1);
    store.transaction(() => {
      if (create)
        db.prepare(
          "INSERT INTO docker_stacks(id,device_id,name,description,template_id,template_version,compose_yaml,env_enc,registry_ids_json,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        ).run(
          stack_id,
          id,
          stack_name,
          description,
          origin?.template_id ?? null,
          origin?.template_version ?? null,
          yaml,
          enc,
          JSON.stringify(ids),
          user.id,
          created_at,
          created_at,
        );
      else if (!action)
        db.prepare(
          "UPDATE docker_stacks SET description=?,compose_yaml=?,env_enc=?,registry_ids_json=?,current_revision=?,revision=revision+1 WHERE id=?",
        ).run(description, yaml, enc, JSON.stringify(ids), revision, stack_id);
      db.prepare(
        "INSERT INTO tasks(id,device_id,actor_id,task_json,payload_hash,status,created_at,updated_at,dispatch_state) VALUES(?,?,?,?,?,'SENT',?,?,'attempted')",
      ).run(
        task_id,
        id,
        user.id,
        canonical(task),
        task.payload_hash,
        created_at,
        created_at,
      );
      db.prepare(
        "INSERT INTO idempotency(actor_id,key,request_hash,task_id) VALUES(?,?,?,?)",
      ).run(user.id, key, digest, task_id);
      db.prepare(
        "UPDATE docker_stacks SET last_task_id=?,last_operation=?,last_status='SENT',updated_at=? WHERE id=?",
      ).run(task_id, operation, created_at, stack_id);
      if (!action)
        db.prepare(
          "INSERT INTO docker_stack_revisions(id,stack_id,revision,compose_yaml,env_enc,registry_ids_json,note,task_id,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        ).run(
          randomUUID(),
          stack_id,
          revision,
          yaml,
          enc,
          JSON.stringify(ids),
          note,
          task_id,
          user.id,
          created_at,
        );
      store.audit("docker.stack.requested", user.id, id, task_id, {
        stack_id,
        stack_name,
        operation,
        kind,
        revision,
        payload_hash: task.payload_hash,
        ...origin,
        ...(rollback ? { target_revision: b.target_revision } : {}),
        ...(operation === "down"
          ? {
              remove_volumes: task.remove_volumes,
              remove_files: task.remove_files,
            }
          : {}),
      });
      // Managed callers commit their desired state alongside the stack,
      // revision, task and audit, before the Agent can see the assignment.
      persist?.(stack_id, task_id);
    });
    // Retain only the session digest for reauthorization. Never keep
    // the Fastify request (including its plaintext body) in the retry map.
    active.set(task_id, {
      connection,
      bundle,
      expires: task.expires_at,
      deadline: task.expires_at + timeout_ms + 30000,
      authorized,
      task,
    });
    const sent = d.send(id, task);
    if (!sent) active.delete(task_id);
    return { task_id, sent };
  }
  app.register(async (api) => {
    api.addHook("onRequest", async (_req, reply) => {
      reply.header("cache-control", "no-store");
    });
    registerDockerRegistries(api, d);
    for (const route of [base, "/api/v1/docker/stacks"]) {
      api.get(route, async (req) => {
        const q = object(req.query);
        keys(q, route === base ? ["q"] : ["q", "device_id"]);
        const user = d.account(req, "docker.read");
        rate.check("docker-read:" + user.id, 120);
        const device =
          route === base
            ? d.access(req, "docker.read").id
            : q.device_id
              ? str(q.device_id, 1, 128)
              : null;
        if (device) d.requireScope(user, device);
        const search = str(q.q ?? "", 0, 256)
          .trim()
          .toLowerCase();
        const rows = db
          .prepare(
            `SELECT s.*,d.name device_name FROM docker_stacks s JOIN devices d ON d.id=s.device_id
         WHERE (? IS NULL OR s.device_id=?) AND (? OR s.device_id IN (SELECT value FROM json_each(?)))
         ORDER BY s.updated_at DESC,s.id`,
          )
          .all(
            device,
            device,
            Number(user.role === "admin" || user.device_scope === "*"),
            JSON.stringify(user.device_scope),
          );
        store.audit("docker.read", user.id, device, null, { kind: "stacks" });
        return {
          v: 1,
          items: rows
            .filter((r) =>
              [r.name, r.description, r.device_name].some((v) =>
                String(v).toLowerCase().includes(search),
              ),
            )
            .map((r) => summary(r as Stack)),
        };
      });
    }
    for (const route of [path, path + "/revisions/:rev"]) {
      api.get(route, async (req) => {
        const { user, id } = d.access(req, "docker.read");
        rate.check("docker-read:" + user.id, 120);
        keys(object(req.query), []);
        const { stackId, rev } = req.params as any;
        const s = find(id, stackId);
        if (!s) fail(404, "DOCKER_STACK_NOT_FOUND");
        store.audit("docker.read", user.id, id, null, {
          kind: rev ? "stack_revision" : "stack",
          stack_id: s.id,
        });
        if (rev !== undefined) {
          if (!/^[1-9]\d*$/.test(rev)) fail(400, "INVALID_REVISION");
          const r = history(
            s.id,
            integer(Number(rev), 1, Number.MAX_SAFE_INTEGER),
          );
          const { env_enc, registry_ids_json, ...fields } = r;
          return {
            v: 1,
            revision: {
              ...fields,
              registry_ids: JSON.parse(registry_ids_json),
              env: masked(s.id, r),
            },
          };
        }
        const revisions = db
          .prepare(
            "SELECT revision,note,task_id,created_by,created_at FROM docker_stack_revisions WHERE stack_id=? ORDER BY revision DESC",
          )
          .all(s.id);
        return {
          v: 1,
          stack: {
            ...summary(s),
            compose_yaml: s.compose_yaml,
            env: masked(s.id, s),
            revisions,
          },
        };
      });
    }

    for (const [kind, url] of [
      ["create", base],
      ["update", path],
      ["actions", path + "/actions"],
      ["rollback", path + "/rollback"],
    ] as const) {
      api.route({
        method: kind === "update" ? "PUT" : "POST",
        url,
        bodyLimit: 2 * 1024 * 1024,
        handler: async (req) => {
          const { user, id } = d.access(req, "docker.manage");
          rate.check("docker-manage:" + user.id, 30);
          keys(object(req.query), []);
          const key = str(req.headers["idempotency-key"], 1, 128);
          const b = object(req.body);
          version(b);
          const stackId =
            kind === "create" ? null : str((req.params as any).stackId, 1, 128);
          const sessionHash = d.sessionHash(req);
          const { task_id } = submit(kind, id, user, b, key, stackId, () =>
            d.authorized(sessionHash, user.id, id),
          );
          return response(task_id);
        },
      });
    }
    api.get(
      "/api/agent/tasks/:task_id/docker-bundle",
      { exposeHeadRoute: false },
      async (req, reply) => {
        const device = d.deviceAuth(req);
        rate.check("docker-bundle:" + device.id, 120);
        keys(object(req.query), []);
        const taskId = str((req.params as any).task_id, 1, 128),
          row = store.task(taskId);
        if (row.device_id !== device.id) fail(403, "TASK_DEVICE_MISMATCH");
        const entry = active.get(taskId);
        if (
          !entry?.bundle ||
          Date.now() >= entry.expires ||
          !pendingStates.includes(row.status) ||
          entry.connection !== d.session(device.id) ||
          device.token_hash !== entry.connection.tokenHash ||
          !entry.authorized()
        )
          fail(410, "DOCKER_BUNDLE_UNAVAILABLE");
        const payload = entry.bundle;
        entry.bundle = undefined;
        return reply.type("application/json").send(payload);
      },
    );
  });

  function project(taskId: string, status: string) {
    const task = JSON.parse(store.task(taskId).task_json);
    if (
      status === "SUCCEEDED" &&
      task.operation === "down" &&
      task.remove_files
    ) {
      db.prepare("DELETE FROM docker_stacks WHERE id=? AND last_task_id=?").run(
        task.stack_id,
        taskId,
      );
    } else {
      db.prepare(
        "UPDATE docker_stacks SET last_status=?,updated_at=? WHERE id=? AND last_task_id=?",
      ).run(status, Date.now(), task.stack_id, taskId);
    }
  }
  const pending = db.prepare(
    "SELECT id,actor_id,device_id,status FROM tasks WHERE status IN ('SENT','ACCEPTED','RUNNING') AND json_extract(task_json,'$.action')='docker.compose'",
  );
  function tick(now: number) {
    const remaining = new Set<string>();
    for (const row of pending.all()) {
      const id = String(row.id),
        entry = active.get(id);
      try {
        if (
          entry &&
          entry.connection === d.session(String(row.device_id)) &&
          now < entry.deadline &&
          (row.status !== "SENT" ||
            (now < entry.expires &&
              entry.authorized() &&
              d.send(String(row.device_id), entry.task)))
        ) {
          if (now >= entry.expires) entry.bundle = undefined;
          remaining.add(id);
          continue;
        }
      } catch {
        /* Original connection or authorization is gone. */
      }
      store.transaction(() => {
        const result = {
          status: "UNKNOWN",
          audit_complete: false,
          started_at: null,
          finished_at: now,
          reason: "COMPOSE_UNCONFIRMED",
          cleanup: "unconfirmed",
          exit_code: null,
          stdout: null,
          stderr: null,
        };
        db.prepare(
          "UPDATE tasks SET status='UNKNOWN',result_json=?,updated_at=?,dispatch_state='expired_unconfirmed' WHERE id=?",
        ).run(canonical(result), now, id);
        project(id, "UNKNOWN");
        store.audit(
          "docker.stack.unconfirmed",
          String(row.actor_id),
          String(row.device_id),
          id,
        );
      });
    }
    for (const id of active.keys()) if (!remaining.has(id)) active.delete(id);
  }
  tick(Date.now());
  return {
    tick,
    project,
    prepareManaged(
      req: FastifyRequest,
      id: string,
      name: string,
      stackId: string | null,
      check: () => void,
    ) {
      const user = d.account(req, "docker.manage");
      d.requireScope(user, id);
      const connection = d.session(id),
        sessionHash = d.sessionHash(req),
        authorized = () => {
          if (!d.authorized(sessionHash, user.id, id)) return false;
          try {
            check();
            return true;
          } catch {
            return false;
          }
        };
      const current = stackId ? find(id, stackId) : undefined;
      // Never adopt an unrelated stack just because its name matches.
      if (stackId && current?.name !== name) fail(409, "REVISION_CONFLICT");
      checkStack(id, name, current);
      rate.check("docker-manage:" + user.id, 30);
      return (
        compose_yaml: string,
        persist: (stackId: string, taskId: string) => void,
      ) => {
        check();
        if (!d.authorized(sessionHash, user.id, id))
          fail(403, "PERMISSION_DENIED");
        if (connection !== d.session(id)) fail(409, "AGENT_OFFLINE");
        return submit(
          current ? "update" : "create",
          id,
          user,
          {
            v: 1,
            compose_yaml,
            ...(current ? { revision: current.revision } : { name }),
          },
          randomUUID(),
          stackId,
          authorized,
          persist,
        );
      };
    },
    restart(id: string, stackId: string, actor: () => User) {
      const user = actor();
      rate.check("docker-manage:" + user.id, 30);
      return submit(
        "actions",
        id,
        user,
        { v: 1, operation: "restart" },
        randomUUID(),
        stackId,
        () => actor().id === user.id,
      );
    },
  };
}
