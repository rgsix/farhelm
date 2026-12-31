import { randomUUID } from "node:crypto";
import { isSensitiveEnv } from "./compose-config.js";
import { ApiError, fail, integer, keys, object, str } from "./util.js";

export function containerId(raw: unknown) {
  const id = str(raw, 1, 255);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id))
    fail(400, "INVALID_CONTAINER_ID");
  return id;
}

const count = (v: unknown) => integer(v, 0, Number.MAX_SAFE_INTEGER);
const text = (v: unknown) => str(v, 0, 4096);
const optional = (v: unknown) => (v === null ? null : text(v));
function flag(v: unknown) {
  if (typeof v !== "boolean") fail(502, "INVALID_DOCKER_DATA");
  return v;
}
function list<T>(v: unknown, parse: (item: any) => T) {
  if (!Array.isArray(v) || v.length > 4096) fail(502, "INVALID_DOCKER_DATA");
  return v.map(parse);
}
function timestamp(v: unknown) {
  return typeof v === "string" ? count(Date.parse(v)) : count(v);
}
function closed<T extends object>(raw: unknown, fields: T) {
  keys(object(raw), Object.keys(fields));
  return fields;
}

function container(r: Record<string, unknown>) {
  return {
    id: containerId(r.id),
    name: containerId(r.name),
    image: text(r.image),
    state: text(r.state),
    status: text(r.status),
    created_at: timestamp(r.created_at),
    ports: list(r.ports, text),
    compose_project: optional(r.compose_project),
    compose_service: optional(r.compose_service),
    managed: flag(r.managed),
    health: optional(r.health),
  };
}
function mask(entry: unknown) {
  const s = str(entry, 1, 65536),
    i = s.indexOf("=");
  if (i < 1) fail(502, "INVALID_DOCKER_DATA");
  const name = s.slice(0, i),
    value = s.slice(i + 1);
  return isSensitiveEnv(name, value) ? name + "=******" : s;
}

export type Kind =
  | "environment"
  | "containers"
  | "detail"
  | "logs"
  | "images"
  | "networks"
  | "volumes";
export function projectDocker(
  kind: Kind,
  r: Record<string, any>,
  target?: string,
) {
  switch (kind) {
    case "environment": {
      keys(r, [
        "status",
        "socket_mode",
        "engine_version",
        "api_version",
        "compose_version",
        "stacks_dir",
        "container_count",
        "running_count",
        "image_count",
        "message",
      ]);
      if (
        ![
          "available",
          "not_installed",
          "permission_denied",
          "unreachable",
        ].includes(r.status) ||
        !["rootful", "rootless", null].includes(r.socket_mode)
      )
        fail(502, "INVALID_DOCKER_DATA");
      for (const k of ["engine_version", "api_version", "compose_version"])
        optional(r[k]);
      for (const k of ["container_count", "running_count", "image_count"])
        if (k in r) count(r[k]);
      if ("stacks_dir" in r && r.stacks_dir !== null)
        str(r.stacks_dir, 1, 4096);
      if ("message" in r) text(r.message);
      return r;
    }
    case "detail": {
      const row = container(r);
      if (!target || (row.name !== target && !row.id.startsWith(target)))
        fail(502, "INVALID_DOCKER_DATA");
      return closed(r, {
        ...row,
        mounts: list(r.mounts, (m) =>
          closed(m, {
            type: text(m.type),
            source: text(m.source),
            destination: text(m.destination),
            rw: flag(m.rw),
          }),
        ),
        networks: list(r.networks, text),
        restart_policy: text(r.restart_policy),
        started_at: r.started_at === null ? null : timestamp(r.started_at),
        env: list(r.env, mask),
      });
    }
    case "logs": {
      if (typeof r.text !== "string" || Buffer.byteLength(r.text) > 49152)
        fail(502, "INVALID_DOCKER_DATA");
      return closed(r, { text: r.text, truncated: flag(r.truncated) });
    }
    case "containers":
      return closed(r, {
        items: list(r.items, (i) => closed(i, container(object(i)))),
      });
    case "images":
      return closed(r, {
        items: list(r.items, (i) =>
          closed(i, {
            id: text(i.id),
            repo_tags: list(i.repo_tags, text),
            size: count(i.size),
            created_at: timestamp(i.created_at),
            containers: integer(i.containers, -1, Number.MAX_SAFE_INTEGER),
          }),
        ),
      });
    case "networks":
      return closed(r, {
        items: list(r.items, (i) =>
          closed(i, {
            id: text(i.id),
            name: text(i.name),
            driver: text(i.driver),
            scope: text(i.scope),
            internal: flag(i.internal),
            subnets: list(i.subnets, text),
            container_count: count(i.container_count),
          }),
        ),
      });
    case "volumes":
      return closed(r, {
        items: list(r.items, (i) =>
          closed(i, {
            name: text(i.name),
            driver: text(i.driver),
            mountpoint: text(i.mountpoint),
            created_at: i.created_at === null ? null : timestamp(i.created_at),
            scope: text(i.scope),
          }),
        ),
      });
  }
}

export class DockerSession {
  private pending = new Map<
    string,
    (data?: unknown, error?: ApiError) => void
  >();
  private closed = false;
  constructor(
    readonly send: (type: string, body: unknown) => boolean,
    readonly read: boolean,
    readonly manage: boolean,
  ) {}
  request(query: {
    kind: Kind;
    container_id?: string;
    [key: string]: unknown;
  }) {
    if (this.closed) fail(409, "AGENT_OFFLINE");
    if (!this.read) fail(409, "DOCKER_AGENT_UPDATE_REQUIRED");
    if (this.pending.size >= 4) fail(429, "DOCKER_BUSY");
    const request_id = randomUUID();
    return new Promise<Record<string, any>>((resolve, reject) => {
      const timer = setTimeout(
        () => finish(undefined, new ApiError(504, "DOCKER_TIMEOUT")),
        10000,
      );
      const finish = (data?: unknown, error?: ApiError) => {
        clearTimeout(timer);
        this.pending.delete(request_id);
        if (error) return reject(error);
        try {
          const r = object(data);
          if ("error" in r) {
            keys(r, ["error"]);
            const code = [
              "DOCKER_PERMISSION_DENIED",
              "DOCKER_NOT_INSTALLED",
              "DOCKER_UNREACHABLE",
              "DOCKER_NOT_FOUND",
              "DOCKER_OUTPUT_LIMIT",
              "DOCKER_TIMEOUT",
              "DOCKER_BUSY",
            ].includes(r.error)
              ? r.error
              : "DOCKER_READ_FAILED";
            return reject(
              new ApiError(
                code === "DOCKER_TIMEOUT"
                  ? 504
                  : code === "DOCKER_BUSY"
                    ? 429
                    : code === "DOCKER_NOT_FOUND"
                      ? 404
                      : 409,
                code,
              ),
            );
          }
          resolve(projectDocker(query.kind, r, query.container_id));
        } catch {
          reject(new ApiError(502, "INVALID_DOCKER_DATA"));
        }
      };
      this.pending.set(request_id, finish);
      if (!this.send("agent.docker.query", { request_id, query }))
        finish(undefined, new ApiError(409, "AGENT_OFFLINE"));
    });
  }
  receive(body: Record<string, unknown>) {
    keys(body, ["request_id", "data"]);
    this.pending.get(str(body.request_id, 36, 36))?.(body.data);
  }
  close() {
    this.closed = true;
    for (const finish of this.pending.values())
      finish(undefined, new ApiError(409, "AGENT_OFFLINE"));
  }
}
