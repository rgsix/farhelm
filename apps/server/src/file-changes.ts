import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import {
  type Action,
  type Options,
  type Target,
  type filePolicy,
  relative,
  base,
} from "./file-policy.js";
import { writeBody } from "./service-policy.js";
import { serviceUnit } from "./service-session.js";
import { block } from "./file-session.js";
import { hasPermission } from "./permissions.js";
import {
  ApiError,
  canonical,
  digest,
  fail,
  hash,
  integer,
  keys,
  object,
  str,
  token,
} from "./util.js";

type Fields = Record<string, any>;
type Mode = "edit" | "replace";
const mib = 1024 * 1024;
const defaults = { quota: 5120 * mib, days: 30, versions: 20, trash_days: 7 };
const fields: Record<string, string[]> = {
  create: [],
  mkdir: [],
  edit: ["version", "original", "stage", "size", "digest"],
  replace: ["version", "stage", "size", "digest"],
  copy: ["version", "to", "target_version"],
  move: ["version", "to", "target_version"],
  rename: ["version", "to", "target_version"],
  chmod: ["mode", "version"],
  chgrp: ["gid", "version"],
  trash: ["version"],
  backup: ["version", "locked", "name", "note"],
  restore: ["record", "trash", "version", "with_permissions"],
  untrash: ["record", "trash", "version", "with_permissions"],
  purge: ["record", "trash"],
  lock: ["record", "trash"],
  unlock: ["record", "trash"],
};
function uuid(x: unknown) {
  const id = str(x, 36, 36);
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
    fail(400, "INVALID_FILE_ID");
  return id;
}
function flag(v: unknown) {
  if (typeof v !== "boolean") fail(400, "INVALID_BODY");
  return v;
}
function stageMode(v: unknown): Mode {
  if (v !== "edit" && v !== "replace") fail(400, "INVALID_BODY");
  return v;
}
export function changePlan(raw: unknown) {
  const p = object(raw),
    op = str(p.op, 1, 16);
  if (!Object.hasOwn(fields, op)) fail(400, "INVALID_FILE_OPERATION");
  keys(p, ["op", "path", ...fields[op]!]);
  relative(p.path, false);
  if (
    fields[op]!.includes("version") &&
    (!["restore", "untrash"].includes(op) || p.version !== undefined)
  )
    digest(p.version);
  if (fields[op]!.includes("to")) {
    relative(p.to, false);
    if (
      p.to === p.path ||
      p.to.startsWith(p.path + "/") ||
      p.path.startsWith(p.to + "/")
    )
      fail(400, "FILE_PROTECTED");
    if (
      op === "rename" &&
      p.path.split("/").slice(0, -1).join("/") !==
        p.to.split("/").slice(0, -1).join("/")
    )
      fail(400, "FILE_PROTECTED");
    if (p.target_version !== undefined) digest(p.target_version);
  }
  if (op === "edit" || op === "replace") {
    uuid(p.stage);
    digest(p.digest);
    integer(p.size, 0, op === "edit" ? mib / 2 : 512 * mib);
    if (op === "edit") digest(p.original);
  }
  if (op === "backup") {
    if (p.name !== undefined) str(p.name, 0, 80);
    if (p.note !== undefined) str(p.note, 0, 256);
    if (p.locked !== undefined) flag(p.locked);
  }
  if (fields[op]!.includes("record")) {
    uuid(p.record);
    if (flag(p.trash) && !["purge", "untrash"].includes(op))
      fail(400, "INVALID_BODY");
    if (!p.trash && op === "untrash") fail(400, "INVALID_BODY");
    if (p.with_permissions !== undefined) flag(p.with_permissions);
  }
  if (op === "chmod") integer(p.mode, 0, 511);
  if (op === "chgrp") integer(p.gid, 0, 4294967294);
  return p;
}
export function needed(p: Fields): Action[] {
  switch (p.op) {
    case "edit":
      return ["write", "preview"];
    case "replace":
      return ["write", "upload"];
    case "copy":
      return ["write", "download"];
    case "move":
    case "rename":
      return ["write", "delete"];
    case "chmod":
    case "chgrp":
      return ["permissions"];
    case "trash":
      return ["delete"];
    case "lock":
    case "unlock":
    case "backup":
      return ["backup"];
    case "purge":
      return ["purge"];
    case "restore":
    case "untrash":
      return p.with_permissions
        ? ["restore", "write", "permissions"]
        : ["restore", "write"];
    case "create":
    case "mkdir":
      return ["write"];
    default:
      fail(400, "INVALID_FILE_OPERATION");
  }
}

