import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Store } from "./store.js";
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
  type RateLimiter,
} from "./util.js";
import {
  containerId,
  type DockerSession,
  type Kind,
} from "./docker-session.js";

export type DockerAuthorization = {
  sessionHash(req: FastifyRequest): string;
  authorized(sessionHash: string, actor: string, device: string): boolean;
};

type Options = DockerAuthorization & {
  store: Store;
  rate: RateLimiter;
  availableStorage(): void;
  access(
    req: FastifyRequest,
    permission: "docker.read" | "docker.manage",
  ): { id: string; user: User };
  session(id: string, manage: boolean, kind?: Kind): DockerSession;
};

export function validateDockerOutcome(p: Record<string, any>) {
  keys(p, [
    "status",
    "docker_result",
    "audit_complete",
    "started_at",
    "finished_at",
  ]);
  const code = p.docker_result;
  if (
    !["done", "failed", "unknown", "not_sent"].includes(code) ||
    p.status !==
      (code === "done"
        ? "SUCCEEDED"
        : code === "unknown"
          ? "UNKNOWN"
          : "FAILED") ||
    p.audit_complete !== (code !== "unknown")
  )
    fail(400, "INVALID_DOCKER_RESULT");
  integer(
    p.finished_at,
    integer(p.started_at, 0, Number.MAX_SAFE_INTEGER),
    Number.MAX_SAFE_INTEGER,
  );
}

