import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { fail, integer, keys, object, str } from "./util.js";
import {
  servicePath,
  target,
  type ServiceOptions,
  type ServicePolicy,
} from "./service-policy.js";
import type { ServiceSession } from "./service-session.js";

type Window = {
  from: number;
  to: number;
  priority: number;
  boot: boolean;
  invocation: string | null;
};
type Cursor = {
  unit: string;
  owner: string;
  revision: number;
  expires: number;
  forward: boolean;
  raw: string | null;
  range: Window;
};
export function logRange(q: Record<string, unknown>, now: number): Window {
  const millis = (v: unknown) => integer(Number(str(v, 1, 15)), 0, now + 60000);
  const mode = str(q.range ?? "15m", 1, 10),
    priority = str(q.priority ?? "7", 1, 1);
  if (
    !["5m", "15m", "1h", "6h", "24h", "boot", "instance", "custom"].includes(
      mode,
    ) ||
    !/^[0-7]$/.test(priority)
  )
    fail(400, "INVALID_LOG_RANGE");
  if (mode !== "custom" && (q.from !== undefined || q.to !== undefined))
    fail(400, "INVALID_LOG_RANGE");
  const to = mode === "custom" ? millis(q.to) : now;
  const from =
    mode === "custom"
      ? millis(q.from)
      : to -
        ({ "5m": 5, "15m": 15, "1h": 60, "6h": 360 }[mode] ?? 1440) * 60000;
  if (from >= to || to - from > 86400000) fail(400, "INVALID_LOG_RANGE");
  return {
    from,
    to,
    priority: +priority,
    boot: mode === "boot",
    invocation: null,
  };
}
export function logText(raw: unknown) {
  const s = str(raw, 0, 4096);
  if (Buffer.byteLength(s) > 4096) fail(409, "SERVICE_OUTPUT_LIMIT");
  return /password|passwd|authorization|bearer\s|token|secret|api[-_]?key|cookie|private key|:\/\//i.test(
    s,
  )
    ? "[redacted]"
    : s.replace(
        /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu,
        "",
      );
}
export function logPage(page: Record<string, unknown>, range: Window) {
  keys(page, ["entries", "first", "last", "more"]);
  if (
    !Array.isArray(page.entries) ||
    page.entries.length > 100 ||
    Buffer.byteLength(JSON.stringify(page.entries)) > 32770 ||
    typeof page.more !== "boolean"
  )
    fail(409, "INVALID_SERVICE_DATA");
  const entries = page.entries.map((raw) => {
    const r = object(raw);
    keys(r, ["at", "text", "priority", "pid", "id", "truncated"]);
    if (
      typeof r.truncated !== "boolean" ||
      !/^[0-9a-f]{64}$/.test(str(r.id, 64, 64))
    )
      fail(409, "INVALID_SERVICE_DATA");
    return {
      id: String(r.id),
      at: integer(r.at, range.from, range.to),
      pid: r.pid === null ? null : integer(r.pid, 0, 4294967295),
      text: logText(r.text),
      priority: integer(r.priority, 0, range.priority),
      truncated: r.truncated,
    };
  });
  const raw = (s: unknown) => (entries.length ? str(s, 1, 512) : null);
  if (
    new Set(entries.map((e) => e.id)).size !== entries.length ||
    (!entries.length && page.more)
  )
    fail(409, "INVALID_SERVICE_DATA");
  return {
    entries,
    more: page.more,
    first: raw(page.first),
    last: raw(page.last),
  };
}
export function registerLogs(
  app: FastifyInstance,
  d: ServiceOptions,
  p: ServicePolicy,
  ssh: (id: string, key: string) => import("./ssh-services.js").SshServices,
) {
  const bySession = new WeakMap<ServiceSession, Map<string, Cursor>>(),
    counts = new Map<string, number>();
  function authorize(req: FastifyRequest, unit: string) {
    const ctx = d.access(req),
      policy = p.effective(ctx.user, ctx.id)(unit);
    if (!policy.actions.has("logs")) {
      d.store.audit("service.logs", ctx.user.id, ctx.id, null, {
        operation: "denied",
        unit,
      });
      fail(403, "SERVICE_LOG_DENIED");
    }
    const remote = ctx.sshKey ? ssh(ctx.id, ctx.sshKey) : undefined,
      session = remote ?? d.session(ctx.id);
    if (!session.logs) fail(409, "SERVICE_LOG_UNAVAILABLE");
    return { ...ctx, revision: policy.revision, session, remote };
  }
  app.get(servicePath + "/:unit/logs", async (req, reply) => {
    const unit = target(req);
    d.rate.check("service-logs:" + d.access(req).user.id, 90);
    const { id, user, owner, session, revision, remote } = authorize(req, unit),
      now = Date.now(),
      q = object(req.query);
    if ((counts.get(id) ?? 0) >= 4) fail(429, "SERVICE_BUSY");
    keys(
      q,
      q.cursor === undefined ? ["range", "priority", "from", "to"] : ["cursor"],
    );
    if (remote && (q.cursor !== undefined || (q.range ?? "15m") !== "15m"))
      fail(400, "INVALID_LOG_RANGE");
    const cursors = bySession.get(session) ?? new Map<string, Cursor>();
    bySession.set(session, cursors);
    for (const [k, c] of cursors) if (c.expires <= now) cursors.delete(k);
    let cursor: Cursor | undefined;
    if (q.cursor !== undefined) {
      cursor = cursors.get(str(q.cursor, 36, 36));
      if (
        !cursor ||
        cursor.owner !== owner ||
        cursor.unit !== unit ||
        cursor.revision !== revision
      )
        fail(409, "SERVICE_CURSOR_EXPIRED");
    }
    const forward = cursor?.forward ?? false;
    const range = cursor ? { ...cursor.range } : logRange(q, now);
    if (forward) {
      range.to = now;
      range.from = Math.max(range.from, now - 86400000);
    }
    const audit = (result: string, count: number) =>
      d.store.audit("service.logs", user.id, id, null, {
        unit,
        operation: forward ? "follow" : "history",
        from: range.from,
        to: range.to,
        priority: range.priority,
        result,
        count,
      });
    counts.set(id, (counts.get(id) ?? 0) + 1);
    try {
      if (q.range === "instance") {
        range.invocation = (await session.detail(unit)).invocation;
        if (!range.invocation) fail(409, "SERVICE_CURSOR_EXPIRED");
      }
      const check = () => {
        const current = authorize(req, unit);
        if (
          current.session !== session ||
          current.owner !== owner ||
          current.revision !== revision
        )
          fail(409, "SERVICE_CHANGED");
      };
      check();
      const page = remote
        ? await remote.recent(unit, range.priority, range.from, range.to)
        : logPage(
            await session.request({
              kind: "logs",
              params: { unit, ...range, cursor: cursor?.raw ?? null, forward },
            }),
            range,
          );
      check();
      const pin = (raw: string | null, direction: boolean) => {
        if (cursors.size >= 2048) cursors.delete(cursors.keys().next().value!);
        const key = randomUUID();
        cursors.set(key, {
          unit,
          owner,
          revision,
          expires: Date.now() + 16 * 60000,
          raw,
          range: { ...range },
          forward: direction,
        });
        return key;
      };
      audit("ok", page.entries.length);
      reply.header("cache-control", "no-store");
      return {
        v: 1,
        device_id: id,
        unit,
        entries: page.entries,
        more: page.more,
        previous: !forward && page.more ? pin(page.first, false) : null,
        next: remote ? null : pin(page.last ?? cursor?.raw ?? null, true),
      };
    } catch (e) {
      audit("failed", 0);
      throw e;
    } finally {
      const n = (counts.get(id) ?? 1) - 1;
      if (n) counts.set(id, n);
      else counts.delete(id);
    }
  });
}
