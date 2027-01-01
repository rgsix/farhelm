import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import {
  canView,
  templates,
  spec,
  parseRule,
  precedence,
  textField,
  type Rule,
} from "./alert-rules.js";
import { DAY, mutedSql, type Incident } from "./alert-store.js";
import type { AlertSources } from "./alert-sources.js";
import { hasPermission, type Permission } from "./permissions.js";
import { API_TOKEN_OWNER_ROLE, type User } from "./types.js";
import {
  fail,
  integer,
  keys,
  object,
  str,
  version,
  type RateLimiter,
} from "./util.js";

const root = "/api/v1",
  path = root + "/alerts";
const missing = (): never => fail(404, "ALERT_NOT_FOUND");
const deny = (): never => fail(403, "PERMISSION_DENIED");
const conflict = (): never => fail(409, "ALERT_CHANGED");
const number = (
  val: unknown,
  min: number,
  max: number,
  defaultValue: number,
) =>
  val === undefined
    ? defaultValue
    : typeof val === "string" && /^\d{1,16}$/.test(val)
      ? integer(Number(val), min, max)
      : fail(400, "INVALID_ALERT_QUERY");
const visible = (u: User, d: string) =>
  u.device_scope === "*" || u.device_scope.includes(d);
const permittedKinds = (u: User) =>
  Object.keys(templates).filter((k) => canView(u, k));