function decimal(raw: unknown, min: number, max: number) {
  if (!/^\d+$/.test(str(raw, 1, 16))) fail(400, "INVALID_INTEGER");
  return integer(Number(raw), min, max);
}
const paths = {
  environment: "environment",
  daemon_config: "daemon-config",
  containers: "containers",
  detail: "containers/:containerId",
  logs: "containers/:containerId/logs",
  images: "images",
  networks: "networks",
  volumes: "volumes",
};
export function registerDocker(app: FastifyInstance, d: Options) {
  const base = "/api/v1/devices/:id/docker/",
    { store, rate } = d,
    { db } = store;
  for (const kind of Object.keys(paths) as Kind[]) {
    app.get(base + paths[kind], async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { id, user } = d.access(req, "docker.read");
      rate.check("docker-read:" + user.id, 120);
      const q = object(req.query);
      keys(
        q,
        kind === "containers"
          ? ["q", "state", "project"]
          : kind === "logs"
            ? ["tail", "since", "timestamps"]
            : [],
      );
      const target =
        kind === "detail" || kind === "logs"
          ? containerId((req.params as any).containerId)
          : undefined;
      const query: {
        kind: Kind;
        container_id?: string;
        [key: string]: unknown;
      } = { kind };
      if (target) query.container_id = target;
      if (kind === "logs") {
        query.tail = q.tail === undefined ? 200 : decimal(q.tail, 1, 2000);
        if (q.since !== undefined)
          query.since = decimal(q.since, 0, Number.MAX_SAFE_INTEGER);
        if (
          q.timestamps !== undefined &&
          !["true", "false"].includes(q.timestamps)
        )
          fail(400, "INVALID_TIMESTAMPS");
        query.timestamps = q.timestamps === "true";
      }
      const search = str(q.q ?? "", 0, 256).toLowerCase(),
        state = str(q.state ?? "", 0, 48),
        project = str(q.project ?? "", 0, 256);
      store.audit("docker.read", user.id, id, null, {
        kind,
        ...(target ? { container_id: target } : {}),
      });
      const session = d.session(id, false, kind);
      const data = await session.request(query);
      if (
        d.access(req, "docker.read").user.id !== user.id ||
        d.session(id, false, kind) !== session
      )
        fail(409, "AGENT_OFFLINE");
      if (kind === "containers")
        data.items = data.items.filter(
          (r: any) =>
            (!search ||
              [
                r.id,
                r.name,
                r.image,
                r.compose_project,
                r.compose_service,
              ].some((x) => x?.toLowerCase().includes(search))) &&
            (!state || r.state === state) &&
            (!project || r.compose_project === project),
        );
      return { v: 1, device_id: id, ...data };
    });
  }
  // A lost connection invalidates delivery. Only the original Agent's ordered
  // outbox can settle an ambiguous attempt, including after a server restart.
  const active = new Map<
    string,
    { session: DockerSession; retry: () => boolean }
  >();
  app.post(base + "containers/:containerId/actions", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const { id, user } = d.access(req, "docker.manage");
    rate.check("docker-manage:" + user.id, 30);
    keys(object(req.query), []);
    const container_id = containerId((req.params as any).containerId);
    const key = str(req.headers["idempotency-key"], 1, 128);
    const b = object(req.body);
    version(b);
    keys(b, ["v", "operation", "force"]);
    const operation = b.operation;
    if (
      !["start", "stop", "restart", "remove"].includes(operation) ||
      ("force" in b && (typeof b.force !== "boolean" || operation !== "remove"))
    )
      fail(400, "INVALID_DOCKER_ACTION");
    const { digest } = payload(id, container_id, b);
    const old = db
      .prepare(
        "SELECT request_hash,task_id FROM idempotency WHERE actor_id=? AND key=?",
      )
      .get(user.id, key);
    if (old) {
      if (old.request_hash !== digest) fail(409, "IDEMPOTENCY_CONFLICT");
      return {
        v: 1,
        task_id: old.task_id,
        status: store.task(String(old.task_id)).status,
      };
    }
    const sessionHash = d.sessionHash(req);
    const { task_id } = dispatch(id, user, container_id, b, key, () =>
      d.authorized(sessionHash, user.id, id),
    );
    return { v: 1, task_id, status: "SENT" };
  });

  function payload(id: string, container_id: string, b: Record<string, any>) {
    const { operation } = b;
    const input = {
      device_id: id,
      action: "docker.container",
      container_id,
      operation,
      ...(operation === "remove" ? { force: b.force ?? false } : {}),
    };
    const digest = hash(canonical(input));

    return { input, digest };
  }
  function dispatch(
    id: string,
    user: User,
    container_id: string,
    b: Record<string, any>,
    key: string,
    authorized: () => boolean,
  ) {
    const { input, digest } = payload(id, container_id, b);
    const { operation } = b;
    const session = d.session(id, true);
    if (active.size >= 512) fail(429, "DOCKER_BUSY");
    d.availableStorage();
    const created_at = Date.now(),
      task_id = randomUUID(),
      immutable = {
        ...input,
        created_at,
        expires_at: created_at + 30000,
        task_id,
        actor_id: user.id,
      };
    const task = { ...immutable, payload_hash: hash(canonical(immutable)) };
    store.transaction(() => {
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
      store.audit("docker.requested", user.id, id, task_id, {
        container_id,
        operation,
        force: b.force ?? false,
        payload_hash: task.payload_hash,
      });
    });
    const retry = () => {
      try {
        return (
          Date.now() < task.expires_at &&
          authorized() &&
          d.session(id, true) === session &&
          session.send("task.assign", task)
        );
      } catch {
        return false;
      }
    };
    const sent = retry();
    if (sent) active.set(task_id, { session, retry });
    return { task_id, sent };
  }
  const pending = db.prepare(
    "SELECT id,actor_id,device_id,status,created_at FROM tasks WHERE status IN ('SENT','ACCEPTED','RUNNING') AND json_extract(task_json,'$.action')='docker.container'",
  );
  function tick(now: number) {
    const remaining = new Set<string>();
    for (const row of pending.all()) {
      const task = String(row.id),
        entry = active.get(task);
      if (
        entry &&
        now - Number(row.created_at) < 70000 &&
        (row.status !== "SENT" || entry.retry())
      ) {
        remaining.add(task);
        continue;
      }
      store.transaction(() => {
        const result = {
          status: "UNKNOWN",
          docker_result: "unknown",
          audit_complete: false,
          started_at: null,
          finished_at: now,
        };
        db.prepare(
          "UPDATE tasks SET status='UNKNOWN',result_json=?,updated_at=?,dispatch_state='expired_unconfirmed' WHERE id=?",
        ).run(canonical(result), now, task);
        store.audit(
          "docker.unconfirmed",
          String(row.actor_id),
          String(row.device_id),
          task,
        );
      });
    }
    for (const task of active.keys())
      if (!remaining.has(task)) active.delete(task);
  }
  tick(Date.now());
  return {
    tick,
    async restart(id: string, target: string, actor: () => User) {
      const user = actor(),
        container_id = containerId(target);
      rate.check("docker-manage:" + user.id, 30);
      const session = d.session(id, true);
      const detail = await session.request({ kind: "detail", container_id });
      if (d.session(id, true) !== session || actor().id !== user.id)
        fail(409, "AGENT_OFFLINE");
      return dispatch(
        id,
        user,
        detail.id,
        { operation: "restart" },
        randomUUID(),
        () => actor().id === user.id,
      );
    },
    close(session: DockerSession) {
      session.close();
      for (const [task, entry] of active)
        if (entry.session === session) active.delete(task);
    },
  };
}
