import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  canonical,
  fail,
  hash,
  integer,
  keys,
  object,
  str,
  token,
  version,
  type RateLimiter,
} from "./util.js";
import { hasPermission } from "./permissions.js";
import type { User } from "./types.js";
import type { Store } from "./store.js";
import {
  processQuery,
  processRef,
  type ProcessSession,
  type ProcessRow,
} from "./processes.js";

type Signal = "Term" | "Kill";
type Channel = {
  session: ProcessSession;
  send: (type: string, body: unknown) => boolean;
};
type Pin = {
  task_id: string;
  actor_id: string;
  device_id: string;
  session: ProcessSession;
  row: ProcessRow;
  signal: Signal;
  expires: number;
  owner: string;
  previous?: string;
};
type Options = {
  store: Store;
  rate: RateLimiter;
  authorize(req: FastifyRequest): { user: User; id: string; owner: string };
  online(id: string): Channel;
  availableStorage(): void;
};
function signal(value: unknown): Signal {
  if (value !== "Term" && value !== "Kill") fail(400, "INVALID_PROCESS_SIGNAL");
  return value;
}
export function validateOutcome(payload: Record<string, unknown>) {
  keys(payload, [
    "status",
    "outcome",
    "audit_complete",
    "started_at",
    "finished_at",
  ]);
  const result = str(payload.outcome, 1, 12);
  if (
    !["unknown", "not_sent", "running", "exited"].includes(result) ||
    payload.status !==
      (result === "unknown"
        ? "UNKNOWN"
        : result === "exited"
          ? "SUCCEEDED"
          : "FAILED") ||
    payload.audit_complete !== (result !== "unknown")
  )
    fail(400, "INVALID_PROCESS_OUTCOME");
  const start = integer(payload.started_at, 0, Number.MAX_SAFE_INTEGER);
  integer(payload.finished_at, start, Number.MAX_SAFE_INTEGER);
}
export function registerProcessControl(app: FastifyInstance, d: Options) {
  const db = d.store.db,
    store = d.store;
  const pins = new Map<string, Pin>();
  const deliveries = new Map<string, () => boolean>();
  const path = "/api/v1/devices/:id/processes/:ref";
  function actor(req: FastifyRequest, kind: Signal) {
    const auth = d.authorize(req);
    if (
      auth.user.api_token_id ||
      !hasPermission(auth.user, "processes.terminate") ||
      (kind === "Kill" &&
        !hasPermission(auth.user, "processes.force_terminate"))
    )
      fail(403, "PERMISSION_DENIED");
    return { ...auth, target: processRef((req.params as any).ref) };
  }
  function status(id: string, target: string, user: User, taskId: string) {
    const row = store.task(taskId),
      task = JSON.parse(row.task_json);
    if (
      row.actor_id !== user.id ||
      row.device_id !== id ||
      task.action !== "process.signal" ||
      task.target !== target
    )
      fail(404, "TASK_NOT_FOUND");
    if (
      task.signal === "Kill" &&
      !hasPermission(user, "processes.force_terminate")
    )
      fail(403, "PERMISSION_DENIED");
    return {
      v: 1,
      task_id: taskId,
      signal: task.signal,
      status: row.status,
      result: row.result_json ? JSON.parse(row.result_json) : null,
    };
  }
  function idle(id: string) {
    if (db.prepare("SELECT 1 FROM process_pending WHERE device_id=?").get(id))
      fail(409, "PROCESS_BUSY");
  }
  function forceProof(
    id: string,
    target: string,
    user: User,
    previous?: string,
  ) {
    if (!previous) fail(409, "PROCESS_TERM_REQUIRED");
    const proof = status(id, target, user, previous);
    if (
      proof.signal !== "Term" ||
      proof.result?.outcome !== "running" ||
      Date.now() - store.task(previous).updated_at > 300000
    )
      fail(409, "PROCESS_TERM_REQUIRED");
  }
  app.get(path + "/operations/:task", async (req, reply) => {
    const { id, user, target } = actor(req, "Term");
    reply.header("cache-control", "no-store");
    return status(id, target, user, str((req.params as any).task, 36, 36));
  });
  app.post(path + "/prepare", async (req, reply) => {
    const b = object(req.body);
    keys(b, ["v", "signal", "previous"]);
    version(b);
    const kind = signal(b.signal);
    const { user, id, target, owner } = actor(req, kind);
    const previous = kind === "Kill" ? str(b.previous, 36, 36) : undefined;
    d.rate.check("prepare-process:" + user.id, 30);
    if (kind === "Kill") forceProof(id, target, user, previous);
    idle(id);
    if (pins.size >= 512) fail(429, "PROCESS_BUSY");
    const { session, send } = d.online(id);
    const page = await session.read(processQuery({}, target), send);
    const row = page.items[0];
    if (
      !row ||
      row.blocked ||
      !row.uid ||
      row.pid < 2 ||
      row.state === "Z" ||
      row.service
    )
      fail(409, "PROCESS_PROTECTED");
    const task_id = randomUUID(),
      expires = Date.now() + 15000;
    const valid = () =>
      actor(req, kind).owner === owner &&
      d.online(id).session === session &&
      Date.now() < expires;
    if (!valid()) fail(409, "PROCESS_CONFIRMATION_EXPIRED");
    const ready = await session.request(
      "agent.processes.prepare",
      { task_id, actor_id: user.id, target, pid: row.pid, signal: kind },
      (value) => {
        const data = object(value);
        keys(data, ["ready"]);
        return data.ready === true;
      },
      send,
    );
    if (!ready || !valid()) fail(409, "PROCESS_TARGET_CHANGED");
    for (const [key, p] of pins)
      if (
        p.session === session &&
        p.actor_id === user.id &&
        p.row.ref === target
      )
        pins.delete(key);
    const confirmation = token();
    pins.set(hash(confirmation), {
      task_id,
      actor_id: user.id,
      device_id: id,
      session,
      row,
      signal: kind,
      expires,
      owner,
      previous,
    });
    reply.header("cache-control", "no-store");
    return {
      v: 1,
      confirmation,
      expires_at: expires,
      remaining_ms: Math.max(0, expires - Date.now()),
      row,
      task_id,
      signal: kind,
    };
  });
  app.post(path + "/terminate", async (req, reply) => {
    const b = object(req.body);
    keys(b, ["v", "confirmation", "signal", "reason", "confirm_pid"]);
    version(b);
    const kind = signal(b.signal);
    const { id, user, target, owner } = actor(req, kind);
    const key = str(req.headers["idempotency-key"], 1, 128);
    const reason = str(b.reason, 1, 240).trim();
    if (!reason || /[\x00-\x1f\x7f]/u.test(reason))
      fail(400, "INVALID_PROCESS_REASON");
    const secret = hash(str(b.confirmation, 43, 43));
    const confirm = kind === "Kill" ? integer(b.confirm_pid, 2, 4194304) : null;
    const requestHash = hash(
      canonical({
        action: "process.signal",
        id,
        target,
        secret,
        kind,
        reason,
        confirm,
      }),
    );
    reply.header("cache-control", "no-store");
    const replay = db
      .prepare("SELECT * FROM idempotency WHERE actor_id=? AND key=?")
      .get(user.id, key);
    if (replay) {
      if (replay.request_hash !== requestHash)
        fail(409, "IDEMPOTENCY_CONFLICT");
      return status(id, target, user, String(replay.task_id));
    }
    const p = pins.get(secret),
      channel = d.online(id);
    if (
      !p ||
      p.session !== channel.session ||
      p.device_id !== id ||
      p.owner !== owner ||
      p.actor_id !== user.id ||
      p.row.ref !== target ||
      p.signal !== kind ||
      Date.now() >= p.expires
    )
      fail(409, "PROCESS_CONFIRMATION_EXPIRED");
    if (kind === "Kill") {
      if (confirm !== p.row.pid) fail(400, "PROCESS_PID_MISMATCH");
      forceProof(id, target, user, p.previous);
    }
    d.availableStorage();
    idle(id);
    const created_at = Date.now();
    const immutable = {
      task_id: p.task_id,
      device_id: id,
      actor_id: user.id,
      action: "process.signal",
      target,
      pid: p.row.pid,
      signal: kind,
      created_at,
      expires_at: p.expires,
    };
    const task = { ...immutable, payload_hash: hash(canonical(immutable)) };
    store.transaction(() => {
      if (Date.now() >= p.expires) fail(409, "PROCESS_CONFIRMATION_EXPIRED");
      db.prepare(
        "INSERT INTO tasks(id,device_id,actor_id,task_json,payload_hash,status,created_at,updated_at,dispatch_state) VALUES(?,?,?,?,?,'SENT',?,?,'attempted')",
      ).run(
        p.task_id,
        id,
        user.id,
        canonical(task),
        task.payload_hash,
        created_at,
        created_at,
      );
      db.prepare(
        "INSERT INTO process_pending(task_id,device_id,settle_by) VALUES(?,?,?)",
      ).run(p.task_id, id, p.expires + 8000);
      db.prepare(
        "INSERT INTO idempotency(actor_id,key,request_hash,task_id) VALUES(?,?,?,?)",
      ).run(user.id, key, requestHash, p.task_id);
      store.audit("process.signal_requested", user.id, id, p.task_id, {
        target,
        pid: p.row.pid,
        signal: kind,
        reason,
        name: p.row.name,
        uid: p.row.uid,
        started_at: p.row.started_at,
        payload_hash: task.payload_hash,
      });
    });
    for (const [key, pin] of pins)
      if (pin.session === p.session && pin.row.ref === target) pins.delete(key);
    // Retry identical bytes only until acceptance, on this live socket and grant.
    const deliver = () => {
      if (Date.now() >= p.expires || store.task(p.task_id).status !== "SENT")
        return false;
      try {
        if (
          actor(req, kind).owner !== owner ||
          d.online(id).session !== p.session
        )
          return false;
        return channel.send("task.assign", task);
      } catch {
        return false;
      }
    };
    if (deliver()) deliveries.set(p.task_id, deliver);
    return status(id, target, user, p.task_id);
  });
  return {
    tick(now: number) {
      for (const [key, p] of pins) if (now >= p.expires) pins.delete(key);
      for (const [id, deliver] of deliveries)
        if (!deliver()) deliveries.delete(id);
      for (const row of db
        .prepare("SELECT * FROM process_pending WHERE settle_by<=? LIMIT 50")
        .all(now)) {
        const id = String(row.task_id);
        store.transaction(() => {
          const task = store.task(id);
          const result = {
            status: "UNKNOWN",
            outcome: "unknown",
            audit_complete: false,
            started_at: null,
            finished_at: now,
          };
          db.prepare(
            "UPDATE tasks SET status='UNKNOWN',result_json=?,updated_at=?,dispatch_state='expired_unconfirmed' WHERE id=?",
          ).run(canonical(result), now, id);
          db.prepare("DELETE FROM process_pending WHERE task_id=?").run(id);
          store.audit("process.unconfirmed", task.actor_id, task.device_id, id);
        });
      }
    },
    close(session: ProcessSession) {
      for (const [key, p] of pins) if (p.session === session) pins.delete(key);
    },
  };
}
