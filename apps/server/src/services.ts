import type { FastifyInstance, FastifyRequest } from "fastify";
import { sshServiceCache, SshServices } from "./ssh-services.js";
import { writeBody } from "./service-policy.js";
import { registerControl } from "./service-control.js";
import { registerLogs } from "./service-logs.js";
import { hasPermission } from "./permissions.js";
import { ApiError, fail, keys, object, str } from "./util.js";
import {
  servicePath,
  servicePolicy,
  target,
  type ServiceOptions,
} from "./service-policy.js";
import {
  type ServiceRow,
  type Verb,
  type Inventory,
  verbs,
} from "./service-session.js";
export function serviceState(row: ServiceRow) {
  if (row.active === "failed") return "failed";
  if (row.file.startsWith("masked") || row.load === "masked") return "masked";
  if (row.active === "active")
    return row.sub === "exited" ? "exited" : "active";
  if (row.active === "inactive") return "inactive";
  if (
    [
      "activating",
      "reloading",
      "deactivating",
      "refreshing",
      "maintenance",
    ].includes(row.active)
  )
    return "changing";
  return "other";
}
export function registerServices(app: FastifyInstance, d: ServiceOptions) {
  const { store } = d,
    { db } = store,
    p = servicePolicy(d);
  const ssh = sshServiceCache(d.sshRead);
  registerLogs(app, d, p, ssh);
  app.post(servicePath + "/collect", async (req, reply) => {
    const { id, user, sshKey } = d.access(req);
    if (!sshKey) fail(409, "SSH_NOT_CONFIGURED");
    writeBody(req, []);
    d.rate.check("service-ssh:" + user.id, 12);
    const s = ssh(id, sshKey);
    store.audit("service.read", user.id, id, null, { operation: "collect" });
    const { snapshot } = await s.collect();
    const after = d.access(req);
    if (
      after.user.id !== user.id ||
      after.sshKey !== sshKey ||
      s !== ssh(id, sshKey)
    )
      fail(409, "DEVICE_CONNECTION_CHANGED");
    reply.header("cache-control", "no-store");
    return { v: 1, snapshot };
  });
  function favorites(id: string, actor: string) {
    return new Set(
      db
        .prepare(
          "SELECT unit FROM service_favorites WHERE device_id=? AND user_id=?",
        )
        .all(id, actor)
        .map((r) => String(r.unit)),
    );
  }
  function reader(req: FastifyRequest) {
    const ctx = d.access(req);
    const session = ctx.sshKey ? ssh(ctx.id, ctx.sshKey) : d.session(ctx.id);
    return { ...ctx, session };
  }
  function begin(req: FastifyRequest) {
    const { id, user, session } = reader(req);
    d.rate.check("services:" + user.id, 150);
    session.audit(user.api_token_id ?? user.id, () =>
      store.audit("service.read", user.id, id, null, { operation: "inspect" }),
    );
    return {
      id,
      session,
      check() {
        const current = reader(req);
        if (current.session !== session || current.user.id !== user.id)
          fail(409, "DEVICE_CONNECTION_CHANGED");
        return current.user;
      },
    };
  }
  // Check host eligibility only on demand and share it for the fixed inventory.
  // Grants are never cached with host data.
  const eligible = new WeakMap<Inventory, Map<string, Verb[]>>();
  for (const suffix of ["", "/summary"])
    app.get(servicePath + suffix, async (req, reply) => {
      const q = object(req.query);
      keys(q, [
        "q",
        "state",
        "file",
        "favorite",
        "operable",
        "limit",
        "offset",
        "snapshot",
        "sort",
      ]);
      const query = str(q.q ?? "", 0, 128)
          .trim()
          .toLowerCase(),
        state = str(q.state ?? "", 0, 48),
        file = str(q.file ?? "", 0, 48);
      const offset = str(q.offset ?? "0", 1, 4),
        limit = str(q.limit ?? "50", 2, 3);
      if (
        !["20", "50", "100"].includes(limit) ||
        !/^\d+$/.test(offset) ||
        +offset > 4096 ||
        ![q.favorite, q.operable].every(
          (v) => v === undefined || v === "true" || v === "false",
        ) ||
        !["priority", "name", "memory", "restarts"].includes(
          q.sort ?? "priority",
        )
      )
        fail(400, "INVALID_SERVICE_QUERY");
      const { id, session, check } = begin(req);
      const list = await session.inventory(
        q.snapshot === undefined ? undefined : str(q.snapshot, 36, 36),
      );
      let partial = list.partial;
      const verified = eligible.get(list) ?? new Map<string, Verb[]>();
      if (q.operable === "true" && session.control && !d.upgrading(id)) {
        eligible.set(list, verified);
        const access = p.effective(check(), id);
        const candidates = list.items.filter((row) => {
          const { actions } = access(row.unit);
          return (
            verbs.some((a) => actions.has(a)) &&
            (!file || row.file === file) &&
            (!query ||
              (row.unit + " " + row.description).toLowerCase().includes(query))
          );
        });
        const start = Date.now();
        for (let i = 0; i < candidates.length; i += 3) {
          if (i >= 96 || Date.now() - start > 5000) {
            partial = true;
            break;
          }
          await Promise.all(
            candidates.slice(i, i + 3).map(async ({ unit }) => {
              if (verified.has(unit)) return;
              try {
                verified.set(unit, (await session.detail(unit)).actions);
              } catch (e) {
                if (e instanceof ApiError && e.code === "SERVICE_NOT_FOUND")
                  verified.set(unit, []);
                else throw e;
              }
            }),
          );
          check();
        }
      }
      const user = check(),
        fav = favorites(id, user.id),
        allowed = p.effective(user, id),
        health = p.bindings(id);
      const counts = {
        all: 0,
        failed: 0,
        active: 0,
        inactive: 0,
        exited: 0,
        masked: 0,
        changing: 0,
        other: 0,
      };
      const control = session.control && !d.upgrading(id);
      const items = list.items
        .map((r) => {
          const { actions } = allowed(r.unit);
          return {
            ...r,
            state: serviceState(r),
            favorite: fav.has(r.unit),
            operable:
              control &&
              (
                verified.get(r.unit) ?? (q.operable === "true" ? [] : verbs)
              ).some((a) => actions.has(a)),
            health: health.get(r.unit) ?? "none",
          };
        })
        .filter((r) => {
          if (
            (file && r.file !== file) ||
            (q.favorite === "true" && !r.favorite) ||
            (q.operable === "true" && !r.operable) ||
            (query &&
              !(r.unit + " " + r.description).toLowerCase().includes(query))
          )
            return false;
          counts.all++;
          counts[r.state as keyof typeof counts]++;
          return !state || state === r.state;
        })
        .sort((a, b) => {
          if (q.sort === "memory" || q.sort === "restarts")
            return (
              (b[q.sort as "memory" | "restarts"] ?? -1) -
                (a[q.sort as "memory" | "restarts"] ?? -1) ||
              a.unit.localeCompare(b.unit)
            );
          if (q.sort !== "name")
            return (
              Number(b.state === "failed") - Number(a.state === "failed") ||
              Number(b.favorite) - Number(a.favorite) ||
              a.unit.localeCompare(b.unit)
            );
          return a.unit.localeCompare(b.unit);
        });
      reply.header("cache-control", "no-store");
      return {
        v: 1,
        device_id: id,
        source: session instanceof SshServices ? "ssh" : "agent",
        snapshot: list.snapshot,
        checked_at: list.checked_at,
        partial,
        counts,
        files: [
          ...new Set(list.items.map((r) => r.file).filter(Boolean)),
        ].sort(),
        total: items.length,
        items: suffix ? [] : items.slice(+offset, +offset + +limit),
      };
    });
  app.get(servicePath + "/:unit", async (req, reply) => {
    const unit = target(req),
      { id, session, check } = begin(req);
    const detail = await session.detail(unit),
      user = check();
    const { actions } = p.effective(user, id)(unit);
    reply.header("cache-control", "no-store");
    return {
      v: 1,
      device_id: id,
      source: session instanceof SshServices ? "ssh" : "agent",
      ...detail,
      favorite: favorites(id, user.id).has(unit),
      can_logs: session.logs && actions.has("logs"),
      actions:
        session.control && !d.upgrading(id)
          ? detail.actions.filter((a) => actions.has(a))
          : [],
      binding: p.binding(id, unit),
    };
  });
  app.put(servicePath + "/settings", async (req) =>
    p.configure(req, "authorizations", true),
  );
  for (const mode of ["authorizations", "bindings", "favorite"] as const)
    app.put(servicePath + "/:unit/" + mode, async (req) =>
      p.configure(req, mode),
    );
  app.get(servicePath + "/:unit/authorizations", async (req) =>
    p.configure(req, "authorizations"),
  );
  return registerControl(app, d, p);
}
