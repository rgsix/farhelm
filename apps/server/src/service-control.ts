import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { canonical, hash, integer, keys, str, token, fail } from "./util.js";
import { hasPermission, canReadOtherHistory } from "./permissions.js";
import {
  servicePath,
  target,
  writeBody,
  type ServiceOptions,
  type ServicePolicy,
} from "./service-policy.js";
import {
  serviceDetail,
  verb,
  type Verb,
  type ServiceSession,
} from "./service-session.js";
import { verification, type Origin } from "./service-verification.js";
type Pin = {
  task_id: string;
  actor_id: string;
  id: string;
  unit: string;
  operation: Verb;
  owner: string;
  session: ServiceSession;
  grant: number;
  expires: number;
  revision: string;
  binding: Origin["binding"];
  before: {
    active: string;
    sub: string;
    pid: number | null;
    started_at: number | null;
  };
};
export function validateServiceOutcome(p: Record<string, any>) {
  keys(p, [
    "status",
    "service_result",
    "audit_complete",
    "started_at",
    "finished_at",
    "active",
    "sub",
    "verified",
  ]);
  const code = p.service_result;
  if (
    !["done", "failed", "not_sent", "unknown"].includes(code) ||
    p.status !==
      (code === "done"
        ? "SUCCEEDED"
        : code === "unknown"
          ? "UNKNOWN"
          : "FAILED") ||
    p.audit_complete !== (code !== "unknown") ||
    (p.verified !== null && typeof p.verified !== "boolean") ||
    (p.active === null) !== (p.sub === null) ||
    (p.active === null) !== (p.verified === null)
  )
    fail(400, "INVALID_SERVICE_RESULT");
  for (const s of [p.active, p.sub])
    if (s !== null && !/^[a-z0-9_-]+$/.test(str(s, 1, 48)))
      fail(400, "INVALID_SERVICE_RESULT");
  integer(
    p.finished_at,
    integer(p.started_at, 0, Number.MAX_SAFE_INTEGER),
    Number.MAX_SAFE_INTEGER,
  );
}
export function registerControl(
  app: FastifyInstance,
  d: ServiceOptions,
  p: ServicePolicy,
) {
  const { store } = d,
    { db } = store,
    base = servicePath + "/:unit",
    verify = verification(d, p);
  const pins = new Map<string, Pin>(),
    origins = new Map<string, Origin>(),
    deliveries = new Map<string, () => boolean>();
  function actor(req: FastifyRequest, operation: Verb) {
    const { id, user, owner, sshKey } = d.access(req),
      unit = target(req),
      policy = p.effective(user, id)(unit);
    if (sshKey || !policy.actions.has(operation))
      fail(403, "PERMISSION_DENIED");
    return { id, user, unit, owner, grant: policy.revision };
  }
  function channel(id: string) {
    const session = d.session(id);
    if (!session.control || d.upgrading(id))
      fail(409, "SERVICE_CONTROL_UNAVAILABLE");
    return session;
  }
  function valid(req: FastifyRequest, pin: Pin) {
    const a = actor(req, pin.operation);
    return (
      a.id === pin.id &&
      a.unit === pin.unit &&
      a.owner === pin.owner &&
      a.grant === pin.grant &&
      a.user.id === pin.actor_id &&
      channel(a.id) === pin.session
    );
  }
  function idle(id: string, unit: string) {
    if (
      db
        .prepare(
          "SELECT 1 FROM service_operations WHERE device_id=? AND unit=? AND settle_by IS NOT NULL",
        )
        .get(id, unit)
    )
      fail(409, "SERVICE_BUSY");
  }
  function view(row: any) {
    const task = JSON.parse(row.task_json);
    return {
      task_id: task.task_id,
      actor: row.username,
      created_at: task.created_at,
      operation: task.operation,
      status: row.status,
      reason: row.reason,
      before: JSON.parse(row.before_json),
      result: row.result_json ? JSON.parse(row.result_json) : null,
      verification: JSON.parse(row.verification_json),
    };
  }
  const sql =
    "SELECT o.*,t.actor_id,t.task_json,t.result_json,t.status,u.username FROM service_operations o JOIN tasks t ON t.id=o.task_id JOIN users u ON u.id=t.actor_id WHERE o.device_id=? AND o.unit=?";
  function status(req: FastifyRequest, task: string) {
    const { id, user } = d.access(req),
      unit = target(req);
    const row = db.prepare(sql + " AND o.task_id=?").get(id, unit, task);
    if (!row) fail(404, "TASK_NOT_FOUND");
    const item = view(row);
    const own = row.actor_id === user.id;
    const history =
      hasPermission(user, "tasks.read") &&
      (own || canReadOtherHistory(user, "tasks"));
    const authorized = p.effective(user, id)(unit).actions.has(item.operation);
    if (
      user.api_token_id
        ? !authorized || !(own || history)
        : !(history || (own && authorized))
    )
      fail(403, "PERMISSION_DENIED");
    return { v: 1, ...item };
  }
  app.get(base + "/operations", async (req, reply) => {
    const { id, user } = d.access(req);
    if (!hasPermission(user, "tasks.read")) fail(403, "PERMISSION_DENIED");
    reply.header("cache-control", "no-store");
    const actions = p.effective(user, id)(target(req)).actions;
    if (user.api_token_id && ![...actions].some((a) => a !== "logs"))
      fail(403, "PERMISSION_DENIED");
    const rows = db
      .prepare(
        sql + " AND (? OR t.actor_id=?) ORDER BY o.created_at DESC LIMIT 50",
      )
      .all(
        id,
        target(req),
        Number(canReadOtherHistory(user, "tasks")),
        user.id,
      );
    return {
      v: 1,
      items: rows
        .map(view)
        .filter((item) => !user.api_token_id || actions.has(item.operation)),
    };
  });
  app.get(base + "/verifications/:task", async (req, reply) => {
    reply.header("cache-control", "no-store");
    return status(req, str((req.params as any).task, 36, 36));
  });
  async function prepare(
    { id, user, unit, owner, grant }: ReturnType<typeof actor>,
    operation: Verb,
    authorized: (pin: Pin) => boolean,
    expected?: unknown,
  ) {
    idle(id, unit);
    if (pins.size >= 512) fail(429, "SERVICE_BUSY");
    const session = channel(id),
      detail = await session.detail(unit);
    if (!detail.actions.includes(operation) || !detail.revision)
      fail(409, "SERVICE_PROTECTED");
    if (expected !== undefined && detail.revision !== str(expected, 64, 64))
      fail(409, "SERVICE_CHANGED");
    const task_id = randomUUID(),
      expires = Date.now() + 30000,
      revision = detail.revision;
    const { active, sub, pid, started_at } = detail,
      binding = p.binding(id, unit);
    const pin = {
      task_id,
      actor_id: user.id,
      id,
      unit,
      owner,
      grant,
      session,
      operation,
      revision,
      expires,
      binding,
      before: { active, sub, pid, started_at },
    };
    if (!authorized(pin)) fail(409, "SERVICE_CHANGED");
    const ready = await session.request({
      kind: "prepare",
      task_id,
      actor_id: user.id,
      unit,
      operation,
      revision,
    });
    keys(ready, ["ready"]);
    if (ready.ready !== true || !authorized(pin) || expires <= Date.now())
      fail(409, "SERVICE_CHANGED");

    return pin;
  }
  function submit(
    pin: Pin,
    reason: string,
    key: string,
    digest: string,
    check: () => boolean,
  ) {
    const {
      session,
      task_id,
      revision,
      binding,
      operation,
      id,
      unit,
      actor_id,
    } = pin;
    d.availableStorage();
    const created_at = Date.now(),
      immutable = {
        task_id,
        actor_id,
        device_id: id,
        action: "service.control",
        created_at,
        expires_at: pin.expires,
        unit,
        operation,
        revision,
      };
    const task = { ...immutable, payload_hash: hash(canonical(immutable)) };
    store.transaction(() => {
      idle(id, unit);
      if (Date.now() >= pin.expires) fail(409, "SERVICE_CONFIRMATION_EXPIRED");
      db.prepare(
        "INSERT INTO tasks(id,device_id,actor_id,task_json,payload_hash,status,created_at,updated_at,dispatch_state) VALUES(?,?,?,?,?,'SENT',?,?,'attempted')",
      ).run(
        task_id,
        id,
        actor_id,
        canonical(task),
        task.payload_hash,
        created_at,
        created_at,
      );
      db.prepare(
        "INSERT INTO service_operations(task_id,device_id,unit,reason,before_json,binding_json,verification_json,settle_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(
        task_id,
        id,
        unit,
        reason,
        canonical(pin.before),
        canonical(binding),
        canonical({ status: "waiting", attempts: [] }),
        pin.expires + 40000,
        created_at,
      );
      db.prepare(
        "INSERT INTO idempotency(actor_id,key,request_hash,task_id) VALUES(?,?,?,?)",
      ).run(actor_id, key, digest, task_id);
      store.audit("service.requested", actor_id, id, task_id, {
        unit,
        operation,
        reason,
        revision: pin.grant,
        payload_hash: task.payload_hash,
      });
    });
    for (const [k, old] of pins)
      if (old.session === session && old.unit === unit) pins.delete(k);
    const authorized = () => {
      try {
        return check();
      } catch {
        return false;
      }
    };
    origins.set(task_id, { session, binding, authorized });
    const deliver = () =>
      Date.now() < pin.expires &&
      store.task(task_id).status === "SENT" &&
      authorized() &&
      session.send("task.assign", task);
    const sent = deliver();
    if (sent) deliveries.set(task_id, deliver);
    return { task_id, sent };
  }
  app.post(base + "/prepare", async (req, reply) => {
    const b = writeBody(req, ["operation", "revision"]),
      operation = verb(b.operation);
    const { user, id, unit, owner, grant } = actor(req, operation);
    d.rate.check("service-prepare:" + user.id, 30);
    const pin = await prepare(
      { id, user, owner, unit, grant },
      operation,
      (pin) => valid(req, pin),
      str(b.revision, 64, 64),
    );
    const { session, task_id, binding, expires } = pin;
    for (const [key, old] of pins)
      if (
        old.actor_id === user.id &&
        old.session === session &&
        old.unit === unit
      )
        pins.delete(key);
    const confirmation = token();
    pins.set(hash(confirmation), pin);
    const checks = d.health
      .snapshot(id)
      .checks.filter((c) => binding.ids.includes(c.id))
      .map((c) => ({ name: c.name, kind: c.probe.kind }));
    reply.header("cache-control", "no-store");
    return {
      v: 1,
      task_id,
      unit,
      operation,
      confirmation,
      expires_at: expires,
      remaining_ms: expires - Date.now(),
      before: pin.before,
      checks,
      stale: binding.stale,
    };
  });
  app.post(base + "/control", async (req, reply) => {
    const b = writeBody(req, [
        "operation",
        "reason",
        "confirmation",
        "confirm_unit",
      ]),
      operation = verb(b.operation);
    const { id, user, unit } = actor(req, operation),
      key = str(req.headers["idempotency-key"], 1, 128);
    const reason = str(b.reason, 1, 240).trim();
    if (!reason || /[\x00-\x1f\x7f]/.test(reason))
      fail(400, "INVALID_SERVICE_REASON");
    if (operation === "stop" && b.confirm_unit !== unit)
      fail(400, "INVALID_SERVICE_UNIT");
    const secret = hash(str(b.confirmation, 43, 43));
    const digest = hash(
      canonical({
        action: "service.control",
        id,
        unit,
        operation,
        reason,
        secret,
      }),
    );
    reply.header("cache-control", "no-store");
    function replay() {
      const row = db
        .prepare("SELECT * FROM idempotency WHERE actor_id=? AND key=?")
        .get(user.id, key);
      if (!row) return;
      if (row.request_hash !== digest) fail(409, "IDEMPOTENCY_CONFLICT");
      return status(req, String(row.task_id));
    }
    const existing = replay();
    if (existing) return existing;
    const pin = pins.get(secret);
    if (
      !pin ||
      pin.operation !== operation ||
      !valid(req, pin) ||
      pin.expires <= Date.now()
    )
      fail(409, "SERVICE_CONFIRMATION_EXPIRED");
    idle(id, unit);
    const { session, task_id, revision, binding } = pin;
    const current = serviceDetail(
      await session.request({ kind: "detail", unit }),
      unit,
    );
    // Another identical submission may have committed while we awaited the host.
    if (!valid(req, pin)) fail(409, "SERVICE_CHANGED");
    const committed = replay();
    if (committed) return committed;
    if (
      pins.get(secret) !== pin ||
      current.revision !== revision ||
      !current.actions.includes(operation) ||
      canonical(binding) !== canonical(p.binding(id, unit))
    )
      fail(409, "SERVICE_CHANGED");
    submit(pin, reason, key, digest, () => valid(req, pin));
    return status(req, task_id);
  });
  return {
    async reload(
      id: string,
      unit: string,
      operation: "reload" | "restart",
      actor: () => import("./types.js").User,
    ) {
      const user = actor();
      d.rate.check("service-prepare:" + user.id, 30);
      function grant() {
        const current = actor(),
          policy = p.effective(current, id)(unit);
        if (
          current.id !== user.id ||
          !hasPermission(current, "services.read") ||
          !policy.actions.has(operation)
        )
          fail(403, "SERVICE_PERMISSION_DENIED");
        return policy.revision;
      }
      const authorized = (pin: Pin) =>
        grant() === pin.grant && channel(id) === pin.session;
      const pin = await prepare(
        { id, user, unit, owner: user.id, grant: grant() },
        operation,
        authorized,
      );
      const current = serviceDetail(
        await pin.session.request({ kind: "detail", unit }),
        unit,
      );
      if (
        !authorized(pin) ||
        current.revision !== pin.revision ||
        !current.actions.includes(operation) ||
        canonical(pin.binding) !== canonical(p.binding(id, unit))
      )
        fail(409, "SERVICE_CHANGED");
      return submit(
        pin,
        "证书分发后重载",
        pin.task_id,
        hash(canonical([id, unit, operation, pin.task_id])),
        () => authorized(pin),
      );
    },
    completed(task_id: string, code: string) {
      const origin = origins.get(task_id);
      const check = origin && code === "done";
      db.prepare(
        "UPDATE service_operations SET settle_by=NULL,verification_json=? WHERE task_id=?",
      ).run(
        canonical({
          status: check ? "checking" : "unverified",
          reason: code === "done" ? "connection" : code,
          attempts: [],
        }),
        task_id,
      );
      // Start only after the transaction successfully commits, including its audit.
      queueMicrotask(() => {
        try {
          const row = store.task(task_id);
          if (
            !row.result_json ||
            JSON.parse(row.result_json).service_result !== code
          )
            return;
          const task = JSON.parse(row.task_json);
          origins.delete(task_id);
          deliveries.delete(task_id);
          origin?.session.invalidate();
          if (check && origin)
            void verify(
              task_id,
              row.device_id,
              task.unit,
              task.operation,
              origin,
            ).catch(() => {});
        } catch {
          /* retained durable state is reconciled at startup */
        }
      });
    },
    close(session: ServiceSession) {
      for (const [k, pin] of pins) if (pin.session === session) pins.delete(k);
      for (const [id, o] of origins)
        if (o.session === session) {
          origins.delete(id);
          deliveries.delete(id);
        }
    },
    tick(now: number) {
      for (const [k, pin] of pins) if (pin.expires <= now) pins.delete(k);
      for (const [id, deliver] of deliveries)
        if (!deliver()) deliveries.delete(id);
      for (const r of db
        .prepare(
          "SELECT task_id FROM service_operations WHERE settle_by<=? LIMIT 50",
        )
        .all(now)) {
        const task = String(r.task_id),
          row = store.task(task);
        store.transaction(() => {
          const result = {
            status: "UNKNOWN",
            service_result: "unknown",
            audit_complete: false,
            active: null,
            sub: null,
            verified: null,
            started_at: null,
            finished_at: now,
          };
          db.prepare(
            "UPDATE tasks SET status='UNKNOWN',result_json=?,updated_at=?,dispatch_state='expired_unconfirmed' WHERE id=?",
          ).run(canonical(result), now, task);
          db.prepare(
            "UPDATE service_operations SET settle_by=NULL,verification_json=? WHERE task_id=?",
          ).run(
            canonical({
              status: "unverified",
              reason: "unknown",
              attempts: [],
            }),
            task,
          );
          store.audit("service.unconfirmed", row.actor_id, row.device_id, task);
        });
        origins.delete(task);
        deliveries.delete(task);
      }
    },
  };
}