function prepareSummary(data: Fields) {
  return {
    stamp: digest(data.stamp),
    size: integer(data.size, 0, 2147483648),
    count: integer(data.count, 1, 5000),
    before: data.before === null ? null : digest(data.before),
    mode: data.mode === null ? null : integer(data.mode, 0, 4095),
    gid: data.gid === null ? null : integer(data.gid, 0, 4294967294),
    backup: flag(data.backup),
  };
}
type Access = Target & { host: Target["host"] & { root_id: string } };
type Pin = {
  t: Access;
  plan: Fields;
  summary: Fields;
  expires: number;
  id: string;
  policy: ReturnType<typeof policyOf>;
};
type Stage = {
  t: Access;
  op: Mode;
  size: number;
  sha256: string;
  written: number;
  ready: boolean;
  busy: boolean;
  at: number;
};
type Running = { cancel: boolean; released: boolean };
function policyOf(r?: Record<string, unknown>) {
  return r
    ? {
        revision: Number(r.revision),
        config: JSON.parse(String(r.config)) as typeof defaults,
      }
    : { revision: 0, config: defaults };
}
export function registerChanges(
  app: FastifyInstance,
  d: Options,
  target: ReturnType<typeof filePolicy>,
) {
  const {
    store,
    store: { db },
  } = d;
  const pins = new Map<string, Pin>(),
    stages = new Map<string, Stage>(),
    running = new Map<string, Running>();
  const ops = base + "/operations",
    stage = base + "/edits/stage";
  const policy = (id: string) =>
    policyOf(
      db
        .prepare("SELECT * FROM file_backup_policies WHERE device_id=?")
        .get(id),
    );
  const admin = (req: FastifyRequest) => {
    const a = d.account(req);
    if (a.user.api_token_id || a.user.role !== "admin" || !d.secure(req))
      fail(403, "PERMISSION_DENIED");
    return a;
  };
  function audit(
    t: Target,
    operation: string,
    result: string,
    extra: Fields = {},
    id: string | null = null,
  ) {
    store.audit("file.change", t.user.id, t.id, id, {
      root_id: t.r.id,
      operation,
      result,
      ...extra,
    });
  }
  function access(
    req: FastifyRequest,
    b: Fields,
    actions: Action[],
    mutating = false,
  ): Access {
    const root = uuid(b.root_id);
    const gates = actions.map((a) => target(req, root, a));
    const t = gates[0]!;
    if (!d.secure(req)) fail(403, "PERMISSION_DENIED");
    if (!t.session.changes) fail(409, "FILE_AGENT_UPDATE_REQUIRED");
    const guard = () => {
      for (const g of gates) g.guard();
      if (t.r.revision !== integer(b.revision, 1, Number.MAX_SAFE_INTEGER))
        fail(409, "FILE_CHANGED");
      if (mutating && d.upgrading(t.id)) fail(409, "FILE_BUSY");
    };
    guard();
    d.availableStorage();
    return { ...t, guard, host: { ...t.host, root_id: root } };
  }
  function same(a: Target, b: Target) {
    if (
      a.user.id !== b.user.id ||
      a.owner !== b.owner ||
      a.r.id !== b.r.id ||
      a.r.revision !== b.r.revision ||
      a.session !== b.session
    )
      fail(409, "FILE_CHANGED");
  }
  const binding = (t: Target, path: string) =>
    hasPermission(t.user, "services.read")
      ? (db
          .prepare(
            "SELECT unit FROM file_service_bindings WHERE root_id=? AND path=?",
          )
          .get(t.r.id, path)?.unit ?? null)
      : null;
  app.get(base + "/backup-policy", async (req) => ({
    v: 1,
    ...policy(admin(req).id),
  }));
  app.put(base + "/backup-policy", async (req) => {
    const { id, user } = admin(req),
      b = writeBody(req, ["revision", "config"]),
      o = object(b.config);
    keys(o, Object.keys(defaults));
    const config = {
      quota: integer(o.quota, 64 * mib, 1024 ** 4),
      days: integer(o.days, 1, 365),
      trash_days: integer(o.trash_days, 1, 90),
      versions: integer(o.versions, 1, 100),
    };
    const cur = policy(id);
    if (cur.revision !== b.revision) fail(409, "FILE_CHANGED");
    const revision = cur.revision + 1;
    return store.transaction(() => {
      db.prepare(
        "INSERT OR REPLACE INTO file_backup_policies VALUES(?,?,?)",
      ).run(id, revision, canonical(config));
      store.audit("file.change", user.id, id, null, {
        operation: "policy",
        result: "updated",
      });
      return { v: 1, revision, config };
    });
  });
  app.put(base + "/binding", async (req) => {
    admin(req);
    const b = writeBody(req, ["root_id", "revision", "path", "unit"]),
      t = access(req, b, ["read"]),
      path = relative(b.path, false);
    const unit = b.unit === null ? null : serviceUnit(b.unit);
    return store.transaction(() => {
      if (unit)
        db.prepare(
          "INSERT OR REPLACE INTO file_service_bindings VALUES(?,?,?)",
        ).run(t.r.id, path, unit);
      else
        db.prepare(
          "DELETE FROM file_service_bindings WHERE root_id=? AND path=?",
        ).run(t.r.id, path);
      audit(t, "binding", unit ? "updated" : "removed", { path });
      return { v: 1, unit };
    });
  });
  app.post(base + "/storage", async (req) => {
    const b = writeBody(req, ["root_id", "revision"]),
      t = access(req, b, ["read"]);
    const { data } = await t.session.request(
      { ...t.host, kind: "storage" },
      t.guard,
    );
    if (!Array.isArray(data.groups) || data.groups.length > 257)
      fail(409, "FILE_IO");
    return {
      v: 1,
      groups: data.groups.map((g: unknown) => integer(g, 0, 4294967294)),
      same_mount: data.same_mount === true,
      used: integer(data.used, 0, Number.MAX_SAFE_INTEGER),
      ...policy(t.id),
    };
  });
  app.post(base + "/edits/open", async (req) => {
    const b = writeBody(req, ["root_id", "revision", "path", "version"]),
      t = access(req, b, ["preview", "write"]);
    const path = relative(b.path, false),
      version = digest(b.version);
    d.rate.check("file-edit:" + t.user.id, 90);
    audit(t, "open", "requested", { path });
    const { data, bytes } = await t.session.request(
      {
        root: t.r.path,
        anchor: t.r.anchor,
        kind: "preview",
        path,
        version,
        index: 0,
        mode: "full",
      },
      t.guard,
      undefined,
      mib / 2,
    );
    if (!bytes || bytes.length !== data.size || bytes.includes(0))
      fail(409, "FILE_FORMAT");
    let content: string;
    try {
      content = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
    } catch {
      fail(409, "FILE_FORMAT");
    }
    audit(t, "open", "done", { path, size: bytes.length, before: hash(bytes) });
    return {
      v: 1,
      path,
      version,
      sha256: hash(bytes),
      content,
      unit: binding(t, path),
    };
  });
  app.post(stage, async (req) => {
    const b = writeBody(req, ["root_id", "revision", "op", "size", "sha256"]),
      op = stageMode(b.op);
    const t = access(req, b, needed({ op }), true);
    const size = integer(b.size, 0, op === "edit" ? mib / 2 : 512 * mib),
      sha256 = digest(b.sha256);
    if (
      stages.size >= 16 ||
      [...stages.values()].filter((s) => s.t.id === t.id).length >= 2
    )
      fail(429, "FILE_BUSY");
    d.rate.check("file-stage:" + t.user.id, 60);
    const id = randomUUID();
    stages.set(id, {
      t,
      op,
      size,
      sha256,
      written: 0,
      ready: false,
      busy: false,
      at: Date.now(),
    });
    return { v: 1, id };
  });
  function getStage(req: FastifyRequest, id: string) {
    const s = stages.get(id);
    const a = d.access(req);
    if (
      !s ||
      s.t.owner !== a.owner ||
      s.t.id !== a.id ||
      a.session !== s.t.session ||
      !d.secure(req)
    )
      fail(404, "FILE_EXPIRED");
    s.t.guard();
    return s;
  }
  async function discard(s: Stage, id: string) {
    if (!stages.delete(id)) return;
    // Best effort only, anonymous files also expire locally and on disconnect.
    try {
      await s.t.session.request(
        { ...s.t.host, kind: "discard", stage: id },
        s.t.guard,
      );
    } catch {}
  }
  app.post(stage + "/:idStage/discard", async (req) => {
    writeBody(req, []);
    const id = uuid((req.params as Fields).idStage),
      s = getStage(req, id);
    if (s.busy) fail(409, "FILE_BUSY");
    await discard(s, id);
    return { v: 1 };
  });
  app.put(
    stage + "/:idStage/:index",
    {
      bodyLimit: block,
      onRequest: async (req) => {
        getStage(req, uuid((req.params as Fields).idStage));
      },
    },
    async (req) => {
      const id = uuid((req.params as Fields).idStage),
        s = getStage(req, id),
        bytes = req.body;
      const offset =
        integer(Number((req.params as Fields).index), 0, 511) * block;
      if (
        !Buffer.isBuffer(bytes) ||
        s.ready ||
        s.busy ||
        s.written !== offset ||
        bytes.length !== Math.min(block, s.size - offset)
      )
        fail(409, "FILE_OFFSET");
      s.busy = true;
      try {
        const { data } = await s.t.session.request(
          {
            ...s.t.host,
            kind: "stage",
            stage: id,
            size: s.size,
            offset,
            digest: hash(bytes),
          },
          s.t.guard,
          bytes,
        );
        if (
          data.offset !== offset + bytes.length ||
          (data.offset === s.size && data.sha256 !== s.sha256)
        )
          fail(409, "FILE_INTEGRITY");
        s.written = data.offset;
        s.ready = s.written === s.size;
        s.at = Date.now();
        return { v: 1, offset: s.written };
      } catch (e) {
        await discard(s, id);
        throw e;
      } finally {
        s.busy = false;
      }
    },
  );
  for (const kind of ["versions", "trash"]) {
    app.post(base + "/" + kind, async (req) => {
      const b = writeBody(req, ["root_id", "revision", "path", "offset"]);
      const trash = kind === "trash",
        t = access(req, b, [trash ? "restore" : "backup"]);
      const path = relative(b.path ?? ""),
        offset = integer(b.offset ?? 0, 0, 10000000);
      audit(t, "catalog", "requested", { path });
      const { data } = await t.session.request(
        { ...t.host, kind: "catalog", path, offset, trash },
        t.guard,
      );
      if (!Array.isArray(data.records) || data.records.length > 10)
        fail(409, "FILE_IO");
      const records = data.records.map((m: Fields) => {
        uuid(m.id);
        relative(m.path, false);
        integer(m.size, 0, 2147483648);
        if (m.trash !== trash) fail(409, "FILE_IO");
        const actor =
          store.db
            .prepare("SELECT username FROM users WHERE id=?")
            .get(str(m.actor, 1, 128))?.username ?? null;
        return { ...m, actor_name: actor };
      });
      return {
        v: 1,
        records,
        more: data.more === true,
        used: integer(data.used, 0, Number.MAX_SAFE_INTEGER),
        ...policy(t.id),
      };
    });
  }
  app.post(base + "/versions/:record/preview", async (req, reply) => {
    const b = writeBody(req, ["root_id", "revision", "offset", "download"]);
    const download = b.download === true,
      t = access(req, b, ["backup", download ? "download" : "preview"]);
    const record = uuid((req.params as Fields).record),
      offset = integer(b.offset ?? 0, 0, 512 * mib);
    if (!download && offset !== 0) fail(400, "FILE_OFFSET");
    audit(t, "archive", "requested", { record });
    const { data, bytes } = await t.session.request(
      { ...t.host, kind: "archive", record, offset },
      t.guard,
      undefined,
      download ? block : mib / 2,
    );
    const size = integer(data.size, 0, 512 * mib);
    if (!bytes || bytes.length !== Math.min(block, size - offset))
      fail(409, "FILE_INTEGRITY");
    audit(t, "archive", "done", {
      record,
      size: bytes.length,
      before: digest(data.digest),
    });
    if (download) return reply.type("application/octet-stream").send(bytes);
    if (size > mib / 2 || bytes.includes(0) || hash(bytes) !== data.digest)
      fail(409, "FILE_FORMAT");
    try {
      return {
        v: 1,
        content: new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes),
      };
    } catch {
      fail(409, "FILE_FORMAT");
    }
  });

  app.post(ops + "/prepare", async (req) => {
    const b = writeBody(req, ["root_id", "revision", "plan"]),
      plan = changePlan(b.plan);
    const t = access(req, b, needed(plan), true);
    if (pins.size >= 512 || running.size >= 16) fail(429, "FILE_BUSY");
    if (plan.stage) {
      const s = getStage(req, plan.stage);
      same(t, s.t);
      if (
        !s.ready ||
        s.size !== plan.size ||
        s.op !== plan.op ||
        s.sha256 !== plan.digest
      )
        fail(409, "FILE_INTEGRITY");
    }
    d.rate.check("file-prepare:" + t.user.id, 180);
    const policyBefore = policy(t.id);
    audit(t, plan.op, "checking", { path: plan.path });
    const { data } = await t.session
      .request({ ...t.host, kind: "prepare", plan }, t.guard)
      .catch(async (e) => {
        const s = stages.get(plan.stage);
        if (s) await discard(s, plan.stage);
        throw e;
      });
    const summary = prepareSummary(data);
    const id = randomUUID(),
      expires = Date.now() + 30000,
      confirmation = token();
    pins.set(hash(confirmation), {
      id,
      t,
      plan,
      summary,
      expires,
      policy: policyBefore,
    });
    return {
      v: 1,
      id,
      confirmation,
      expires_at: expires,
      ...summary,
      unit: binding(t, plan.to ?? plan.path),
    };
  });
  const select = db.prepare(
    "SELECT o.*,t.status,t.actor_id FROM file_operations o JOIN tasks t ON t.id=o.task_id WHERE o.task_id=?",
  );
  function view(req: FastifyRequest, id: string) {
    const row = select.get(id);
    const who = d.account(req);
    if (
      !row ||
      who.id !== row.device_id ||
      who.owner !== row.owner ||
      who.user.id !== row.actor_id
    )
      fail(404, "FILE_EXPIRED");
    if (!d.secure(req)) fail(403, "FILE_HTTPS_REQUIRED");
    const t = target(req, String(row.root_id), "read");
    if (who.user.api_token_id)
      for (const action of needed({ op: row.operation }))
        target(req, t.r.id, action);
    if (t.r.revision !== row.revision) fail(409, "FILE_CHANGED");
    const live = running.get(id);
    return {
      v: 1,
      id,
      status: row.status,
      operation: row.operation,
      error: row.error,
      can_cancel: !!live && !live.released && !live.cancel,
    };
  }
  app.get(ops + "/:operation", async (req) =>
    view(req, uuid((req.params as Fields).operation)),
  );
  app.post(ops + "/:operation/cancel", async (req) => {
    writeBody(req, []);
    const id = uuid((req.params as Fields).operation),
      current = view(req, id),
      live = running.get(id);
    if (!current.can_cancel || !live) fail(409, "FILE_COMMITTING");
    const a = d.access(req);
    store.audit("file.change", a.user.id, a.id, id, {
      operation: current.operation,
      result: "cancel_requested",
    });
    live.cancel = true;
    return view(req, id);
  });
  app.post(ops, async (req) => {
    const b = writeBody(req, ["confirmation", "id", "confirm"]);
    const who = d.access(req),
      key = str(req.headers["idempotency-key"], 8, 128);
    const id = uuid(b.id),
      auth = hash(str(b.confirmation, 43, 43));
    const fp = hash(
      canonical([auth, who.id, who.owner, b.id, b.confirm ?? null]),
    );
    const sent = db
      .prepare(
        "SELECT request_hash,task_id FROM idempotency WHERE actor_id=? AND key=?",
      )
      .get(who.user.id, key);
    if (sent) {
      if (sent.request_hash !== fp) fail(409, "IDEMPOTENCY_CONFLICT");
      return view(req, id);
    }
    const pin = pins.get(auth);
    if (!pin || pin.id !== id || pin.expires <= Date.now())
      fail(409, "FILE_EXPIRED");
    const { plan, summary } = pin;
    const t = access(
      req,
      { root_id: pin.t.r.id, revision: pin.t.r.revision },
      needed(plan),
      true,
    );
    same(pin.t, t);
    const op = plan.op;
    if (
      (op === "purge" ||
        (op === "trash" && summary.count > 1) ||
        plan.mode === 511 ||
        (plan.with_permissions === true && summary.mode === 511)) &&
      b.confirm !== plan.path.split("/").pop()
    )
      fail(400, "FILE_CONFIRM_NAME");
    if (plan.stage) same(t, getStage(req, plan.stage).t);
    void submit({ ...pin, t }, key, fp, auth).catch(() => {});
    return view(req, id);
  });
  // Both interactive changes and managed deployments use the same task,
  // one-use release, durable audit and ambiguous-outcome recovery.
  function submit(pin: Pin, key: string, fp: string, auth?: string) {
    const { id, t, plan, summary } = pin;
    const { user, session, r } = t,
      op = plan.op;
    if (policy(t.id).revision !== pin.policy.revision)
      fail(409, "FILE_CHANGED");
    if (
      running.size >= 16 ||
      db
        .prepare(
          "SELECT 1 FROM file_operations WHERE device_id=? AND settle_by IS NOT NULL",
        )
        .get(t.id)
    )
      fail(409, "FILE_BUSY");
    const now = Date.now(),
      pending = {
        task_id: id,
        device_id: t.id,
        actor_id: user.id,
        action: "file." + op,
        created_at: now,
        expires_at: now + 60000,
        target: hash(
          canonical([
            r.path,
            r.anchor,
            r.id,
            plan,
            summary.stamp,
            pin.policy.config,
          ]),
        ),
        size: plan.size ?? summary.size,
        sha256: plan.digest ?? summary.before ?? summary.stamp,
      };
    const task = { ...pending, payload_hash: hash(canonical(pending)) };
    const record =
      plan.record ??
      (summary.backup || ["backup", "trash", "chmod", "chgrp"].includes(op)
        ? id
        : null);
    store.transaction(() => {
      db.prepare(
        "INSERT INTO tasks(id,device_id,actor_id,task_json,payload_hash,status,created_at,updated_at,dispatch_state) VALUES(?,?,?,?,?,'SENT',?,?,'attempted')",
      ).run(id, t.id, user.id, canonical(task), task.payload_hash, now, now);
      db.prepare(
        "INSERT INTO idempotency(actor_id,key,request_hash,task_id) VALUES(?,?,?,?)",
      ).run(user.id, key, fp, id);
      db.prepare(
        "INSERT INTO file_operations VALUES(?,?,?,?,?,?,?,?,?,?,NULL)",
      ).run(
        id,
        t.id,
        r.id,
        r.revision,
        t.owner,
        op,
        plan.path,
        plan.to ?? null,
        record,
        now + 310000,
      );
      audit(
        t,
        op,
        "submitted",
        {
          path: plan.path,
          count: summary.count,
          size: task.size,
          ...(plan.to ? { destination: plan.to } : {}),
          ...(record ? { record } : {}),
          ...(summary.before ? { before: summary.before } : {}),
          ...(plan.digest ? { after: plan.digest } : {}),
          ...(plan.mode !== undefined ? { mode: plan.mode } : {}),
          ...(plan.gid !== undefined ? { gid: plan.gid } : {}),
        },
        id,
      );
    });
    if (auth) pins.delete(auth);
    if (plan.stage) stages.delete(plan.stage);
    const live = { cancel: false, released: false };
    running.set(id, live);
    const guard = () => {
      t.guard();
      if (policy(t.id).revision !== pin.policy.revision)
        fail(409, "FILE_CHANGED");
      if (live.cancel) fail(410, "FILE_CANCELLED");
    };
    return session
      .request(
        {
          ...t.host,
          kind: "apply",
          plan,
          stamp: summary.stamp,
          task,
          policy: pin.policy.config,
        },
        guard,
        Buffer.from(id),
        0,
        () => {
          d.availableStorage();
          audit(t, op, "authorized", { path: plan.path }, id);
          live.released = true;
        },
        () => !live.released && store.task(id).status === "SENT",
      )
      .catch((e) => {
        // Only durable Agent receipts settle the task. This hint may be lost on restart.
        try {
          db.prepare(
            "UPDATE file_operations SET error=?,settle_by=CASE WHEN settle_by IS NULL THEN NULL ELSE ? END WHERE task_id=?",
          ).run(
            live.cancel
              ? "FILE_CANCELLED"
              : e instanceof ApiError
                ? e.code
                : "FILE_IO",
            Date.now() + 10000,
            id,
          );
        } catch {}
        throw e;
      })
      .finally(() => running.delete(id));
  }
  const receipts = new Map<string, () => void>();
  async function applyManaged(
    target: Target,
    raw: Fields,
    signal: AbortSignal,
    expectedMode?: number,
  ) {
    let plan: Fields;
    if (raw.certificate !== undefined) {
      // Only the certificate center can construct this write-only plan.
      // changePlan() rejects the extra field on every public endpoint.
      if (
        target.user.api_token_id ||
        target.user.role !== "admin" ||
        !target.session.systemRoot
      )
        fail(403, "PERMISSION_DENIED");
      keys(raw, ["op", "path", "certificate", "stage", "size", "digest"]);
      if (raw.op !== "replace" || !["key", "chain"].includes(raw.certificate))
        fail(400, "INVALID_FILE_OPERATION");
      relative(raw.path, false);
      uuid(raw.stage);
      digest(raw.digest);
      integer(raw.size, 1, 256 * 1024);
      plan = raw;
    } else plan = changePlan(raw);
    if (
      !["mkdir", "create", "replace", "chmod"].includes(plan.op) ||
      (plan.op === "chmod" && ![0o600, 0o644].includes(plan.mode))
    )
      fail(400, "INVALID_FILE_OPERATION");
    const t = { ...target, host: { ...target.host, root_id: target.r.id } };
    const policyBefore = policy(t.id);
    d.availableStorage();
    audit(t, plan.op, "checking", { path: plan.path });
    const { data } = await t.session.request(
      { ...t.host, kind: "prepare", plan },
      t.guard,
    );
    const summary = prepareSummary(data);
    if (expectedMode !== undefined && summary.mode !== expectedMode)
      fail(409, "FILE_CHANGED");
    const id = randomUUID();
    const result = submit(
      {
        id,
        t,
        plan,
        summary,
        expires: Date.now() + 30000,
        policy: policyBefore,
      },
      id,
      hash(canonical(plan)),
    );
    // A query response alone is not the ordered, durable task receipt.
    // completed() runs inside receiveEvent's transaction, so read after commit.
    await new Promise<void>((resolve, reject) => {
      const finish = (err?: unknown) => {
        receipts.delete(id);
        signal.removeEventListener("abort", aborted);
        if (err) reject(err);
        else resolve();
      };
      const aborted = () => finish(new ApiError(409, "FILE_CANCELLED"));
      const check = () => {
        if (!receipts.has(id)) return;
        const status = store.task(id).status;
        if (status === "SUCCEEDED") finish();
        else if (
          status === "UNKNOWN" ||
          status === "FAILED" ||
          status === "CANCELLED"
        )
          finish(
            new ApiError(
              409,
              status === "UNKNOWN" ? "FILE_UNKNOWN" : "FILE_IO",
            ),
          );
      };
      receipts.set(id, check);
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) aborted();
      else check();
      void result.catch(finish);
    });
  }
  let last = 0;
  return {
    applyManaged,
    completed(id: string, status: string) {
      const receipt = receipts.get(id);
      if (receipt) queueMicrotask(receipt);
      const r = select.get(id);
      if (!r) return;
      db.prepare(
        "UPDATE file_operations SET settle_by=NULL WHERE task_id=?",
      ).run(id);
      store.audit("file.change", String(r.actor_id), String(r.device_id), id, {
        operation: r.operation,
        root_id: r.root_id,
        path: r.path,
        result: status,
        ...(r.record_id ? { record: r.record_id } : {}),
      });
    },
    tick(now: number) {
      if (now - last < 1000) return;
      last = now;
      for (const [k, p] of pins)
        if (p.expires <= now) {
          pins.delete(k);
          const s = stages.get(p.plan.stage);
          if (s && !s.busy) void discard(s, p.plan.stage);
        }
      for (const [k, s] of stages) if (now - s.at > 120000) stages.delete(k);
      const rows = db
        .prepare(
          "SELECT task_id FROM file_operations WHERE settle_by<=? LIMIT 32",
        )
        .all(now);
      for (const x of rows) {
        const id = String(x.task_id);
        if (running.has(id)) continue;
        const result = {
          status: "UNKNOWN",
          file_result: "UNKNOWN",
          audit_complete: false,
          started_at: null,
          finished_at: now,
        };
        store.transaction(() => {
          db.prepare(
            "UPDATE tasks SET status='UNKNOWN',result_json=?,updated_at=?,dispatch_state='expired_unconfirmed' WHERE id=?",
          ).run(canonical(result), now, id);
          this.completed(id, "UNKNOWN");
        });
      }
    },
  };
}
