import { randomUUID } from "node:crypto";
import type { Store } from "./store.js";
import {
  defaultRule,
  precedence,
  spec,
  templates,
  type Rule,
} from "./alert-rules.js";
import {
  evaluate,
  initial,
  interrupted,
  type Evidence,
  type Reading,
} from "./alert-engine.js";
export const DAY = 86400000;
export const mutedSql = `EXISTS (SELECT 1 FROM alert_silences s WHERE cancelled_at IS NULL AND starts_at<=$now AND ends_at>$now AND
 (s.scope='all' OR (s.scope='device' AND s.target=a.device_id) OR (s.scope='alert' AND s.target=a.id) OR (s.scope='rule' AND s.target=a.rule_id)))`;
type Track = {
  id?: string;
  device: string;
  subject: string;
  rule: Rule;
  e: Evidence;
  session?: string;
  seen: number;
  written: number;
};
export type Incident = {
  id: string;
  device_id: string;
  kind: string;
  subject: string;
  label: string;
  severity: string;
  rule_id: string;
  rule_json: string;
  first_at: number;
  opened_at: number;
  last_at: number;
  last_bad_at: number;
  value: number;
  peak: number;
  samples: number;
  reason: string;
  ack_at: number | null;
  ack_by: string | null;
  closed_at: number | null;
  disposition: string | null;
  muted: number;
  reminded_at: number;
  revision: number;
};
const key = (d: string, k: string, s: string) => [d, k, s].join("\0");
export class AlertStore {
  readonly db;
  rules: Rule[] = [];
  private index = new Map<string, number>();
  private indexed = -1;
  private reindex() {
    this.index.clear();
    // Rules are already sorted by precedence, including disabled overrides.
    this.rules.forEach((r, i) => {
      const lookup = JSON.stringify([r.kind, r.scope, r.target, r.subject]);
      if (!this.index.has(lookup)) this.index.set(lookup, i);
    });
    this.indexed = this.rules.length;
  }
  groups = new Map<string, Set<string>>();
  private tracks = new Map<string, Track>();
  private staleUntil = 0;
  get degraded() {
    return Date.now() < this.staleUntil;
  }
  constructor(readonly store: Store) {
    this.db = store.db;
    store.transaction(() => {
      for (const kind of Object.keys(templates)) {
        if (spec(kind).target === "service") continue;
        const rule = defaultRule(kind);
        this.db
          .prepare("INSERT OR IGNORE INTO alert_rules VALUES(?,?,?,?)")
          .run(rule.id, 1, JSON.stringify(rule), Date.now());
      }
    });
    this.reload();
    for (const row of this.active()) {
      const rule: Rule = JSON.parse(row.rule_json);
      const e = interrupted({
        ...initial(),
        at: row.last_at,
        peak: row.peak,
        value: row.value,
        reason: row.reason,
        badAt: row.last_bad_at,
        samples: row.samples,
        first: row.first_at,
        level: row.severity as Evidence["level"],
      });
      this.tracks.set(key(row.device_id, row.kind, row.subject), {
        id: row.id,
        device: row.device_id,
        subject: row.subject,
        rule,
        e,
        seen: row.last_at,
        written: row.last_at,
      });
    }
  }
  guard(work: () => void) {
    try {
      work();
    } catch {
      this.store.activity.alert_failures++;
      this.staleUntil = Date.now() + 60000;
    }
  }
  active() {
    return this.db
      .prepare("SELECT * FROM alerts WHERE closed_at IS NULL")
      .all() as unknown as Incident[];
  }
  reload() {
    this.rules = this.db
      .prepare("SELECT body FROM alert_rules ORDER BY id")
      .all()
      .map((r) => JSON.parse(String(r.body)) as Rule)
      .sort((a, b) => precedence(b) - precedence(a));
    this.reindex();
    this.refreshGroups();
  }
  refreshGroups() {
    const map = new Map<string, Set<string>>();
    for (const row of this.db
      .prepare("SELECT device_id,group_id FROM device_group_members")
      .all()) {
      const d = String(row.device_id),
        g = map.get(d) ?? new Set<string>();
      g.add(String(row.group_id));
      map.set(d, g);
    }
    this.groups = map;
  }
  match(d: string, k: string, subject = "") {
    if (this.indexed !== this.rules.length) this.reindex();
    let best = this.rules.length;
    const consider = (scope: Rule["scope"], target: string) => {
      best = Math.min(
        best,
        this.index.get(JSON.stringify([k, scope, target, ""])) ?? Infinity,
      );
      if (subject)
        best = Math.min(
          best,
          this.index.get(JSON.stringify([k, scope, target, subject])) ??
            Infinity,
        );
    };
    consider("device", d);
    for (const group of this.groups.get(d) ?? []) consider("group", group);
    consider("all", "");
    const r = this.rules[best];
    return r?.enabled ? r : undefined;
  }
  isMuted(id: string, now: number) {
    return !!this.db
      .prepare(`SELECT 1 FROM alerts a WHERE id=$id AND ${mutedSql}`)
      .get({ $id: id, $now: now });
  }
  event(
    id: string,
    at: number,
    event: string,
    notify = false,
    actor: string | null = null,
    note = "",
  ) {
    const result = this.db
      .prepare(
        `INSERT INTO alert_events(alert_id,at,event,actor,note,value,severity)
 SELECT id,?,?,?, ?,value,severity FROM alerts WHERE id=?`,
      )
      .run(at, event, actor, note, id);
    if (notify && !this.isMuted(id, at)) {
      this.db
        .prepare("INSERT INTO alert_notifications VALUES(?,?)")
        .run(result.lastInsertRowid, at);
      this.store.activity.notifications++;
      this.db
        .prepare("UPDATE alerts SET reminded_at=?,muted=0 WHERE id=?")
        .run(at, id);
    }
  }
  private write(t: Track) {
    const e = t.e,
      id = t.id!;
    this.db
      .prepare(
        "UPDATE alerts SET last_at=?,last_bad_at=?,value=?,peak=?,samples=?,reason=?,severity=? WHERE id=? AND closed_at IS NULL",
      )
      .run(e.at, e.badAt, e.value, e.peak, e.samples, e.reason, e.level!, id);
    this.db
      .prepare("INSERT OR REPLACE INTO alert_rule_states VALUES(?,?,?)")
      .run(id, e.at, JSON.stringify(e));
  }
  private close(t: Track, at: number, reason: string) {
    const id = t.id!;
    this.write(t);
    this.db
      .prepare(
        "UPDATE alerts SET disposition=?,closed_at=?,revision=revision+1 WHERE id=?",
      )
      .run(reason, at, id);
    this.event(
      id,
      at,
      reason,
      reason === "recovered" && t.rule.notify_recovery,
    );
    this.db.prepare("DELETE FROM alert_rule_states WHERE alert_id=?").run(id);
  }
  resolve(
    row: Incident,
    at: number,
    actor: string,
    note: string,
    audit: () => void,
  ) {
    const k = key(row.device_id, row.kind, row.subject),
      track = this.tracks.get(k);
    this.store.transaction(() => {
      if (track?.id === row.id) this.write(track);
      this.db
        .prepare(
          "UPDATE alerts SET disposition='resolved',closed_at=?,revision=revision+1 WHERE id=?",
        )
        .run(at, row.id);
      this.db
        .prepare("DELETE FROM alert_rule_states WHERE alert_id=?")
        .run(row.id);
      this.event(row.id, at, "resolved", false, actor, note);
      audit();
    });
    // Keep the active track if the audit or transaction failed.
    if (track?.id === row.id) {
      track.id = undefined;
      track.e = initial();
      track.seen = Math.max(track.seen, at);
    }
  }
  private end(k: string, t: Track, at: number, reason: string) {
    if (t.id) this.store.transaction(() => this.close(t, at, reason));
    this.tracks.delete(k);
  }
  reconcile(now: number, valid: (t: Track) => boolean = () => true) {
    for (const [k, t] of this.tracks) {
      const rule = this.match(t.device, t.rule.kind, t.subject);
      if (!valid(t)) this.end(k, t, now, "target_removed");
      else if (
        !rule ||
        rule.id !== t.rule.id ||
        rule.revision !== t.rule.revision
      )
        this.end(k, t, now, "rule_changed");
      else if (!t.id && now - t.seen > DAY) this.tracks.delete(k);
    }
  }
  // Keep a high-water mark while disconnected. No pre-disconnect window may contribute to recovery.
  invalidate(device: string, keep: (kind: string) => boolean = () => false) {
    for (const t of this.tracks.values())
      if (t.device === device && !keep(t.rule.kind)) t.e = interrupted(t.e);
  }
  sample(s: Reading) {
    const start = performance.now();
    try {
      this.accept(s);
    } finally {
      this.store.activity.alert_evaluations++;
      this.store.activity.alert_ms += performance.now() - start;
    }
  }
  private accept(s: Reading) {
    const { device, kind, at } = s,
      subject = s.subject ?? "";
    const k = key(device, kind, subject),
      rule = this.match(device, kind, subject);
    let t = this.tracks.get(k);
    if (
      t &&
      (!rule || t.rule.id !== rule.id || t.rule.revision !== rule.revision)
    ) {
      this.end(k, t, at, "rule_changed");
      t = undefined;
    }
    if (!rule || (t && t.seen >= at)) return;
    const old = t?.e ?? initial();
    const { next, event } = evaluate(
      rule,
      t?.session === s.session ? old : interrupted(old),
      s,
    );
    const current: Track = {
      device,
      subject,
      rule,
      e: next,
      id: t?.id,
      seen: at,
      written: t?.written ?? 0,
      session: s.session,
    };
    if (event || (current.id && at - current.written >= 60000)) {
      this.store.transaction(() => {
        if (event === "opened") {
          current.id = randomUUID();
          this.db
            .prepare(
              `INSERT INTO alerts(id,device_id,kind,subject,label,rule_id,rule_json,severity,first_at,opened_at,last_at,last_bad_at,value,peak,samples,reason,reminded_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
              current.id,
              device,
              kind,
              subject,
              s.label ?? "",
              rule.id,
              JSON.stringify(rule),
              next.level!,
              next.first,
              at,
              at,
              next.badAt,
              next.value,
              next.peak,
              next.samples,
              next.reason,
              at,
            );
          if (this.isMuted(current.id, at))
            this.db
              .prepare("UPDATE alerts SET muted=1 WHERE id=?")
              .run(current.id);
        }
        if (event === "recovered") {
          this.close(current, at, "recovered");
          return;
        }
        this.write(current);
        if (event === "escalated")
          this.db
            .prepare(
              "UPDATE alerts SET ack_at=NULL,ack_by=NULL,revision=revision+1 WHERE id=?",
            )
            .run(current.id!);
        if (event)
          this.event(
            current.id!,
            at,
            event,
            event === "opened" || event === "escalated",
          );
      });
      current.written = at;
    }
    if (event === "recovered") {
      current.id = undefined;
      current.e = initial();
    }
    this.tracks.set(k, current);
  }
  freshIds(now: number) {
    const ids: string[] = [];
    for (const t of this.tracks.values())
      if (t.id && now >= t.e.at && now < t.e.expires) ids.push(t.id);
    return ids;
  }
  project(row: Incident, now: number, muted?: boolean) {
    const { rule_json, muted: _, reminded_at, ...base } = row;
    const rule: Rule = JSON.parse(rule_json);
    const t = this.tracks.get(key(row.device_id, row.kind, row.subject));
    const e = t?.id === row.id ? t.e : undefined;
    return {
      ...base,
      rule,
      muted: !row.closed_at && (muted ?? this.isMuted(row.id, now)),
      status: row.disposition ?? (e?.good ? "observing" : "active"),
      fresh: !!e && now >= e.at && now < e.expires,
      ...(e
        ? {
            last_at: e.at,
            last_bad_at: e.badAt,
            reason: e.reason,
            value: e.value,
            peak: e.peak,
            samples: e.samples,
          }
        : {}),
    };
  }
  maintenance(now: number) {
    const rows = this.db
      .prepare(
        `SELECT a.*, ${mutedSql} AS quiet FROM alerts a WHERE closed_at IS NULL`,
      )
      .all({ $now: now }) as unknown as (Incident & { quiet: number })[];
    for (const a of rows) {
      const rule: Rule = JSON.parse(a.rule_json);
      const t = this.tracks.get(key(a.device_id, a.kind, a.subject));
      // A silence expiring during loss of telemetry is not evidence of a continuing failure.
      // Keep the notification pending until fresh bad data, recovery, or a separate escalation.
      const stillBad =
        t?.id === a.id && t.e.bad > 0 && t.e.at <= now && now < t.e.expires;
      if (a.muted && !a.quiet && !stillBad) continue;
      const repeat =
        !a.quiet &&
        stillBad &&
        rule.repeat_minutes > 0 &&
        now - a.reminded_at >= 60000 * rule.repeat_minutes;
      if (a.muted === a.quiet && !repeat) continue;
      this.store.transaction(() => {
        if (t?.id === a.id) this.write(t);
        this.db
          .prepare("UPDATE alerts SET muted=? WHERE id=?")
          .run(a.quiet, a.id);
        const change = a.muted !== a.quiet;
        this.event(
          a.id,
          now,
          change ? (a.quiet ? "muted" : "unmuted") : "repeat",
          !a.quiet,
        );
      });
    }
  }
  trim(now: number) {
    for (const [table, col, days] of [
      ["alerts", "closed_at", 90],
      ["alert_silences", "ends_at", 90],
      ["alert_notifications", "at", 30],
    ] as const)
      this.db
        .prepare(
          `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${col}<? LIMIT 512)`,
        )
        .run(now - days * DAY);
  }
}
