import { randomUUID } from "node:crypto";
import { ApiError, fail, integer, keys, object, str } from "./util.js";
export const verbs = ["start", "stop", "restart", "reload"] as const;
export type Verb = (typeof verbs)[number];
export function verb(value: unknown): Verb {
  if (!verbs.includes(value as Verb)) fail(400, "INVALID_SERVICE_ACTION");
  return value as Verb;
}
export function serviceUnit(value: unknown) {
  const unit = str(value, 9, 200);
  if (
    !/^[a-zA-Z0-9_][a-zA-Z0-9_:@.-]*\.service$/.test(unit) ||
    unit.includes("..")
  )
    fail(400, "INVALID_SERVICE_UNIT");
  return unit;
}
const counter = (v: unknown) =>
  v === null ? null : integer(v, 0, Number.MAX_SAFE_INTEGER);
const label = (v: unknown, n = 48) => {
  const s = str(v, 0, n);
  if (/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(s))
    fail(400, "INVALID_SERVICE_DATA");
  return s;
};
function row(r: Record<string, unknown>) {
  return {
    unit: serviceUnit(r.unit),
    description: label(r.description, 320),
    load: label(r.load),
    active: label(r.active),
    sub: label(r.sub),
    file: label(r.file),
    pid: counter(r.pid),
    started_at: counter(r.started_at),
    memory: counter(r.memory),
    restarts: counter(r.restarts),
  };
}
export type ServiceRow = ReturnType<typeof row>;
export type Inventory = {
  snapshot: string;
  checked_at: number;
  partial: boolean;
  items: ServiceRow[];
};
export function serviceRow(raw: unknown) {
  const r = object(raw),
    item = row(r);
  keys(r, Object.keys(item));
  return item;
}
export function serviceDetail(raw: unknown, unit: string) {
  const d = object(raw);
  if (
    d.unit !== unit ||
    !Array.isArray(d.actions) ||
    d.actions.length > 4 ||
    (d.revision !== null && !/^[a-f0-9]{64}$/.test(str(d.revision, 64, 64))) ||
    (d.invocation !== null && !/^[a-f0-9]{32}$/.test(str(d.invocation, 32, 32)))
  )
    fail(400, "INVALID_SERVICE_DATA");
  const detail = {
    ...row(d),
    checked_at: integer(d.checked_at, 0, Number.MAX_SAFE_INTEGER),
    kind: label(d.kind),
    user: label(d.user, 128),
    group: label(d.group, 128),
    path: label(d.path, 1024),
    restart: label(d.restart),
    result: label(d.result),
    exit_status: counter(d.exit_status),
    exit_code: counter(d.exit_code),
    invocation: d.invocation as string | null,
    cpu_usec: counter(d.cpu_usec),
    memory_peak: counter(d.memory_peak),
    memory_max: counter(d.memory_max),
    threads: counter(d.threads),
    tasks_max: counter(d.tasks_max),
    processes: counter(d.processes),
    revision: d.revision as string | null,
    blocked: label(d.blocked),
    actions: d.actions.map(verb),
  };
  keys(d, Object.keys(detail));
  return detail;
}
type Send = (type: string, body: unknown) => boolean;
export class ServiceSession {
  private pending = new Map<
    string,
    (data?: unknown, error?: unknown) => void
  >();
  private list?: Promise<Inventory>;
  private snapshots = new Map<string, { at: number; data: Inventory }>();
  private details = new Map<
    string,
    Promise<ReturnType<typeof serviceDetail>>
  >();
  private generation = 0;
  private last = 0;
  private closed = false;
  private audits = new Map<string, number>();
  constructor(
    readonly send: Send,
    readonly control = false,
    readonly logs = false,
    readonly verify = false,
    readonly watch = false,
  ) {}
  audit(actor: string, write: () => void) {
    if ((this.audits.get(actor) ?? 0) > Date.now()) return;
    write();
    if (this.audits.size >= 512) this.audits.clear();
    this.audits.set(actor, Date.now() + 60000);
  }
  request(
    query: Record<string, unknown>,
    timeout = 8000,
  ): Promise<Record<string, any>> {
    if (this.closed) fail(409, "AGENT_OFFLINE");
    if (this.pending.size >= 8) fail(429, "SERVICE_BUSY");
    const request_id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => finish(undefined, new ApiError(504, "SERVICE_TIMEOUT")),
        timeout,
      );
      const finish = (data?: unknown, error?: unknown) => {
        clearTimeout(timer);
        this.pending.delete(request_id);
        if (error) return reject(error);
        try {
          const r = object(data);
          if (r.error) {
            keys(r, ["error"]);
            const errors = [
              "SYSTEMD_UNAVAILABLE",
              "SERVICE_READ_FAILED",
              "SERVICE_NOT_FOUND",
              "SERVICE_SNAPSHOT_EXPIRED",
              "SERVICE_OUTPUT_LIMIT",
              "SERVICE_LOG_DENIED",
              "SERVICE_LOG_UNAVAILABLE",
              "SERVICE_CURSOR_EXPIRED",
              "SERVICE_CHANGED",
              "SERVICE_PROTECTED",
              "SERVICE_BUSY",
            ];
            fail(
              409,
              errors.includes(r.error) ? r.error : "SERVICE_READ_FAILED",
            );
          }
          resolve(r);
        } catch (e) {
          reject(e);
        }
      };
      this.pending.set(request_id, finish);
      if (!this.send("agent.services.query", { request_id, query }))
        finish(undefined, new ApiError(409, "AGENT_OFFLINE"));
    });
  }
  receive(b: Record<string, unknown>) {
    keys(b, ["request_id", "data"]);
    this.pending.get(str(b.request_id, 36, 36))?.(b.data);
  }
  close() {
    this.closed = true;
    for (const finish of this.pending.values())
      finish(undefined, new ApiError(409, "AGENT_OFFLINE"));
    this.snapshots.clear();
    this.audits.clear();
    this.details.clear();
  }
  invalidate() {
    this.generation++;
    this.list = undefined;
    this.last = 0;
    this.snapshots.clear();
    this.details.clear();
  }
  expire() {
    for (const [key, s] of this.snapshots)
      if (Date.now() - s.at >= 60000) this.snapshots.delete(key);
  }
  detail(unit: string) {
    const pending = this.details.get(unit);
    if (pending) return pending;
    const generation = this.generation;
    const p = this.request({ kind: "detail", unit })
      .then((data) => {
        if (this.closed || generation !== this.generation)
          fail(409, "SERVICE_CHANGED");
        return serviceDetail(data, unit);
      })
      .finally(() => {
        if (generation === this.generation) this.details.delete(unit);
      });
    this.details.set(unit, p);
    return p;
  }
  inventory(snapshot?: string) {
    this.expire();
    if (snapshot)
      return Promise.resolve(
        this.snapshots.get(snapshot)?.data ??
          fail(409, "SERVICE_SNAPSHOT_EXPIRED"),
      );
    const last = [...this.snapshots.values()].at(-1);
    if (last && Date.now() - this.last < 2000)
      return Promise.resolve(last.data);
    const generation = this.generation;
    return (this.list ??= this.load(generation).finally(() => {
      if (generation === this.generation) this.list = undefined;
    }));
  }
  private async load(generation: number): Promise<Inventory> {
    let checked: number | undefined, partial: boolean | undefined;
    let snapshot: string | null = null,
      total = -1;
    const rows = new Map<string, ServiceRow>(),
      start = Date.now();
    for (let i = 0; i < 100 && Date.now() - start < 12000; i++) {
      const d = await this.request({
        kind: "inventory",
        offset: rows.size,
        snapshot,
      });
      if (generation !== this.generation) fail(409, "SERVICE_SNAPSHOT_EXPIRED");
      keys(d, [
        "snapshot",
        "offset",
        "partial",
        "total",
        "items",
        "checked_at",
      ]);
      if (
        d.offset !== rows.size ||
        !Array.isArray(d.items) ||
        d.items.length > 120 ||
        typeof d.partial !== "boolean" ||
        (snapshot !== null && (snapshot !== d.snapshot || total !== d.total)) ||
        (checked !== undefined &&
          (d.checked_at !== checked || d.partial !== partial)) ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(
          str(d.snapshot, 36, 36),
        )
      )
        fail(409, "INVALID_SERVICE_DATA");
      checked = integer(d.checked_at, 0, Number.MAX_SAFE_INTEGER);
      partial = d.partial;
      snapshot = String(d.snapshot);
      total = integer(d.total, 0, 4096);
      for (const raw of d.items) {
        const r = serviceRow(raw);
        if (rows.has(r.unit)) fail(409, "INVALID_SERVICE_DATA");
        rows.set(r.unit, r);
      }
      if (rows.size === total) {
        const data = {
          snapshot,
          checked_at: integer(d.checked_at, 0, Number.MAX_SAFE_INTEGER),
          partial: d.partial,
          items: [...rows.values()],
        };
        if (this.closed) fail(409, "AGENT_OFFLINE");
        this.last = Date.now();
        if (this.snapshots.size >= 3)
          this.snapshots.delete(this.snapshots.keys().next().value!);
        this.snapshots.set(snapshot, { data, at: this.last });
        return data;
      }
      if (!d.items.length || rows.size > total)
        fail(409, "INVALID_SERVICE_DATA");
    }
    fail(504, "SERVICE_TIMEOUT");
  }
}
