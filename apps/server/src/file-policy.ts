import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import type { User } from "./types.js";
import type { Store } from "./store.js";
import { hasPermission } from "./permissions.js";
import {
  canonical,
  fail,
  integer,
  keys,
  object,
  str,
  type RateLimiter,
} from "./util.js";
import { writeBody } from "./service-policy.js";
import { serviceUnit } from "./service-session.js";
import { FileSession } from "./file-session.js";
export const base = "/api/v1/devices/:id/files";
export type Options = {
  store: Store;
  rate: RateLimiter;
  availableStorage: () => void;
  account(req: FastifyRequest): { id: string; user: User; owner: string };
  access(req: FastifyRequest): {
    id: string;
    user: User;
    owner: string;
    session: FileSession;
  };
  session(id: string): FileSession;
  device(req: FastifyRequest): string;
  secure(req: FastifyRequest): boolean;
  upgrading(id: string): boolean;
};
const basic = ["read", "preview", "download", "upload"] as const;
const all = [
  ...basic,
  "write",
  "delete",
  "permissions",
  "backup",
  "restore",
  "purge",
] as const;
export type Action = (typeof all)[number];
function supported(session: FileSession, action: Action) {
  // Agents with the new header always advertise changes when execution is
  // enabled. Older file-only Agents can still support upload independently.
  return (
    session.changes ||
    ((basic as readonly string[]).includes(action) &&
      !(action === "upload" && session.systemRoot))
  );
}
type Root = {
  id: string;
  name: string;
  device_id: string;
  path: string;
  actions: string;
  mount: string | null;
  anchor: string;
  revision: number;
};
type Grant = { id: string; kind: string; actions: Action[] };
export function relative(raw: unknown, empty = true) {
  const s = str(raw, empty ? 0 : 1, 2048);
  if (!s && empty) return s;
  if (
    Buffer.byteLength(s) > 2048 ||
    /[\\\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(s) ||
    s
      .split("/")
      .some((n) => !n || n === "." || n === ".." || Buffer.byteLength(n) > 255)
  )
    fail(400, "FILE_PROTECTED");
  return s;
}
function actions(value: unknown, allowed: readonly Action[] = all): Action[] {
  if (
    !Array.isArray(value) ||
    !value.includes("read") ||
    value.some((a) => !allowed.includes(a)) ||
    new Set(value).size !== value.length
  )
    fail(400, "INVALID_FILE_GRANT");
  return value;
}
export function fileRootAccess(store: Store) {
  const { db } = store;
  function grants(r: Root): Grant[] {
    return db
      .prepare(
        "SELECT kind,subject,actions FROM file_authorizations WHERE root_id=?",
      )
      .all(r.id)
      .map((a) => ({
        id: String(a.subject),
        kind: String(a.kind),
        actions: JSON.parse(String(a.actions)),
      }));
  }
  function roots(device: string, session?: FileSession) {
    return db
      .prepare(
        "SELECT * FROM file_roots WHERE device_id=? AND (? OR path<>'/') ORDER BY path='/' DESC,name",
      )
      .all(device, Number(!session || session.systemRoot)) as Root[];
  }
  function find(id: string, root: string) {
    return db
      .prepare("SELECT * FROM file_roots WHERE device_id=? AND id=?")
      .get(id, root) as Root | undefined;
  }
  function accessFor(device: string, user: User) {
    const admin = user.role === "admin" && !user.api_token_id;
    if (admin) return (r: Root) => actions(JSON.parse(r.actions));
    const who = user.api_token_id
      ? store.user(db.prepare("SELECT * FROM users WHERE id=?").get(user.id))
      : user;
    const principals = new Set([
      "user/" + who.id,
      ...(who.role_ids ?? []).map((x) => "role/" + x),
      ...(who.group_ids ?? []).map((x) => "group/" + x),
    ]);
    // A rule on any root of this device replaces the role-only default.
    // Build this view once per listing, and rebuild it on every live guard.
    const matched = new Map<string, Set<Action>>();
    for (const g of db
      .prepare(
        `SELECT a.* FROM file_authorizations a JOIN file_roots r ON r.id=a.root_id
       WHERE r.device_id=?`,
      )
      .all(device)) {
      if (!principals.has(g.kind + "/" + g.subject)) continue;
      const id = String(g.root_id);
      const selected = matched.get(id) ?? new Set<Action>();
      for (const a of actions(JSON.parse(String(g.actions)))) selected.add(a);
      matched.set(id, selected);
    }
    return (r: Root) => {
      const fallback = !user.api_token_id && !matched.size && r.path === "/";
      return actions(JSON.parse(r.actions)).filter(
        (a) =>
          hasPermission(user, `files.${a}`) &&
          (fallback || matched.get(r.id)?.has(a)) &&
          (!user.api_token_id || a === "read" || a === "preview"),
      );
    };
  }
  function allowed(r: Root, user: User) {
    return accessFor(r.device_id, user)(r);
  }

  return { grants, roots, find, allowed, accessFor };
}

export function builtinRoots(d: Options) {
  const {
    store,
    store: { db },
  } = d;
  const pending = new WeakMap<FileSession, Promise<Root>>();
  const find = (id: string) =>
    db
      .prepare("SELECT * FROM file_roots WHERE device_id=? AND path='/'")
      .get(id) as Root | undefined;
  return async function ensureBuiltin(
    id: string,
    actor: User,
    authorize: () => void,
  ) {
    if (actor.api_token_id) fail(403, "PERMISSION_DENIED");
    const session = d.session(id);
    if (!session.systemRoot) fail(409, "FILE_AGENT_UPDATE_REQUIRED");
    function guard() {
      authorize();
      if (d.session(id) !== session) fail(409, "FILE_CHANGED");
    }
    guard();
    const existing = find(id);
    if (existing) return existing;
    let probe = pending.get(session);
    if (!probe) {
      d.rate.check("file-probe:" + id, 60);
      d.availableStorage();
      probe = session
        .request({ kind: "probe", root: "/", path: "" }, guard)
        .then(({ data }) =>
          store.transaction(() => {
            guard();
            const found = find(id);
            if (found) return found;
            const key = randomUUID(),
              anchor = str(data.anchor, 3, 80);
            const mount = data.mount === null ? null : str(data.mount, 1, 2048);
            // The top-level directory is normally root-owned. The Agent checks
            // the actual target directory for each write.
            db.prepare("INSERT INTO file_roots VALUES(?,?,?,?,?,?,?,1)").run(
              key,
              id,
              "服务器根目录",
              "/",
              anchor,
              mount,
              canonical(all),
            );
            store.audit("file.configured", actor.id, id, null, {
              operation: "add",
              root_id: key,
              path: "/",
              revision: 1,
              actions: all,
              grants: [],
            });
            return find(id)!;
          }),
        )
        .finally(() => pending.delete(session));
      pending.set(session, probe);
    }
    const root = await probe;
    guard();
    return root;
  };
}
export function filePolicy(
  app: FastifyInstance,
  d: Options,
  ensureBuiltin: ReturnType<typeof builtinRoots>,
) {
  const {
    store,
    store: { db },
  } = d;
  function subjects() {
    return [
      ...db
        .prepare(
          "SELECT 'user' AS kind,id,username AS name FROM users WHERE enabled=1 ORDER BY username",
        )
        .all(),
      ...db
        .prepare(
          "SELECT 'group' AS kind,id,name FROM access_groups ORDER BY name",
        )
        .all(),
      ...db
        .prepare(
          "SELECT 'role' AS kind,id,name FROM access_roles ORDER BY name",
        )
        .all(),
    ];
  }
  const { grants, roots, find, allowed, accessFor } = fileRootAccess(store);
  function admin(req: FastifyRequest) {
    const c = d.account(req);
    if (c.user.role !== "admin" || c.user.api_token_id)
      fail(403, "PERMISSION_DENIED");
    return c;
  }
  function check(req: FastifyRequest, root: string, action: Action) {
    const c = d.access(req),
      r = find(c.id, root);
    if (!r || !allowed(r, c.user).includes(action)) {
      store.audit("file.denied", c.user.id, c.id, null, { operation: action });
      fail(403, "PERMISSION_DENIED");
    }
    if (r.path === "/" && !c.session.systemRoot)
      fail(409, "FILE_AGENT_UPDATE_REQUIRED");
    if (action !== "read" && !d.secure(req)) fail(403, "FILE_HTTPS_REQUIRED");
    if (!supported(c.session, action)) fail(409, "FILE_AGENT_UPDATE_REQUIRED");
    if (action === "upload" && d.upgrading(c.id)) fail(409, "FILE_BUSY");
    return { ...c, r };
  }
  function target(req: FastifyRequest, root: string, action: Action) {
    const t = check(req, root, action);
    const guard = () => {
      const now = check(req, root, action);
      if (
        now.r.revision !== t.r.revision ||
        now.owner !== t.owner ||
        now.session !== t.session ||
        now.user.id !== t.user.id
      )
        fail(409, "FILE_CHANGED");
    };
    return { ...t, guard, host: { root: t.r.path, anchor: t.r.anchor } };
  }
  app.get(base + "/roots", async (req) => {
    const { id, user, session, owner } = d.access(req);
    const current = () => {
      const c = d.access(req);
      if (c.session !== session || c.owner !== owner || c.user.id !== user.id)
        fail(409, "FILE_CHANGED");
      return c.user;
    };
    if (session.systemRoot && !user.api_token_id)
      await ensureBuiltin(id, user, current);
    const allowedHere = accessFor(id, current());
    const list = roots(id, session).flatMap((r) => {
      const a = allowedHere(r).filter((x) => supported(session, x));
      return a.includes("read")
        ? [
            {
              id: r.id,
              name: r.name,
              path: r.path,
              builtin: r.path === "/",
              actions: a,
              mount: r.mount,
              revision: r.revision,
            },
          ]
        : [];
    });
    return { v: 1, roots: list };
  });
  app.post(base + "/bindings", async (req) => {
    const { id, user, session } = d.access(req);
    if (
      user.api_token_id ||
      !d.secure(req) ||
      !hasPermission(user, "services.read")
    )
      fail(403, "PERMISSION_DENIED");
    if (!session.changes) fail(409, "FILE_AGENT_UPDATE_REQUIRED");
    const unit = serviceUnit(writeBody(req, ["unit"]).unit);
    const allowedHere = accessFor(id, user);
    const visible = new Map(
      roots(id, session)
        .filter((r) => allowedHere(r).includes("read"))
        .map((r) => [r.id, r.path]),
    );
    const paths: string[] = [];
    if (visible.size) {
      const values = [...visible.keys()];
      const records = db
        .prepare(
          "SELECT root_id,path FROM file_service_bindings WHERE unit=? AND root_id IN (" +
            values.map(() => "?").join(",") +
            ") ORDER BY path LIMIT 101",
        )
        .all(unit, ...values);
      for (const r of records)
        paths.push(
          visible.get(String(r.root_id))!.replace(/\/$/, "") + "/" + r.path,
        );
    }
    return { v: 1, paths: paths.slice(0, 100), more: paths.length > 100 };
  });
  app.get(base + "/settings", async (req) => {
    const { id } = admin(req);
    return {
      v: 1,
      subjects: subjects(),
      roots: roots(id).map((r) => ({
        id: r.id,
        name: r.name,
        path: r.path,
        builtin: r.path === "/",
        actions: JSON.parse(r.actions),
        mount: r.mount,
        revision: r.revision,
        grants: grants(r),
      })),
    };
  });
  app.put(base + "/settings", async (req) => {
    const c = admin(req),
      { id, user } = c;
    const b = writeBody(req, [
      "id",
      "name",
      "path",
      "actions",
      "grants",
      "revision",
      "remove",
      "confirm_restore_default",
    ]);
    if (
      "confirm_restore_default" in b &&
      typeof b.confirm_restore_default !== "boolean"
    )
      fail(400, "INVALID_FILE_GRANT");
    const confirmRestore = b.confirm_restore_default === true;
    const restoresDefault = (prev: Root | undefined, next: Grant[]) => {
      if (!prev) return false;
      const kept = new Set(next.map((g) => g.kind + "/" + g.id));
      const removed = grants(prev).filter(
        (g) => !kept.has(g.kind + "/" + g.id),
      );
      if (!removed.length) return false;
      const admins = new Set(
        db
          .prepare("SELECT id FROM users WHERE role='admin'")
          .all()
          .map((u) => String(u.id)),
      );
      const other = new Set(
        db
          .prepare(
            `SELECT a.kind, a.subject FROM file_authorizations a
             JOIN file_roots r ON r.id=a.root_id
             WHERE r.device_id=? AND a.root_id<>?`,
          )
          .all(id, prev.id)
          .map((a) => String(a.kind) + "/" + String(a.subject)),
      );
      return removed.some(
        (g) =>
          !(g.kind === "user" && admins.has(g.id)) &&
          !other.has(g.kind + "/" + g.id),
      );
    };
    const rev = integer(b.revision, 0, Number.MAX_SAFE_INTEGER),
      key = rev ? str(b.id, 36, 36) : randomUUID();
    const session = b.remove === true ? undefined : d.session(id);
    const current = () => {
      const t = admin(req);
      if (
        t.owner !== c.owner ||
        (session && d.session(id) !== session) ||
        t.user.id !== user.id
      )
        fail(409, "FILE_CHANGED");
      const old = find(id, key);
      if ((old?.revision ?? 0) !== rev) fail(409, "FILE_CHANGED");
      return old;
    };
    const old = current();
    if (old?.path === "/" || b.path === "/") fail(400, "FILE_PROTECTED");
    if (b.remove === true && old)
      return store.transaction(() => {
        const prev = current();
        if (!prev) fail(409, "FILE_CHANGED");
        if (!confirmRestore && restoresDefault(prev, []))
          fail(409, "FILE_POLICY_RESTORES_DEFAULT");
        db.prepare("DELETE FROM file_roots WHERE id=?").run(key);
        store.audit("file.configured", user.id, id, null, {
          operation: "remove",
          root_id: key,
        });
        return { v: 1 };
      });
    if (!session) fail(409, "FILE_CHANGED");
    const name = str(b.name, 1, 80),
      path = str(b.path, 2, 2048);
    if (!path.startsWith("/") || (old && path !== old.path))
      fail(400, "FILE_PROTECTED");
    relative(path.slice(1), false);
    const max = actions(b.actions);
    if (
      !session.changes &&
      max.some((a) => !(basic as readonly string[]).includes(a))
    )
      fail(409, "FILE_AGENT_UPDATE_REQUIRED");
    if (!Array.isArray(b.grants) || b.grants.length > 64)
      fail(400, "INVALID_FILE_GRANT");
    const gs: Grant[] = b.grants.map((g: unknown) => {
      const v = object(g);
      keys(v, ["id", "kind", "actions"]);
      return {
        id: str(v.id, 1, 128),
        kind: str(v.kind, 1, 5),
        actions: actions(v.actions, max),
      };
    });
    d.rate.check("file-probe:" + id, 60);
    const { data } = await session.request(
      { kind: "probe", root: path, path: "" },
      current,
    );
    if (max.includes("upload") && data.writable !== true)
      fail(409, "FILE_WRITE_UNAVAILABLE");
    const anchor = str(data.anchor, 3, 80),
      mount = data.mount === null ? null : str(data.mount, 1, 2048);
    return store.transaction(() => {
      const prev = current();
      if (prev && prev.anchor !== anchor) fail(409, "FILE_CHANGED");
      if (!confirmRestore && restoresDefault(prev, gs))
        fail(409, "FILE_POLICY_RESTORES_DEFAULT");
      const existing = roots(id).filter((r) => r.id !== key && r.path !== "/");
      if (
        existing.length >= 64 ||
        existing.some(
          (r) =>
            r.anchor === anchor ||
            path === r.path ||
            path.startsWith(r.path + "/") ||
            r.path.startsWith(path + "/"),
        )
      )
        fail(409, "FILE_OVERLAP");
      const valid = new Set(subjects().map((s) => s.kind + "/" + s.id));
      db.prepare(
        "INSERT INTO file_roots VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,actions=excluded.actions,revision=excluded.revision,mount=excluded.mount",
      ).run(key, id, name, path, anchor, mount, canonical(max), rev + 1);
      db.prepare("DELETE FROM file_authorizations WHERE root_id=?").run(key);
      for (const g of gs) {
        if (!valid.delete(g.kind + "/" + g.id)) fail(400, "INVALID_FILE_GRANT");
        db.prepare("INSERT INTO file_authorizations VALUES(?,?,?,?)").run(
          key,
          g.kind,
          g.id,
          canonical(g.actions),
        );
      }
      store.audit("file.configured", user.id, id, null, {
        operation: prev ? "update" : "add",
        root_id: key,
        path,
        revision: rev + 1,
        actions: max,
        grants: gs,
      });
      return {
        v: 1,
        id: key,
        revision: rev + 1,
        free: data.free,
        writable: data.writable,
      };
    });
  });
  app.get(base + "/favorites", async (req) => {
    const { id, user, session } = d.access(req);
    const allowedHere = accessFor(id, user);
    const visible = new Set(
      roots(id, session)
        .filter((r) => allowedHere(r).includes("read"))
        .map((r) => r.id),
    );
    return {
      v: 1,
      favorites: db
        .prepare(
          "SELECT root_id,path FROM file_favorites WHERE user_id=? ORDER BY path LIMIT 4096",
        )
        .all(user.id)
        .filter((r) => visible.has(String(r.root_id))),
    };
  });
  app.put(base + "/favorites", async (req) => {
    const b = writeBody(req, ["root_id", "path", "favorite"]),
      path = relative(b.path);
    const { r, user, session, host, guard } = target(
      req,
      str(b.root_id, 36, 36),
      "read",
    );
    if (typeof b.favorite !== "boolean" || user.api_token_id)
      fail(400, "INVALID_BODY");
    if (b.favorite) {
      const { data } = await session.request(
        { ...host, path, kind: "stat" },
        guard,
      );
      if (data.kind !== "dir") fail(409, "FILE_NOT_FOUND");
      guard();
      if (
        Number(
          db
            .prepare("SELECT count(*) AS n FROM file_favorites WHERE user_id=?")
            .get(user.id)?.n,
        ) >= 256
      )
        fail(409, "FILE_LIMIT");
    }
    db.prepare(
      b.favorite
        ? "INSERT OR IGNORE INTO file_favorites VALUES(?,?,?)"
        : "DELETE FROM file_favorites WHERE root_id=? AND user_id=? AND path=?",
    ).run(r.id, user.id, path);
    return { v: 1 };
  });
  return target;
}
export type Target = ReturnType<ReturnType<typeof filePolicy>>;
