import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Credentials } from "./credentials.js";
import type { Store } from "./store.js";
import type { User } from "./types.js";
import {
  fail,
  integer,
  keys,
  object,
  str,
  version,
  type RateLimiter,
} from "./util.js";

export type DockerAccess = {
  store: Store;
  secrets: Credentials;
  rate: RateLimiter;
  availableStorage(): void;
  account(
    req: FastifyRequest,
    permission: "docker.read" | "docker.manage",
  ): User;
};

const columns =
  "id,name,server_address,username,created_at,updated_at,revision";
type Registry = {
  id: string;
  name: string;
  server_address: string;
  username: string;
  secret_enc: string;
  revision: number;
};

function registry(d: DockerAccess, id: string) {
  const row = d.store.db
    .prepare("SELECT * FROM docker_registries WHERE id=?")
    .get(id) as Registry | undefined;
  if (!row) fail(404, "DOCKER_REGISTRY_NOT_FOUND");
  return row;
}

export function hasGlobalDockerScope(user: User) {
  return user.role === "admin" || user.device_scope === "*";
}

export function visibleRegistryIds(
  store: Store,
  user: User,
): Set<string> | null {
  if (hasGlobalDockerScope(user)) return null;
  if (!Array.isArray(user.device_scope) || !user.device_scope.length)
    return new Set();
  const placeholders = user.device_scope.map(() => "?").join(",");
  const rows = [
    ...store.db
      .prepare(
        `SELECT DISTINCT r.value AS id
         FROM docker_stacks s, json_each(s.registry_ids_json) r
         WHERE s.device_id IN (${placeholders})`,
      )
      .all(...user.device_scope),
    ...store.db
      .prepare(
        `SELECT DISTINCT r.value AS id
         FROM docker_stack_revisions rev
         JOIN docker_stacks s ON s.id = rev.stack_id,
              json_each(rev.registry_ids_json) r
         WHERE s.device_id IN (${placeholders})`,
      )
      .all(...user.device_scope),
  ] as { id: string }[];
  return new Set(rows.map((r) => String(r.id)));
}

export function registryAuth(
  d: DockerAccess,
  ids: string[],
  allowed?: Set<string> | null,
) {
  const seen = new Set<string>();
  return ids.map((id) => {
    if (allowed && !allowed.has(id)) fail(403, "GLOBAL_SCOPE_REQUIRED");
    const { server_address, username, secret_enc } = registry(d, id);
    if (seen.has(server_address)) fail(400, "DUPLICATE_REGISTRY_ADDRESS");
    seen.add(server_address);
    return {
      server_address,
      username,
      secret: d.secrets.open("registry:" + id, secret_enc).secret,
    };
  });
}

export function registerDockerRegistries(
  app: FastifyInstance,
  d: DockerAccess,
) {
  const base = "/api/v1/docker/registries",
    { store, rate, secrets } = d,
    { db } = store;
  const view = (row: object) => ({ ...row, has_secret: true });
  app.get(base, async (req) => {
    const user = d.account(req, "docker.read");
    rate.check("docker-read:" + user.id, 120);
    keys(object(req.query), []);
    store.audit("docker.read", user.id, null, null, { kind: "registries" });
    const allowed = visibleRegistryIds(store, user);
    if (allowed && allowed.size === 0) return { v: 1, items: [] };
    const items = allowed
      ? db
          .prepare(
            `SELECT ${columns} FROM docker_registries WHERE id IN (${[...allowed].map(() => "?").join(",")}) ORDER BY name`,
          )
          .all(...allowed)
      : db
          .prepare(
            "SELECT " + columns + " FROM docker_registries ORDER BY name",
          )
          .all();
    return {
      v: 1,
      items: items.map(view),
    };
  });
  for (const method of ["POST", "PUT", "DELETE"] as const) {
    const create = method === "POST";
    app.route({
      method,
      url: base + (create ? "" : "/:id"),
      handler: async (req) => {
        const user = d.account(req, "docker.manage");
        if (user.role !== "admin" && user.device_scope !== "*")
          fail(403, "GLOBAL_SCOPE_REQUIRED");
        rate.check("docker-manage:" + user.id, 30);
        keys(object(req.query), []);
        d.availableStorage();
        const id = create ? randomUUID() : str((req.params as any).id, 1, 128);
        const b =
          method === "DELETE" && req.body === undefined
            ? { v: 1 }
            : object(req.body);
        version(b);
        return store.transaction(() => {
          const old = create ? undefined : registry(d, id);
          if (method === "DELETE") {
            keys(b, ["v", "revision"]);
            if (
              "revision" in b &&
              integer(b.revision, 1, Number.MAX_SAFE_INTEGER) !== old?.revision
            )
              fail(409, "REVISION_CONFLICT");
            if (
              db
                .prepare(
                  "SELECT 1 FROM docker_stacks s,json_each(s.registry_ids_json) r WHERE r.value=? LIMIT 1",
                )
                .get(id)
            )
              fail(409, "DOCKER_REGISTRY_IN_USE");
            db.prepare("DELETE FROM docker_registries WHERE id=?").run(id);
          } else {
            keys(b, [
              "v",
              "name",
              "server_address",
              "username",
              "secret",
              ...(create ? [] : ["revision"]),
            ]);
            if (
              old &&
              integer(b.revision, 1, Number.MAX_SAFE_INTEGER) !== old.revision
            )
              fail(409, "REVISION_CONFLICT");
            const name = str(b.name, 1, 128).trim(),
              address = str(b.server_address, 1, 255).toLowerCase(),
              username = str(b.username, 1, 256);
            if (
              !name ||
              !username.trim() ||
              /[:\r\n]/.test(username) ||
              !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[1-9]\d{0,4})?$/.test(
                address,
              ) ||
              address.includes("..") ||
              Number(address.split(":")[1]) > 65535
            )
              fail(400, "INVALID_DOCKER_REGISTRY");
            if (
              db
                .prepare(
                  "SELECT 1 FROM docker_registries WHERE name=? AND id<>?",
                )
                .get(name, id)
            )
              fail(409, "DOCKER_REGISTRY_NAME_EXISTS");
            const enc =
              old && (b.secret === undefined || b.secret === "")
                ? old.secret_enc
                : secrets.seal("registry:" + id, {
                    secret: str(b.secret, 1, 8192),
                  });
            const now = Date.now();
            if (old)
              db.prepare(
                "UPDATE docker_registries SET name=?,server_address=?,username=?,secret_enc=?,updated_at=?,revision=revision+1 WHERE id=?",
              ).run(name, address, username, enc, now, id);
            else
              db.prepare(
                "INSERT INTO docker_registries(id,name,server_address,username,secret_enc,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
              ).run(id, name, address, username, enc, user.id, now, now);
          }
          store.audit("docker.registry.changed", user.id, null, null, {
            registry_id: id,
            operation:
              method === "DELETE" ? "delete" : create ? "create" : "update",
          });
          return method === "DELETE"
            ? { v: 1, ok: true }
            : {
                v: 1,
                registry: view(
                  db
                    .prepare(
                      "SELECT " +
                        columns +
                        " FROM docker_registries WHERE id=?",
                    )
                    .get(id)!,
                ),
              };
        });
      },
    });
  }
}
