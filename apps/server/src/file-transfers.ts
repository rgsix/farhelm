import { auditContext, type AuditContext } from "./audit-context.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomUUID, createHash, type Hash } from "node:crypto";
import { canonical, digest, fail, hash, integer, keys, str } from "./util.js";
import {
  base,
  type Options,
  type Target,
  type filePolicy,
  relative,
} from "./file-policy.js";
import { block } from "./file-session.js";
import { writeBody } from "./service-policy.js";

export function validateFileOutcome(r: Record<string, any>) {
  keys(r, [
    "file_result",
    "status",
    "started_at",
    "finished_at",
    "audit_complete",
  ]);
  if (
    !["SUCCEEDED", "FAILED", "UNKNOWN", "CANCELLED"].includes(r.status) ||
    r.file_result !== r.status ||
    r.audit_complete !== (r.status !== "UNKNOWN")
  )
    fail(400, "INVALID_FILE_RESULT");
  integer(
    r.finished_at,
    integer(r.started_at, 0, Number.MAX_SAFE_INTEGER),
    Number.MAX_SAFE_INTEGER,
  );
}
type Direction = "upload" | "download";
type Live = {
  context?: AuditContext;
  id: string;
  t: Target;
  dir: Direction;
  at: number;
  offset: number;
  size: number;
  hash: Hash;
  ready: boolean;
  busy: boolean;
  commit: boolean;
  expected?: string;
  last?: { index: number; digest: string; bytes?: Buffer };
};
export function transfers(
  app: FastifyInstance,
  d: Options,
  target: ReturnType<typeof filePolicy>,
) {
  const {
    store,
    store: { db },
  } = d;
  const url = base + "/transfers",
    item = url + "/:transfer",
    chunks = item + "/chunks/:index";
  const live = new Map<string, Live>();
  const select = db.prepare("SELECT * FROM file_transfers WHERE id=?");
  const update = db.prepare(
    "UPDATE file_transfers SET status=?,updated_at=?,digest=coalesce(?,digest) WHERE id=?",
  );
  const unresolved = db.prepare(
    "SELECT f.id FROM file_transfers f JOIN tasks t ON f.id=t.id WHERE f.direction='upload' AND f.updated_at<=? AND t.status IN ('SENT','ACCEPTED','RUNNING') LIMIT 64",
  );
  const changed = (id: string, status: string, sum?: string) =>
    update.run(status, Date.now(), sum ?? null, id);
  function audit(r: Live, status: string, sum?: string) {
    store.audit(
      "file.transfer",
      r.t.user.id,
      r.t.id,
      r.dir === "upload" ? r.id : null,
      {
        transfer: r.id,
        operation: r.dir,
        root_id: r.t.r.id,
        result: status,
        size: r.offset,
        ...(sum ? { sha256: sum } : {}),
      },
    );
  }
  function stop(r: Live, reason: string) {
    if (live.get(r.id) !== r) return;
    live.delete(r.id);
    if (!r.commit) {
      void r.t.session
        .request({ kind: "cancel", transfer: r.id }, () => {})
        .catch(() => {});
    }
    const status = r.commit && r.dir === "upload" ? "unknown" : reason;
    store.transaction(() => {
      changed(r.id, status);
      if (r.context) auditContext.run(r.context, () => audit(r, status));
      else audit(r, status);
    });
  }
  function check(r: Live) {
    if (live.get(r.id) !== r) fail(409, "FILE_EXPIRED");
    r.t.guard();
  }
  function get(req: FastifyRequest, id: string) {
    const row = select.get(id);
    const who = d.access(req);
    if (
      !row ||
      row.device_id !== who.id ||
      row.actor_id !== who.user.id ||
      row.owner !== who.owner
    )
      fail(404, "FILE_EXPIRED");
    const t = target(req, String(row.root_id), row.direction as Direction);
    if (t.r.revision !== row.revision) fail(409, "FILE_CHANGED");
    return row;
  }
  function view(req: FastifyRequest, id: string) {
    const row = get(req, id),
      r = live.get(id);
    return {
      v: 1,
      id,
      direction: row.direction,
      status: row.status,
      size: row.size,
      offset: r?.offset ?? (row.status === "done" ? row.size : 0),
      sha256: row.digest,
    };
  }
  function resolve(req: FastifyRequest) {
    const id = str((req.params as any).transfer, 36, 36);
    get(req, id);
    const r = live.get(id);
    if (!r) fail(409, "FILE_EXPIRED");
    check(r);
    return r;
  }
  app.get(item, async (req) =>
    view(req, str((req.params as any).transfer, 36, 36)),
  );
  app.post(url, async (req) => {
    const b = writeBody(req, [
      "direction",
      "revision",
      "root_id",
      "path",
      "size",
      "sha256",
      "version",
    ]);
    const dir: Direction = b.direction;
    if (!["upload", "download"].includes(dir)) fail(400, "INVALID_BODY");
    const path = relative(b.path, false),
      size = integer(b.size, 0, 512 * block);
    const t = target(req, str(b.root_id, 36, 36), dir);
    const { user, id, session, r: root } = t;
    if (b.revision !== undefined && b.revision !== root.revision)
      fail(409, "FILE_CHANGED");
    const key =
      dir === "upload"
        ? str(req.headers["idempotency-key"], 8, 128)
        : undefined;
    const fingerprint = hash(
      canonical({
        device: id,
        owner: t.owner,
        revision: root.revision,
        body: b,
      }),
    );
    if (key) {
      const old = db
        .prepare("SELECT * FROM idempotency WHERE actor_id=? AND key=?")
        .get(user.id, key);
      if (old) {
        if (old.request_hash !== fingerprint) fail(409, "IDEMPOTENCY_CONFLICT");
        return view(req, String(old.task_id));
      }
    }
    const expected = dir === "upload" ? digest(b.sha256) : digest(b.version);
    const rows = [...live.values()];
    if (
      rows.length >= 16 ||
      rows.filter((x) => x.t.id === id).length >= 2 ||
      rows.filter((x) => x.t.user.id === user.id).length >= 3
    )
      fail(429, "FILE_BUSY");
    d.availableStorage();
    d.rate.check("file-transfer:" + user.id, 90);
    const transfer = randomUUID(),
      now = Date.now();
    const r: Live = {
      context: user.api_token_id ? auditContext.getStore() : undefined,
      id: transfer,
      dir,
      t,
      offset: 0,
      hash: createHash("sha256"),
      at: now,
      size,
      ready: false,
      busy: false,
      commit: false,
      ...(key ? { expected } : {}),
    };
    const msg: Record<string, any> = {
      ...t.host,
      kind: dir,
      path,
      size,
      transfer,
    };
    store.transaction(() => {
      if (key) {
        const pending = {
          task_id: transfer,
          device_id: id,
          actor_id: user.id,
          action: "file.upload",
          created_at: now,
          expires_at: now + 60000,
          target: hash(canonical([root.path, root.anchor, path])),
          size,
          sha256: expected,
        };
        const task = { ...pending, payload_hash: hash(canonical(pending)) };
        db.prepare(
          "INSERT INTO tasks(id,device_id,actor_id,task_json,payload_hash,status,created_at,updated_at,dispatch_state) VALUES(?,?,?,?,?,'SENT',?,?,'attempted')",
        ).run(
          transfer,
          id,
          user.id,
          canonical(task),
          task.payload_hash,
          now,
          now,
        );
        db.prepare(
          "INSERT INTO idempotency(actor_id,key,request_hash,task_id) VALUES(?,?,?,?)",
        ).run(user.id, key, fingerprint, transfer);
        msg.task = task;
      } else msg.version = expected;
      db.prepare(
        "INSERT INTO file_transfers VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        transfer,
        id,
        user.id,
        t.owner,
        root.id,
        root.revision,
        dir,
        size,
        "preparing",
        key ? expected : null,
        now,
        now,
      );
      store.audit("file.transfer", user.id, id, key ? transfer : null, {
        transfer,
        operation: dir,
        root_id: root.id,
        path,
        result: "preparing",
        size,
      });
    });
    live.set(transfer, r);
    try {
      const { data } = await session.request(msg, () => check(r));
      check(r);
      if (data.offset !== 0) fail(409, "FILE_INTEGRITY");
      r.ready = true;
      changed(transfer, "active");
      return view(req, transfer);
    } catch (e) {
      stop(r, "failed");
      throw e;
    }
  });
  for (const method of ["PUT", "GET"] as const)
    app.route({
      method,
      url: chunks,
      ...(method === "PUT"
        ? {
            bodyLimit: block,
            onRequest: async (req: FastifyRequest) => {
              resolve(req);
            },
          }
        : {}),
      async handler(req, reply) {
        const r = resolve(req),
          up = method === "PUT";
        if (!r.ready || r.busy || r.commit || up !== (r.dir === "upload"))
          fail(409, "FILE_BUSY");
        const index = integer(Number((req.params as any).index), 0, 511);
        const offset = index * block,
          len = Math.min(block, r.size - offset);
        if (len <= 0) fail(400, "FILE_OFFSET");
        const bytes = up ? (req.body as Buffer) : undefined;
        if (up && (!Buffer.isBuffer(bytes) || bytes.length !== len))
          fail(400, "FILE_OFFSET");
        const sum = bytes ? hash(bytes) : undefined;
        const result = () =>
          up
            ? { v: 1, offset: r.offset }
            : reply.type("application/octet-stream").send(r.last!.bytes);
        if (r.last?.index === index) {
          if (up && r.last.digest !== sum) fail(409, "FILE_INTEGRITY");
          return result();
        }
        if (offset !== r.offset) fail(409, "FILE_OFFSET");
        r.busy = true;
        try {
          const out = await r.t.session.request(
            {
              kind: "block",
              transfer: r.id,
              index,
              ...(sum ? { digest: sum } : {}),
            },
            () => check(r),
            bytes,
            up ? 0 : len,
          );
          check(r);
          const data = bytes ?? out.bytes;
          if (
            !data ||
            data.length !== len ||
            out.data.sha256 !== hash(data) ||
            out.data.offset !== r.offset + len
          )
            fail(409, "FILE_INTEGRITY");
          r.hash.update(data);
          r.offset += len;
          r.at = Date.now();
          r.last = { index, digest: out.data.sha256, bytes: out.bytes };
          return result();
        } catch (e) {
          stop(r, "failed");
          throw e;
        } finally {
          r.busy = false;
        }
      },
    });
  app.post(item + "/cancel", async (req) => {
    writeBody(req, []);
    const r = resolve(req);
    if (r.commit) fail(409, "FILE_COMMITTING");
    stop(r, "cancelled");
    return view(req, r.id);
  });
  app.post(item + "/commit", async (req) => {
    const b = writeBody(req, ["sha256"]),
      sum = digest(b.sha256);
    const id = str((req.params as any).transfer, 36, 36);
    if (!live.has(id)) return view(req, id);
    const r = resolve(req);
    if (!r.ready || r.busy || r.commit || r.offset !== r.size)
      fail(409, "FILE_OFFSET");
    if (
      r.hash.copy().digest("hex") !== sum ||
      (r.expected && r.expected !== sum)
    ) {
      stop(r, "failed");
      fail(409, "FILE_INTEGRITY");
    }
    d.availableStorage();
    store.transaction(() => {
      audit(r, "committing", sum);
      changed(id, "committing", sum);
    });
    r.commit = true;
    try {
      const { data } = await r.t.session.request(
        { kind: "commit", transfer: id },
        r.t.guard,
      );
      r.t.guard();
      if (data.sha256 !== sum || data.size !== r.size)
        fail(409, "FILE_INTEGRITY");
      if (r.dir === "download")
        store.transaction(() => {
          audit(r, "done", sum);
          changed(id, "done", sum);
        });
      live.delete(id);
      return view(req, id);
    } catch (e) {
      stop(r, "failed");
      throw e;
    }
  });
  // No staged bytes survive a server restart. Allow ordered receipts to settle uploads.
  db.prepare(
    "UPDATE file_transfers SET status=CASE WHEN direction='download' THEN 'failed' ELSE 'unknown' END WHERE status IN ('preparing','active','committing')",
  ).run();
  let last = 0;
  return {
    completed(id: string, status: string) {
      changed(id, status === "SUCCEEDED" ? "done" : status.toLowerCase());
      live.delete(id);
    },
    tick(now: number) {
      if (now - last < 1000) return;
      last = now;
      for (const r of live.values()) {
        try {
          check(r);
          if (now - r.at < 60000) continue;
        } catch {}
        stop(r, "failed");
      }
      for (const x of unresolved.all(now - 70000)) {
        const id = String(x.id);
        if (live.has(id)) continue;
        const row = store.task(id);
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
          if (select.get(id)?.status === "committing") changed(id, "unknown");
          store.audit("file.transfer", row.actor_id, row.device_id, id, {
            transfer: id,
            operation: "upload",
            result: "unknown",
          });
        });
      }
    },
  };
}
