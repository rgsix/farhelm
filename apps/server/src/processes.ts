import { randomUUID } from "node:crypto";
import { ApiError, fail, integer, keys, object, str } from "./util.js";

const refPattern = /^[a-f0-9]{32}$/;
const snapshotPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const invalid = (): never => fail(400, "INVALID_PROCESS_DATA");
function label(input: unknown, max: number, empty = false) {
  const s = str(input, empty ? 0 : 1, max * 2);
  if (
    /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(s) ||
    [...s].length > max
  )
    invalid();
  return s;
}
export function processRef(input: unknown) {
  const ref = str(input, 32, 32);
  return refPattern.test(ref) ? ref : fail(400, "INVALID_PROCESS_REF");
}
export function processQuery(input: unknown, ref?: unknown) {
  const q = object(input);
  keys(
    q,
    ref === undefined
      ? [
          "snapshot",
          "q",
          "user",
          "service",
          "state",
          "sort",
          "desc",
          "operable",
          "limit",
          "offset",
        ]
      : ["snapshot"],
  );
  function choice(name: string, options: string[]) {
    const value = q[name] ?? options[0];
    if (!options.includes(value)) fail(400, "INVALID_PROCESS_QUERY");
    return value as string;
  }
  const offset = str(q.offset ?? "0", 1, 4);
  if (!/^\d+$/.test(offset) || +offset > 8192)
    fail(400, "INVALID_PROCESS_QUERY");
  const snapshot = q.snapshot === undefined ? null : str(q.snapshot, 36, 36);
  if (snapshot !== null && !snapshotPattern.test(snapshot))
    fail(400, "INVALID_SNAPSHOT");
  return {
    snapshot,
    target: ref === undefined ? null : processRef(ref),
    q: label(q.q ?? "", 64, true).trim(),
    user: label(q.user ?? "", 48, true),
    service: label(q.service ?? "", 96, true),
    state: choice("state", ["", "R", "S", "D", "T", "Z"]),
    operable: choice("operable", ["false", "true"]) === "true",
    sort: choice("sort", ["cpu", "rss", "uptime", "pid"]),
    desc: choice("desc", ["true", "false"]) === "true",
    limit: +choice("limit", ["50", "20", "100"]),
    offset: +offset,
  };
}
export type ProcessQuery = ReturnType<typeof processQuery>;
const num = (n: unknown, max = Number.MAX_SAFE_INTEGER) => integer(n, 0, max);
const optional = (n: unknown) => (n === null ? null : num(n));
const flag = (s: unknown) => (typeof s === "boolean" ? s : invalid());
export function processRow(input: unknown) {
  const r = object(input);
  keys(r, [
    "ref",
    "pid",
    "ppid",
    "name",
    "state",
    "uid",
    "user",
    "service",
    "threads",
    "started_at",
    "cpu",
    "rss",
    "virtual_bytes",
    "blocked",
  ]);
  if (
    !/^[A-Za-z]$/.test(str(r.state, 1, 1)) ||
    ![
      null,
      "init",
      "agent",
      "zombie",
      "unverified",
      "other_user",
      "service",
      "unsupported",
      "ssh",
    ].includes(r.blocked)
  )
    invalid();
  if (r.cpu !== null && (!Number.isFinite(r.cpu) || r.cpu < 0 || r.cpu > 1e8))
    invalid();
  return {
    ref: processRef(r.ref),
    pid: integer(r.pid, 1, 4194304),
    ppid: num(r.ppid, 4194304),
    name: label(r.name, 32),
    state: r.state as string,
    uid: r.uid === null ? null : num(r.uid, 4294967295),
    user: label(r.user, 48),
    service: r.service === null ? null : label(r.service, 96),
    threads: num(r.threads, 4194304),
    started_at: num(r.started_at),
    cpu: r.cpu as number | null,
    rss: optional(r.rss),
    virtual_bytes: optional(r.virtual_bytes),
    blocked: r.blocked as string | null,
  };
}
export type ProcessRow = ReturnType<typeof processRow>;
export function processPage(input: unknown, q: ProcessQuery) {
  const data = object(input);
  if (data.error) {
    keys(data, ["error"]);
    if (
      ![
        "SNAPSHOT_EXPIRED",
        "PROCESS_GONE",
        "PROCESS_READ_FAILED",
        "PAGE_TOO_LARGE",
      ].includes(data.error)
    )
      invalid();
    fail(409, data.error);
  }
  keys(data, [
    "snapshot",
    "checked_at",
    "baseline",
    "partial",
    "visible",
    "counts",
    "cores",
    "memory",
    "total",
    "items",
    "parent",
    "children",
    "more_children",
  ]);
  const snapshot = str(data.snapshot, 36, 36);
  if (
    !snapshotPattern.test(snapshot) ||
    (q.snapshot && q.snapshot !== snapshot)
  )
    invalid();
  const counts = object(data.counts);
  keys(counts, ["R", "S", "D", "T", "Z", "other"]);
  const visible = num(data.visible, 8192),
    total = num(data.total, visible);
  if (
    Object.values(counts).reduce((sum: number, n) => sum + num(n, 8192), 0) !==
    visible
  )
    invalid();
  if (
    !Array.isArray(data.items) ||
    data.items.length !== Math.max(0, Math.min(q.limit, total - q.offset)) ||
    !Array.isArray(data.children) ||
    data.children.length > 64
  )
    invalid();
  const items: ProcessRow[] = data.items.map(processRow),
    children: ProcessRow[] = data.children.map(processRow);
  const parent = data.parent === null ? null : processRow(data.parent);
  if (new Set(items.map((r) => r.pid)).size !== items.length) invalid();
  if (q.target) {
    const row = items[0];
    if (
      !row ||
      items.length !== 1 ||
      row.ref !== q.target ||
      (parent && parent.pid !== row.ppid) ||
      children.some((c) => c.ppid !== row.pid)
    )
      invalid();
  } else if (parent || children.length) invalid();
  return {
    snapshot,
    checked_at: num(data.checked_at),
    baseline: flag(data.baseline),
    partial: flag(data.partial),
    visible,
    counts: counts as Record<string, number>,
    cores: integer(data.cores, 1, 1048576),
    memory: optional(data.memory),
    total,
    items,
    parent,
    children,
    more_children: flag(data.more_children),
  };
}
export type ProcessPage = ReturnType<typeof processPage>;
type Send = (type: string, body: unknown) => boolean;
export class ProcessSession {
  private waiting = new Map<
    string,
    { finish: (data?: unknown, error?: unknown) => void }
  >();
  private shared = new Map<string, Promise<ProcessPage>>();
  private reads = new Map<string, number>();
  constructor(readonly control = false) {}
  auditRead(actor: string, persist: () => void) {
    const now = Date.now();
    if ((this.reads.get(actor) ?? 0) > now) return;
    persist();
    if (this.reads.size >= 512) this.reads.clear();
    this.reads.set(actor, now + 60000);
  }
  request<T>(
    type: string,
    input: object,
    parse: (value: unknown) => T,
    send: Send,
  ): Promise<T> {
    if (this.waiting.size >= 6) fail(429, "PROCESS_BUSY");
    const request_id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => finish(undefined, new ApiError(504, "PROCESS_TIMEOUT")),
        6000,
      );
      const finish = (data?: unknown, error?: unknown) => {
        clearTimeout(timer);
        this.waiting.delete(request_id);
        if (error) {
          reject(error);
          return;
        }
        try {
          resolve(parse(data));
        } catch (e) {
          reject(e);
        }
      };
      this.waiting.set(request_id, { finish });
      if (!send(type, { request_id, ...input }))
        finish(undefined, new ApiError(409, "AGENT_OFFLINE"));
    });
  }
  read(q: ProcessQuery, send: Send) {
    const key = JSON.stringify(q);
    const existing = this.shared.get(key);
    if (existing) return existing;
    const promise = this.request(
      "agent.processes.query",
      q,
      (data) => processPage(data, q),
      send,
    ).finally(() => this.shared.delete(key));
    this.shared.set(key, promise);
    return promise;
  }
  receive(b: Record<string, unknown>) {
    keys(b, ["request_id", "data"]);
    this.waiting.get(str(b.request_id, 36, 36))?.finish(b.data);
  }
  close() {
    for (const pending of this.waiting.values())
      pending.finish(undefined, new ApiError(409, "AGENT_OFFLINE"));
  }
}