function filter(u: User) {
  return {
    sql: "d.revoked_at IS NULL AND (?=1 OR d.id IN (SELECT value FROM json_each(?))) AND a.kind IN (SELECT value FROM json_each(?))",
    args: [
      Number(u.device_scope === "*"),
      JSON.stringify(u.device_scope),
      JSON.stringify(permittedKinds(u)),
    ],
  };
}
// Scope and kind grants are evaluated on every read, even for personal counts.
function activityFilter(user: User) {
  const { args } = filter(user);
  return {
    sql: "x.device_id IN (SELECT id FROM devices WHERE revoked_at IS NULL AND (?=1 OR id IN (SELECT value FROM json_each(?)))) AND x.kind IN (SELECT value FROM json_each(?))",
    args,
  };
}
const joined = " alerts a JOIN devices d ON a.device_id=d.id ";
function payload(req: FastifyRequest, fields: string[]) {
  const b = object(req.body);
  version(b);
  keys(b, ["v", ...fields]);
  return b;
}
function routeId(req: FastifyRequest) {
  return str(object(req.params).id, 1, 128);
}
export function registerAlertApi(
  app: FastifyInstance,
  sources: AlertSources,
  deps: {
    access: (req: FastifyRequest) => User;
    rate: RateLimiter;
    storage: () => void;
  },
) {
  const engine = sources.engine,
    { store, db } = engine;
  function activityScope(u: User) {
    // Activity comes from events with a cascading FK chain to devices.
    // Recheck revocation and kind grants for every request. Any revoked or
    // scoped fleet keeps the explicit visible-device predicate.
    if (
      u.device_scope === "*" &&
      !db
        .prepare("SELECT 1 FROM devices WHERE revoked_at IS NOT NULL LIMIT 1")
        .get()
    ) {
      return {
        sql: "x.kind IN (SELECT value FROM json_each(?))",
        args: [JSON.stringify(permittedKinds(u))],
        global: true,
      };
    }
    return { ...activityFilter(u), global: false };
  }
  function auth(
    req: FastifyRequest,
    reply: FastifyReply,
    permission: Permission = "alerts.read",
    web = false,
  ) {
    const user = deps.access(req);
    if (
      !hasPermission(user, "devices.read") ||
      !hasPermission(user, "alerts.read") ||
      !hasPermission(user, permission) ||
      (web && user.api_token_id)
    )
      deny();
    reply.header("Cache-Control", "no-store");
    deps.rate.check("alerts:" + user.id, 240);
    if (req.method !== "GET") {
      deps.storage();
      keys(object(req.query), []);
      deps.rate.check("alert-write:" + user.id, 60);
    }
    return user;
  }
  function one(user: User, id: string) {
    const { sql, args } = filter(user);
    const row = db
      .prepare(
        "SELECT a.*,d.name AS device_name FROM " +
          joined +
          " WHERE a.id=? AND " +
          sql,
      )
      .get(id, ...args);
    if (!row && user.api_token_id) deny();
    if (!row) missing();
    return row as unknown as Incident;
  }
  function audit(
    user: User,
    action: string,
    id: string,
    device: string | null = null,
  ) {
    store.audit("alert.action", user.id, device, null, {
      operation: action,
      reference: id,
    });
  }
  function list(req: FastifyRequest, reply: FastifyReply, device?: string) {
    const u = auth(req, reply),
      q = object(req.query),
      now = Date.now();
    keys(q, [
      "history",
      "device",
      "group",
      "kind",
      "severity",
      "ack",
      "muted",
      "fresh",
      "q",
      "page",
      "limit",
      "range",
      "duration",
      "disposition",
      "event",
      "from",
      "to",
    ]);
    const page = number(q.page, 1, 1000000, 1),
      limit = number(q.limit, 1, 100, 20),
      history = number(q.history, 0, 1, 0);
    const { sql, args } = filter(u);
    let where = sql;
    if (q.event !== undefined || q.from !== undefined || q.to !== undefined) {
      if (q.event !== "opened" && q.event !== "recovered")
        fail(400, "INVALID_ALERT_QUERY");
      const from = number(q.from, 1, Number.MAX_SAFE_INTEGER, 0),
        to = number(q.to, 1, Number.MAX_SAFE_INTEGER, 0);
      if (!from || from >= to) fail(400, "INVALID_ALERT_QUERY");
      const time = q.event === "opened" ? "a.opened_at" : "a.closed_at";
      if (q.event === "recovered") where += " AND a.disposition='recovered'";
      where += " AND " + time + ">=? AND " + time + "<?";
      args.push(from, to);
    } else
      where += history
        ? " AND a.closed_at IS NOT NULL"
        : " AND a.closed_at IS NULL";
    if (
      u.api_token_id &&
      (device || q.device) &&
      !visible(u, device ?? str(q.device, 1, 128))
    )
      deny();
    if (
      device &&
      (!visible(u, device) ||
        !db
          .prepare("SELECT 1 FROM devices WHERE id=? AND revoked_at IS NULL")
          .get(device))
    )
      missing();
    if (device || q.device) {
      where += " AND d.id=?";
      args.push(device ?? str(q.device, 1, 128));
    }
    if (q.group) {
      where +=
        " AND d.id IN (SELECT device_id FROM device_group_members WHERE group_id=?)";
      args.push(str(q.group, 1, 128));
    }
    for (const field of ["kind", "severity", "disposition"]) {
      if (q[field]) {
        where += " AND a." + field + "=?";
        args.push(str(q[field], 1, 40));
      }
    }
    if (q.ack !== undefined)
      where += number(q.ack, 0, 1, 0)
        ? " AND a.ack_at IS NOT NULL"
        : " AND a.ack_at IS NULL";
    if (q.muted !== undefined)
      where += number(q.muted, 0, 1, 0)
        ? " AND " + mutedSql
        : " AND NOT " + mutedSql;
    if (q.q) {
      where +=
        " AND instr(lower(d.name||' '||a.label||' '||json_extract(a.rule_json,'$.name')||' '||a.reason),?)>0";
      args.push(textField(q.q, 100, true).toLowerCase());
    }
    if (q.range) {
      const days = (
        { "24h": 1, "7d": 7, "30d": 30, "90d": 90 } as Record<string, number>
      )[str(q.range, 2, 3)];
      if (typeof days !== "number") fail(400, "INVALID_ALERT_QUERY");
      where += history ? " AND a.closed_at>=?" : " AND a.opened_at>=?";
      args.push(now - days * DAY);
    }
    if (q.duration) {
      where += " AND COALESCE(a.closed_at,?)-a.first_at>=?";
      args.push(now, number(q.duration, 0, 31536000, 0) * 1000);
    }
    const order = history
      ? "a.closed_at DESC,a.id"
      : "a.severity='critical' DESC,a.ack_at IS NULL DESC,a.opened_at DESC,a.id";
    const fresh = number(q.fresh, 0, 1, -1);
    // Filter live observations before pagination, keeping authorization in both queries.
    if (fresh !== -1 && !history) {
      where +=
        " AND a.id " +
        (fresh ? "IN" : "NOT IN") +
        " (SELECT value FROM json_each(?))";
      args.push(JSON.stringify(engine.freshIds(now)));
    }
    const bind = where.includes("$now") ? [{ $now: now }] : [];
    const base = " FROM " + joined + " WHERE " + where;
    const offset = (page - 1) * limit;
    const rows = db
      .prepare(
        "SELECT a.*,d.name AS device_name," +
          mutedSql +
          " AS quiet" +
          base +
          " ORDER BY " +
          order +
          " LIMIT ? OFFSET ?",
      )
      .all({ $now: now }, ...args, limit, offset);
    const items = rows.map(({ quiet, ...row }) =>
      engine.project(row as unknown as Incident, now, !!quiet),
    );
    const total = Number(
      (bind.length
        ? db.prepare("SELECT count(*) n" + base).get({ $now: now }, ...args)
        : db.prepare("SELECT count(*) n" + base).get(...args)
      )?.n,
    );
    return {
      v: 1,
      page,
      limit,
      total,
      items,
      degraded: engine.degraded,
    };
  }
  app.get(path, (req, reply) => list(req, reply));
  app.get(root + "/devices/:id/alerts", (req, reply) =>
    list(req, reply, routeId(req)),
  );
  app.get(path + "/overview", (req, reply) => {
    const u = auth(req, reply),
      q = object(req.query),
      { sql, args } = filter(u);
    keys(q, ["range", "offset"]);
    const days = q.range === "7d" ? 7 : q.range === "30d" ? 30 : 1;
    if (q.range !== undefined && !["24h", "7d", "30d"].includes(q.range))
      fail(400, "INVALID_ALERT_QUERY");
    const now = Date.now(),
      step = days === 1 ? 3600000 : DAY,
      from = now - days * DAY;
    const offset =
      q.offset === undefined
        ? 0
        : integer(Number(str(q.offset, 1, 5)), -840, 840) * 60000;
    const today = Math.floor((now - offset) / DAY) * DAY + offset;
    const base = " FROM " + joined + " WHERE " + sql;
    const current = base + " AND a.closed_at IS NULL";
    const stats = db
      .prepare(
        "SELECT COUNT(*) AS active,COUNT(DISTINCT a.device_id) AS devices,COUNT(*) FILTER(WHERE a.severity='critical') AS critical,COUNT(*) FILTER(WHERE a.ack_at IS NULL) AS unacknowledged" +
          current,
      )
      .get(...args);
    const recovered = Number(
      db
        .prepare(
          "SELECT count(*) n" +
            base +
            " AND disposition='recovered' AND closed_at>=?",
        )
        .get(...args, today)?.n,
    );
    const activity = activityScope(u);
    const events =
      " FROM alert_activity x WHERE " + activity.sql + " AND x.at>=?";
    const buckets = Array.from({ length: days === 1 ? 24 : days }, (_, i) => ({
      at: from + i * step,
      opened: 0,
      recovered: 0,
    }));
    if (activity.global) {
      const count = db.prepare(
        "SELECT count(*) n" +
          events +
          " AND x.event IN ('opened','recovered') AND x.event=? AND x.at<?",
      );
      // Sum whole hours once, then count only the two partial edges of
      // each rolling day from the unchanged event timestamps.
      const hour = 3600000;
      const whole = db.prepare(
        "SELECT SUM(x.events) n FROM alert_activity_hours x WHERE " +
          activity.sql +
          " AND x.hour>=? AND x.hour<? AND x.event=?",
      );
      for (const bucket of buckets) {
        const start = bucket.at,
          end = start + step;
        const first = Math.ceil(start / hour),
          last = Math.floor(end / hour);
        for (const event of ["opened", "recovered"] as const) {
          const exact = (l: number, h: number) =>
            l < h ? Number(count.get(...activity.args, l, event, h)?.n) : 0;
          bucket[event] =
            first >= last
              ? exact(start, end)
              : exact(start, first * hour) +
                Number(
                  whole.get(...activity.args, first, last, event)?.n ?? 0,
                ) +
                exact(last * hour, end);
        }
      }
    } else
      for (const p of db
        .prepare(
          "SELECT CAST((x.at-?)/? AS INTEGER) i,x.event,COUNT(*) n" +
            events +
            " AND x.event IN ('opened','recovered') GROUP BY i,x.event",
        )
        .all(from, step, ...activity.args, from)) {
        const bucket = buckets[Math.min(buckets.length - 1, Number(p.i))];
        if (bucket) bucket[p.event as "opened" | "recovered"] = Number(p.n);
      }
    const kinds = db
      .prepare(
        "SELECT a.kind,COUNT(*) n" +
          current +
          " GROUP BY a.kind ORDER BY n DESC",
      )
      .all(...args);
    const devices = db
      .prepare(
        "SELECT a.device_id,d.name,COUNT(*) n" +
          current +
          " GROUP BY a.device_id ORDER BY n DESC,d.name LIMIT 8",
      )
      .all(...args);
    const recent = db
      .prepare(
        "SELECT e.id,e.alert_id,e.at,e.event,e.severity,a.kind,a.label,d.name device_name FROM alert_events e JOIN alerts a ON e.alert_id=a.id JOIN devices d ON a.device_id=d.id WHERE e.id IN (SELECT x.id" +
          events +
          " ORDER BY x.id DESC LIMIT 10) ORDER BY e.id DESC",
      )
      .all(...activity.args, from);
    return {
      v: 1,
      ...stats,
      recovered,
      kinds,
      devicesList: devices,
      buckets,
      recent,
      degraded: engine.degraded,
    };
  });
  for (const sub of ["", "/events"])
    app.get(path + "/:id" + sub, (req, reply) => {
      const u = auth(req, reply),
        row = one(u, routeId(req)),
        q = object(req.query);
      keys(q, ["before"]);
      const before = number(
        q.before,
        1,
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
      );
      const events = db
        .prepare(
          "SELECT id,at,event,actor,note,severity,value FROM alert_events WHERE alert_id=? AND id<? ORDER BY id DESC LIMIT 100",
        )
        .all(row.id, before);
      return { v: 1, alert: engine.project(row, Date.now()), events };
    });
  const inbox = root + "/notifications";
  app.get(inbox, (req, reply) => {
    const u = auth(req, reply, "alerts.read", true),
      q = object(req.query),
      { sql, args } = filter(u);
    keys(q, ["after", "before"]);
    const after = number(q.after, 0, Number.MAX_SAFE_INTEGER, 0),
      before = number(
        q.before,
        1,
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
      );
    const source =
      " FROM alert_notifications n JOIN alert_events e ON e.id=n.id JOIN alerts a ON a.id=e.alert_id JOIN devices d ON d.id=a.device_id LEFT JOIN alert_notification_reads r ON r.notification_id=n.id AND r.user_id=? WHERE " +
      sql;
    const activity = activityScope(u);
    const stats = activity.global
      ? db
          .prepare(
            // One reverse index lookup per permitted kind, even when a user's
            // most recent visible notification is far behind the global cursor.
            "SELECT COALESCE(SUM(x.notifications),0) total," +
              "COALESCE((SELECT MAX((SELECT id FROM alert_activity WHERE notified=1 AND kind=k.value ORDER BY id DESC LIMIT 1)) FROM json_each(?) k),0) cursor " +
              "FROM alert_activity_hours x WHERE " +
              activity.sql,
          )
          .get(...activity.args, ...activity.args)!
      : db
          .prepare(
            "SELECT COUNT(*) total,COALESCE(MAX(x.id),0) cursor FROM alert_activity x WHERE x.notified=1 AND " +
              activity.sql,
          )
          .get(...activity.args)!;
    const seen = db
      .prepare(
        "SELECT COUNT(*) n FROM alert_notification_reads r JOIN alert_activity x ON x.id=r.notification_id WHERE r.user_id=? AND x.notified=1 AND " +
          activity.sql,
      )
      .get(u.id, ...activity.args)!;
    const items = db
      .prepare(
        "SELECT n.id,n.at,e.alert_id,e.event,e.severity,a.kind,a.label,json_extract(a.rule_json,'$.name') AS name,d.name device_name,r.user_id IS NOT NULL AS seen" +
          source +
          " AND n.id>? AND n.id<? ORDER BY n.id " +
          (after ? "ASC" : "DESC") +
          " LIMIT 30",
      )
      .all(u.id, ...args, after, before);
    const count = db
      .prepare(
        "SELECT COUNT(*) n FROM " +
          joined +
          " WHERE " +
          sql +
          " AND a.closed_at IS NULL AND a.ack_at IS NULL",
      )
      .get(...args);
    return {
      v: 1,
      unread: Number(stats.total) - Number(seen.n),
      cursor: stats.cursor,
      unacknowledged: count?.n,
      items,
      degraded: engine.degraded,
    };
  });
  app.post(inbox + "/read", (req, reply) => {
    const u = auth(req, reply, "alerts.read", true),
      b = payload(req, ["id", "through"]),
      { sql, args } = filter(u);
    if ((b.id === undefined) === (b.through === undefined))
      fail(400, "INVALID_NOTIFICATION");
    const id = integer(b.id ?? b.through, 1, Number.MAX_SAFE_INTEGER);
    db.prepare(
      "INSERT OR IGNORE INTO alert_notification_reads SELECT ?,n.id FROM alert_notifications n JOIN alert_events e ON e.id=n.id JOIN alerts a ON a.id=e.alert_id JOIN devices d ON d.id=a.device_id WHERE " +
        sql +
        (b.id ? " AND n.id=?" : " AND n.id<=?"),
    ).run(u.id, ...args, id);
    return { v: 1, ok: true };
  });
  function period(b: Record<string, any>, temporary: boolean) {
    const now = Date.now(),
      start =
        b.starts_at === undefined
          ? now
          : integer(b.starts_at, now - 60000, now + 180 * DAY);
    return [
      start,
      integer(
        b.ends_at,
        Math.max(start, now) + 1000,
        start + (temporary ? DAY : 30 * DAY),
      ),
    ] as const;
  }
  function silence(
    u: User,
    scope: string,
    target: string,
    device: string | null,
    kind: string | null,
    times: readonly [number, number],
    reason: string,
  ) {
    const id = randomUUID();
    db.prepare(
      "INSERT INTO alert_silences VALUES(?,?,?,?,?,?,?,?,?,NULL,?)",
    ).run(
      id,
      scope,
      target,
      device,
      kind,
      ...times,
      u.username,
      reason,
      Number(scope === "alert"),
    );
    audit(u, "silence", id, device);
    return id;
  }
  for (const op of ["acknowledge", "comments", "silence"])
    for (const batch of [false, true]) {
      if (batch && op === "comments") continue;
      app.post(path + (batch ? "/batch/" : "/:id/") + op, (req, reply) => {
        const u = auth(req, reply, "alerts.handle"),
          now = Date.now();
        const b = payload(req, [
          batch ? "items" : "revision",
          "note",
          ...(op === "silence" ? ["ends_at"] : []),
        ]);
        const items: unknown[] = batch
          ? b.items
          : [{ id: routeId(req), revision: b.revision }];
        if (!Array.isArray(items) || !items.length || items.length > 100)
          fail(400, "INVALID_ALERT_BATCH");
        const note = textField(b.note ?? "", 500, op === "comments");
        const times = op === "silence" ? period(b, true) : undefined;
        const ids = new Set<string>();
        store.transaction(() => {
          for (const entry of items) {
            const item = object(entry);
            keys(item, ["id", "revision"]);
            const a = one(u, str(item.id, 1, 128));
            if (
              ids.has(a.id) ||
              a.closed_at ||
              a.revision !== item.revision ||
              (op === "acknowledge" && a.ack_at)
            )
              conflict();
            ids.add(a.id);
            if (op === "acknowledge")
              db.prepare("UPDATE alerts SET ack_at=?,ack_by=? WHERE id=?").run(
                now,
                u.username,
                a.id,
              );
            db.prepare("UPDATE alerts SET revision=revision+1 WHERE id=?").run(
              a.id,
            );
            if (times) {
              silence(u, "alert", a.id, a.device_id, a.kind, times, note);
              db.prepare("UPDATE alerts SET muted=1 WHERE id=?").run(a.id);
            } else audit(u, op, a.id, a.device_id);
            engine.event(
              a.id,
              now,
              op === "acknowledge"
                ? "acknowledged"
                : times
                  ? "muted"
                  : "comment",
              false,
              u.username,
              note,
            );
          }
        });
        return { v: 1, ok: true, count: ids.size };
      });
    }
  app.post(path + "/:id/resolve", (req, reply) => {
    const u = auth(req, reply, "alerts.handle"),
      b = payload(req, ["revision", "note"]);
    const a = one(u, routeId(req));
    if (a.closed_at || a.revision !== b.revision) conflict();
    engine.resolve(
      a,
      Date.now(),
      u.username,
      textField(b.note ?? "", 500),
      () => audit(u, "resolve", a.id, a.device_id),
    );
    return { v: 1, ok: true };
  });
  // Global and group policy also requires the owner's interactive admin right.
  const globalAccess = (u: User) =>
    u.api_token_id
      ? u[API_TOKEN_OWNER_ROLE] === "admin" && u.device_scope === "*"
      : u.role === "admin";
  const inaccessible = (u: User): never =>
    u.api_token_id ? deny() : missing();
  const rules = root + "/alert-rules",
    silences = root + "/alert-silences";
  const deviceVisible = (u: User, id: string) =>
    visible(u, id) &&
    !!db
      .prepare("SELECT 1 FROM devices WHERE id=? AND revoked_at IS NULL")
      .get(id);
  const canRule = (u: User, r: Rule) =>
    canView(u, r.kind) &&
    (r.scope === "device" ? deviceVisible(u, r.target) : globalAccess(u));
  function validateRule(u: User, r: Rule) {
    if (!canRule(u, r)) deny();
    if (
      r.scope === "group" &&
      !db.prepare("SELECT 1 FROM device_groups WHERE id=?").get(r.target)
    )
      missing();
    if (spec(r.kind).target === "service" && r.enabled) {
      const names = new Set(
        engine.rules
          .filter(
            (x) =>
              x.id !== r.id &&
              x.target === r.target &&
              spec(x.kind).target === "service" &&
              x.enabled,
          )
          .map((x) => x.subject),
      );
      names.add(r.subject);
      if (names.size > 32) fail(400, "ALERT_SERVICE_LIMIT");
      if (r.kind === "service") {
        const config = db
          .prepare("SELECT checks_json FROM health_configs WHERE device_id=?")
          .get(r.target);
        if (
          config &&
          JSON.parse(String(config.checks_json)).some(
            (c: any) =>
              c.enabled &&
              c.probe.kind === "systemd" &&
              c.probe.unit === r.subject &&
              engine.match(r.target, "health", c.id),
          )
        )
          fail(409, "ALERT_HEALTH_EXISTS");
      }
    }
    for (const other of engine.rules) {
      if (
        other.id === r.id ||
        other.kind !== r.kind ||
        other.subject !== r.subject ||
        precedence(other) !== precedence(r)
      )
        continue;
      if (
        r.target === other.target ||
        (r.scope === "group" &&
          db
            .prepare(
              "SELECT 1 FROM device_group_members a JOIN device_group_members b USING(device_id) WHERE a.group_id=? AND b.group_id=? LIMIT 1",
            )
            .get(r.target, other.target))
      )
        fail(409, "ALERT_RULE_CONFLICT");
    }
  }
  app.get(root + "/alert-options", (req, reply) => {
    const u = auth(req, reply, "alerts.read"),
      mg = hasPermission(u, "alerts.manage");
    const devices = db
      .prepare(
        "SELECT id,name,connection_kind FROM devices WHERE revoked_at IS NULL AND (?=1 OR id IN (SELECT value FROM json_each(?))) ORDER BY name,id",
      )
      .all(Number(u.device_scope === "*"), JSON.stringify(u.device_scope));
    const options = devices.map((d) => {
      const id = String(d.id),
        link = mg ? sources.link(id) : undefined;
      return {
        ...d,
        groups: [...(engine.groups.get(id) ?? [])],
        ...(mg
          ? {
              pending: permittedKinds(u).filter(
                (k) =>
                  d.connection_kind === "agent" &&
                  k !== "offline" &&
                  k !== "flaps" &&
                  (!link ||
                    (spec(k).target === "host" &&
                      spec(k).permission === "metrics.read" &&
                      link.metrics &&
                      link.at === undefined)),
              ),
              available: permittedKinds(u).filter((k) => {
                const t = spec(k);
                if (k === "offline" || k === "flaps")
                  return d.connection_kind === "agent";
                if (t.target === "mount")
                  return d.connection_kind === "ssh" || link?.mounts;
                if (t.target === "service") return link?.services;
                if (t.target === "interface") return link?.interfaces;
                if (k === "health") return link?.health;
                if (k === "partial" || k === "probes") return link?.probes;
                if (k === "retransmits") return link?.stats;
                return link?.metrics;
              }),
            }
          : {}),
      };
    });
    const groups = db
      .prepare("SELECT id,name FROM device_groups ORDER BY name")
      .all()
      .filter(
        (g) =>
          globalAccess(u) ||
          options.some((d) => d.groups.includes(String(g.id))),
      );
    return {
      v: 1,
      devices: options,
      groups,
      templates: Object.fromEntries(
        permittedKinds(u).map((k) => [k, templates[k]]),
      ),
    };
  });
  app.get(rules, (req, reply) => {
    const u = auth(req, reply, "alerts.manage");
    return { v: 1, items: engine.rules.filter((r) => canRule(u, r)) };
  });
  for (const method of ["POST", "PUT", "DELETE"] as const)
    app.route({
      method,
      url: rules + (method === "POST" ? "" : "/:id"),
      handler(req, reply) {
        const u = auth(req, reply, "alerts.manage"),
          deleting = method === "DELETE",
          now = Date.now(),
          b = payload(req, [deleting ? "revision" : "rule"]);
        const old =
          method === "POST"
            ? undefined
            : (engine.rules.find(
                (r) => r.id === routeId(req) && canRule(u, r),
              ) ?? inaccessible(u));
        if (
          deleting &&
          (!old || old.id.startsWith("default-") || b.revision !== old.revision)
        )
          conflict();
        const r = deleting
          ? old!
          : parseRule(b.rule, old?.id ?? randomUUID(), old);
        if (!deleting && u.api_token_id && !canRule(u, r)) deny();
        if (
          old &&
          (old.scope !== r.scope ||
            old.target !== r.target ||
            old.subject !== r.subject)
        )
          fail(400, "ALERT_SCOPE_IMMUTABLE");
        if (!deleting) validateRule(u, r);
        store.transaction(() => {
          if (deleting)
            db.prepare("DELETE FROM alert_rules WHERE id=?").run(r.id);
          else
            db.prepare(
              "INSERT OR REPLACE INTO alert_rules VALUES(?,?,?,?)",
            ).run(r.id, r.revision, JSON.stringify(r), now);
          audit(
            u,
            deleting ? "delete_rule" : old ? "update_rule" : "add_rule",
            r.id,
            r.scope === "device" ? r.target : null,
          );
        });
        engine.reload();
        engine.reconcile(now);
        return { v: 1, ok: true };
      },
    });
  const allowedWindow = (u: User, s: Record<string, unknown>) =>
    hasPermission(u, s.temporary ? "alerts.handle" : "alerts.manage") &&
    (!s.kind || canView(u, String(s.kind))) &&
    (s.device_id ? deviceVisible(u, String(s.device_id)) : globalAccess(u));
  app.get(silences, (req, reply) => {
    const u = auth(req, reply, "alerts.read");
    if (
      !hasPermission(u, "alerts.handle") &&
      !hasPermission(u, "alerts.manage")
    )
      deny();
    const items = db
      .prepare(
        "SELECT * FROM alert_silences WHERE ends_at>? ORDER BY cancelled_at IS NULL DESC,ends_at DESC",
      )
      .all(Date.now() - 90 * DAY)
      .filter((s) => allowedWindow(u, s));
    return { v: 1, items: items.slice(0, 500), total: items.length };
  });
  app.post(silences, (req, reply) => {
    const u = auth(req, reply, "alerts.manage"),
      b = payload(req, ["scope", "target", "starts_at", "ends_at", "reason"]);
    const target =
        b.scope === "all" ? str(b.target ?? "", 0, 0) : str(b.target, 1, 128),
      reason = textField(b.reason ?? "", 200),
      times = period(b, false);
    let device: string | null = null,
      kind: string | null = null;
    if (b.scope === "all") {
      if (!globalAccess(u)) deny();
    } else if (b.scope === "device") {
      if (!deviceVisible(u, target)) inaccessible(u);
      device = target;
    } else if (b.scope === "rule") {
      const rule =
        engine.rules.find((r) => r.id === target && canRule(u, r)) ??
        inaccessible(u);
      device = rule.scope === "device" ? rule.target : null;
      kind = rule.kind;
    } else fail(400, "INVALID_ALERT_SCOPE");
    const id = store.transaction(() =>
      silence(u, b.scope, target, device, kind, times, reason),
    );
    engine.maintenance(Date.now());
    return { v: 1, id };
  });
  app.delete(silences + "/:id", (req, reply) => {
    const u = auth(req, reply, "alerts.read"),
      id = routeId(req);
    payload(req, []);
    const s = db.prepare("SELECT * FROM alert_silences WHERE id=?").get(id);
    if (!s || !allowedWindow(u, s)) return inaccessible(u);
    const now = Date.now();
    if (s.cancelled_at || Number(s.ends_at) <= now) conflict();
    store.transaction(() => {
      db.prepare("UPDATE alert_silences SET cancelled_at=? WHERE id=?").run(
        now,
        id,
      );
      audit(u, "cancel_silence", id, s.device_id ? String(s.device_id) : null);
    });
    engine.maintenance(now);
    return { v: 1, ok: true };
  });
}
