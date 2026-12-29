import type { HostReading } from "./host-metrics.js";
import type { MetricRecord } from "./metric-history.js";
import type { MountInventory } from "./mount-inventory.js";
import { AlertStore } from "./alert-store.js";
import { spec } from "./alert-rules.js";

export interface Link {
  session: string;
  metrics: boolean;
  at?: number;
  services: boolean;
  mounts: boolean;
  health: boolean;
  probes: boolean;
  interfaces: boolean;
  stats: boolean;
}
type Watch = {
  online: boolean;
  session?: string;
  since: number;
  lastOffline: number;
  losses: number[];
  grace: number;
};
export class AlertSources {
  private watches = new Map<string, Watch>();
  constructor(
    readonly engine: AlertStore,
    readonly link: (id: string) => Link | undefined,
    private upgrading: (id: string) => boolean = () => false,
  ) {}
  host(device: string, session: string, at: number, r: HostReading) {
    const m = r.metrics,
      swap = m.swap_total_bytes;
    for (const [kind, value] of Object.entries({
      cpu: m.cpu_percent,
      memory:
        m.memory_available_bytes === null
          ? null
          : (m.memory_available_bytes * 100) / m.memory_total_bytes,
      swap: swap ? ((swap - m.swap_free_bytes) * 100) / swap : null,
      load: m.load[1]! / r.system.cpu_count,
      gap: 0,
    }))
      this.engine.sample({
        device,
        kind,
        session,
        at,
        value,
        expires: at + 45000,
        gap: 30000,
      });
  }
  network(record: MetricRecord, session: string) {
    const {
      device,
      at,
      kind,
      id: subject,
      name: label,
      values: v,
      ms,
    } = record;
    if (kind === "network") {
      this.engine.sample({
        device,
        session,
        at,
        kind: "retransmits",
        value: v.retransmits ?? null,
        expires: at + 45000,
      });
      return;
    }
    if (kind !== "interfaces") return;
    const drops =
      v.rx_dropped != null && v.tx_dropped != null
        ? v.rx_dropped + v.tx_dropped
        : null;
    const packets =
      v.rx_packets_per_sec != null && v.tx_packets_per_sec != null
        ? ((v.rx_packets_per_sec + v.tx_packets_per_sec) * ms) / 1000
        : null;
    for (const [metric, value] of Object.entries({
      rx: v.rx_bytes_per_sec == null ? null : v.rx_bytes_per_sec / 1048576,
      tx: v.tx_bytes_per_sec == null ? null : v.tx_bytes_per_sec / 1048576,
      drops:
        drops === null || packets === null || (!packets && !drops)
          ? null
          : (100 * drops) / (drops + packets),
    }))
      this.engine.sample({
        device,
        kind: metric,
        session,
        at,
        value,
        subject,
        label,
        expires: at + 45000,
      });
  }
  mounts(
    device: string,
    at: number,
    data: MountInventory | null,
    period: number,
    source: string,
  ) {
    const seen = new Set<string>();
    const ids = new Set<string>();
    if (data && !data.truncated) {
      for (const m of [...data.items].sort(
        (a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name),
      )) {
        for (const [kind, value] of Object.entries({
          capacity: m.used_percent,
          inode: m.inode_percent,
          free: m.available_bytes / 1e9,
        })) {
          const match = this.engine.match(device, kind, m.id);
          const shared = JSON.stringify([kind, m.fs, m.source, match?.id]);
          if (m.shared && seen.has(shared)) continue;
          seen.add(shared);
          ids.add(kind + "/" + m.id);
          this.engine.sample({
            device,
            kind,
            subject: m.id,
            label: m.name,
            at,
            expires: at + period,
            value,
            reason: source,
          });
        }
      }
    }
    const other = (kind: string) => spec(kind).target !== "mount";
    if (!data || data.truncated) this.engine.invalidate(device, other);
    else
      this.engine.reconcile(
        at,
        (t) =>
          t.device !== device ||
          other(t.rule.kind) ||
          ids.has(t.rule.kind + "/" + t.subject),
      );
  }
  changed(device: string, kinds: string[]) {
    this.engine.guard(() =>
      this.engine.reconcile(
        Date.now(),
        (t) => t.device !== device || !kinds.includes(t.rule.kind),
      ),
    );
  }
  health(
    device: string,
    s: {
      check: {
        id: string;
        name: string;
        interval_secs: number;
        timeout_ms: number;
      };
      healthy: number | null;
      reason: string;
      session: string;
      at: number;
    },
  ) {
    const { check, at, session } = s;
    this.engine.sample({
      device,
      session,
      at,
      kind: "health",
      subject: check.id,
      label: check.name,
      reason: s.reason,
      value: s.healthy === null ? null : s.healthy ? 0 : 1,
      expires:
        at + Math.max(15000, check.interval_secs * 2000 + check.timeout_ms),
    });
  }
  probes(
    device: string,
    session: string,
    status: string,
    at: number,
    expires: number,
  ) {
    for (const kind of ["probes", "partial"]) {
      const bad =
        status ===
        (kind === "probes" ? "targets_unreachable" : "partial_unreachable");
      const ok =
        status === "healthy" ||
        (kind === "probes" && status === "partial_unreachable");
      this.engine.sample({
        device,
        session,
        kind,
        at,
        expires,
        value: bad ? 1 : ok ? 0 : null,
        reason: status,
      });
    }
  }
  disconnected(device: string, now: number, grace = false) {
    const w = this.watches.get(device);
    if (w?.online) {
      w.online = false;
      w.lastOffline = now;
      w.since = now;
      if (!grace) w.losses.push(now);
      if (grace) w.grace = now + 120000;
    }
    this.engine.invalidate(
      device,
      (k) => ["offline", "flaps"].includes(k) || spec(k).target === "mount",
    );
  }
  connected(device: string, now: number, session: string) {
    const w = this.watches.get(device);
    if (w && w.session !== session)
      this.engine.invalidate(
        device,
        (k) => ["offline", "flaps"].includes(k) || spec(k).target === "mount",
      );
    this.watches.set(device, {
      online: true,
      session,
      since: now,
      lastOffline: w?.lastOffline ?? 0,
      losses: w?.losses ?? [],
      grace: 0,
    });
    this.engine.sample({
      device,
      at: now,
      expires: now + 20000,
      kind: "offline",
      value: 0,
    });
  }
  // Bounded clock checks for conditions that have no incoming observation.
  tick(now: number) {
    const eng = this.engine;
    eng.refreshGroups();
    const known = new Set<string>();
    const rows = eng.db
      .prepare(
        "SELECT id,connection_kind,last_seen FROM devices WHERE revoked_at IS NULL",
      )
      .all();
    for (const row of rows) {
      const device = String(row.id);
      known.add(device);
      if (row.connection_kind !== "agent" || row.last_seen == null) continue;
      const link = this.link(device);
      let w = this.watches.get(device);
      if (link && (!w?.online || w.session !== link.session)) {
        this.connected(device, now, link.session);
        w = this.watches.get(device)!;
      }
      if (!w) {
        w = {
          online: false,
          since: now,
          lastOffline: now,
          grace: now + 30000,
          losses: [],
        };
        this.watches.set(device, w);
      }
      if (!link && w.online)
        this.disconnected(device, now, this.upgrading(device));
      if (!link && now < w.grace) continue;
      eng.sample({
        device,
        at: now,
        expires: now + 20000,
        kind: "offline",
        value: link ? 0 : 1,
        gap: 15000,
      });
      if (!link) continue;
      w.losses = w.losses.filter((time) => time > now - 900000);
      const stable = now - w.since >= 1800000;
      eng.sample({
        device,
        at: now,
        expires: now + 20000,
        kind: "flaps",
        value: stable ? 0 : w.losses.length || null,
      });
      if (link.metrics && now - (link.at ?? w.since) >= 45000) {
        const baseline = Math.max(w.since, link.at ?? w.since);
        if (now - baseline < 60000)
          eng.sample({
            device,
            at: baseline + 1,
            expires: now + 20000,
            session: link.session,
            kind: "gap",
            value: 1,
          });
        eng.sample({
          device,
          at: now,
          expires: now + 20000,
          session: link.session,
          kind: "gap",
          value: 1,
        });
      }
    }
    for (const id of this.watches.keys())
      if (!known.has(id)) this.watches.delete(id);
    eng.reconcile(now, (t) => known.has(t.device));
    eng.maintenance(now);
  }
}
