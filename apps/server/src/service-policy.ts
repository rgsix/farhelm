import type { FastifyRequest } from "fastify";
import type { Store } from "./store.js";
import type { User } from "./types.js";
import type { registerHealth } from "./health.js";
import { hasPermission } from "./permissions.js";
import {
  fail,
  integer,
  keys,
  object,
  str,
  version,
  type RateLimiter,
} from "./util.js";
import {
  serviceUnit,
  verb,
  verbs,
  type Verb,
  type ServiceSession,
} from "./service-session.js";
export const servicePath = "/api/v1/devices/:id/services";
export const target = (req: FastifyRequest) =>
  serviceUnit((req.params as any).unit);
export type ServiceOptions = {
  store: Store;
  rate: RateLimiter;
  health: ReturnType<typeof registerHealth>;
  access(req: FastifyRequest): {
    id: string;
    user: User;
    owner: string;
    sshKey?: string;
  };
  sshRead(
    id: string,
    q: import("./ssh-services.js").SshServiceRequest,
  ): Promise<string>;
  session(id: string): ServiceSession;
  upgrading(id: string): boolean;
  availableStorage(): void;
};
type Action = Verb | "logs";
type Grant = { kind: "user" | "role" | "group"; id: string; actions: Action[] };
type Policy = { revision: number; grants: Grant[] };
export const revision = (v: unknown) =>
  integer(v, 0, Number.MAX_SAFE_INTEGER - 1);
export function writeBody(req: FastifyRequest, fields: string[]) {
  const b = object(req.body);
  version(b);
  keys(b, ["v", ...fields]);
  return b;
}
function parsePolicy(r: any): Policy {
  return r
    ? { revision: r.revision, grants: JSON.parse(r.grants_json) }
    : { revision: 0, grants: [] };
}
export function servicePolicy(d: ServiceOptions) {
  const { store, health } = d,
    { db } = store;
  function get(id: string, unit: string) {
    return parsePolicy(
      db
        .prepare(
          "SELECT * FROM service_authorizations WHERE device_id=? AND unit=?",
        )
        .get(id, unit),
    );
  }
  function all(id: string) {
    return new Map(
      db
        .prepare("SELECT * FROM service_authorizations WHERE device_id=?")
        .all(id)
        .map((r) => [String(r.unit), parsePolicy(r)]),
    );
  }
  function effective(user: User, id: string) {
    const policies = all(id);
    const principal = user.api_token_id
      ? store.user(db.prepare("SELECT * FROM users WHERE id=?").get(user.id))
      : user;
    const subjects = new Set([
      "user/" + user.id,
      ...(principal.role_ids ?? []).map((id) => "role/" + id),
      ...(principal.group_ids ?? []).map((id) => "group/" + id),
    ]);
    const matches = (g: Grant) => subjects.has(g.kind + "/" + g.id);
    const admin = user.role === "admin" && !user.api_token_id;
    const restricted =
      !admin && [...policies.values()].some((p) => p.grants.some(matches));
    const controls = verbs.filter(
      (action) =>
        !user.api_token_id &&
        (admin ||
          hasPermission(user, "services.manage") ||
          ((action === "restart" || action === "reload") &&
            hasPermission(user, "services.restart"))),
    );
    return (unit: string) => {
      const policy = policies.get(unit);
      const explicit = new Set(
        policy?.grants.filter(matches).flatMap((g) => g.actions),
      );
      const actions = new Set<Action>(
        controls.filter((action) => !restricted || explicit.has(action)),
      );
      // Journal access is independent of the default control permissions.
      if (explicit.has("logs") && hasPermission(user, "logs.read"))
        actions.add("logs");
      return { actions, revision: policy?.revision ?? 0 };
    };
  }
  function subjects() {
    return [
      ...db
        .prepare(
          "SELECT id,username AS name FROM users WHERE enabled=1 ORDER BY username",
        )
        .all()
        .map((r) => ({ ...r, kind: "user" as const })),
      ...db
        .prepare("SELECT id,name FROM access_groups ORDER BY name")
        .all()
        .map((r) => ({ ...r, kind: "group" as const })),
      ...db
        .prepare("SELECT id,name FROM access_roles ORDER BY name")
        .all()
        .map((r) => ({ ...r, kind: "role" as const })),
    ].map((r: any) => ({
      id: String(r.id),
      name: String(r.name),
      kind: r.kind,
    }));
  }
  function grants(raw: unknown) {
    if (!Array.isArray(raw) || raw.length > 64)
      fail(400, "INVALID_SERVICE_POLICY");
    const choices = new Set(subjects().map((s) => s.kind + "/" + s.id));
    return raw.map((item) => {
      const r = object(item);
      keys(r, ["kind", "id", "actions"]);
      const id = str(r.id, 1, 128),
        kind = str(r.kind, 1, 5) as Grant["kind"];
      if (
        !choices.delete(kind + "/" + id) ||
        !Array.isArray(r.actions) ||
        !r.actions.length ||
        r.actions.length > 5
      )
        fail(400, "INVALID_SERVICE_POLICY");
      const actions: Action[] = r.actions.map((a: unknown) =>
        a === "logs" ? "logs" : verb(a),
      );
      if (new Set(actions).size !== actions.length)
        fail(400, "INVALID_SERVICE_POLICY");
      return { kind, id, actions };
    });
  }
  function binding(id: string, unit: string) {
    const r = db
      .prepare(
        "SELECT * FROM service_health_bindings WHERE device_id=? AND unit=?",
      )
      .get(id, unit);
    const { revision, checks } = health.snapshot(id);
    const ids: string[] = r ? JSON.parse(String(r.checks_json)) : [];
    return {
      revision: Number(r?.revision ?? 0),
      health_revision: revision,
      ids,
      stale:
        !!ids.length &&
        (r?.health_revision !== revision ||
          ids.some((key) => !checks.some((c) => c.id === key && c.enabled))),
    };
  }
  function bindings(id: string) {
    const view = health.view(id);
    return new Map(
      db
        .prepare("SELECT * FROM service_health_bindings WHERE device_id=?")
        .all(id)
        .map((r) => {
          const ids: string[] = JSON.parse(String(r.checks_json));
          const states = ids.map(
            (key) => view.checks.find((c) => c.id === key)?.result.status,
          );
          return [
            String(r.unit),
            !ids.length
              ? "none"
              : r.health_revision !== view.revision
                ? "stale"
                : states.includes("unhealthy")
                  ? "unhealthy"
                  : states.every((s) => s === "healthy")
                    ? "healthy"
                    : "unknown",
          ];
        }),
    );
  }
  function configure(
    req: FastifyRequest,
    mode: "authorizations" | "bindings" | "favorite",
    settings = false,
  ) {
    const { id, user, sshKey } = d.access(req),
      unit = settings ? serviceUnit(object(req.body).unit) : target(req);
    if (
      user.api_token_id ||
      (mode === "authorizations" && user.role !== "admin") ||
      (mode === "bindings" && (!hasPermission(user, "health.manage") || sshKey))
    )
      fail(403, "PERMISSION_DENIED");
    if (req.method === "GET")
      return { v: 1, ...get(id, unit), subjects: subjects() };
    d.rate.check("service-config:" + user.id, 60);
    d.availableStorage();
    return store.transaction(() => {
      if (mode === "favorite") {
        const b = writeBody(req, ["favorite"]);
        if (typeof b.favorite !== "boolean") fail(400, "INVALID_FAVORITE");
        db.prepare(
          b.favorite
            ? "INSERT OR IGNORE INTO service_favorites VALUES(?,?,?)"
            : "DELETE FROM service_favorites WHERE device_id=? AND user_id=? AND unit=?",
        ).run(id, user.id, unit);
        return { v: 1, favorite: b.favorite };
      }
      const b = writeBody(
        req,
        mode === "authorizations"
          ? [
              ...(settings ? ["unit"] : []),
              "revision",
              "grants",
              "confirm_restore_default",
            ]
          : ["revision", "health_revision", "ids"],
      );
      const next = revision(b.revision) + 1;
      let count = 0;
      if (mode === "authorizations") {
        if (
          "confirm_restore_default" in b &&
          typeof b.confirm_restore_default !== "boolean"
        )
          fail(400, "INVALID_SERVICE_POLICY");
        const existing = get(id, unit);
        if (existing.revision !== b.revision) fail(409, "SERVICE_CHANGED");
        const entries = grants(b.grants);
        if (b.confirm_restore_default !== true) {
          const kept = new Set(entries.map((g) => g.kind + "/" + g.id));
          const removed = existing.grants.filter(
            (g) => !kept.has(g.kind + "/" + g.id),
          );
          if (removed.length) {
            const admins = new Set(
              db
                .prepare("SELECT id FROM users WHERE role='admin'")
                .all()
                .map((u) => String(u.id)),
            );
            const other = new Set<string>();
            for (const [otherUnit, policy] of all(id)) {
              if (otherUnit === unit) continue;
              for (const g of policy.grants) other.add(g.kind + "/" + g.id);
            }
            if (
              removed.some(
                (g) =>
                  !(g.kind === "user" && admins.has(g.id)) &&
                  !other.has(g.kind + "/" + g.id),
              )
            )
              fail(409, "SERVICE_POLICY_RESTORES_DEFAULT");
          }
        }
        count = entries.length;
        db.prepare(
          "INSERT INTO service_authorizations VALUES(?,?,?,?) ON CONFLICT(device_id,unit) DO UPDATE SET revision=excluded.revision,grants_json=excluded.grants_json",
        ).run(id, unit, next, JSON.stringify(entries));
      } else {
        const config = health.snapshot(id);
        if (
          binding(id, unit).revision !== b.revision ||
          config.revision !== b.health_revision
        )
          fail(409, "SERVICE_CHANGED");
        if (
          !Array.isArray(b.ids) ||
          b.ids.length > 8 ||
          new Set(b.ids).size !== b.ids.length ||
          b.ids.some(
            (cid: unknown) =>
              !config.checks.some((c) => c.id === cid && c.enabled),
          )
        )
          fail(400, "INVALID_HEALTH_CHECK");
        count = b.ids.length;
        db.prepare(
          "INSERT INTO service_health_bindings VALUES(?,?,?,?,?) ON CONFLICT(device_id,unit) DO UPDATE SET revision=excluded.revision,health_revision=excluded.health_revision,checks_json=excluded.checks_json",
        ).run(id, unit, next, config.revision, JSON.stringify(b.ids));
      }
      store.audit("service.configured", user.id, id, null, {
        unit,
        operation: mode,
        revision: next,
        count,
      });
      return { v: 1, revision: next };
    });
  }
  return { effective, configure, binding, bindings };
}
export type ServicePolicy = ReturnType<typeof servicePolicy>;
