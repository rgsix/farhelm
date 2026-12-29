import { networkMetrics } from "./network-details.js";
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { fail, keys, object } from "./util.js";
import type { HostReading } from "./host-metrics.js";

export type Kind = "host" | "network" | "interfaces" | "disks" | "mounts";
export interface MetricRecord {
  source?: "agent" | "ssh";
  device: string;
  kind: Kind;
  id: string;
  name: string;
  at: number;
  ms: number;
  values: Record<string, number | null>;
  deltas?: Record<string, number>;
  bytes?: Record<string, number>;
}
export interface HistoryQuery {
  device: string;
  kind: Kind;
  id: string;
  from: number;
  to: number;
  step: number;
  grain: number;
  metrics: string[];
  summary: boolean;
  now: number;
  catalog?: boolean;
}
export interface Job {
  id: number;
  rows: MetricRecord[];
  query?: HistoryQuery;
  now: number;
  close: boolean;
}
const HOUR = 3600000,
  WEEK = 168 * HOUR;
const ranges: Record<string, number> = {
  "15m": 900000,
  "1h": HOUR,
  "24h": 24 * HOUR,
  "7d": WEEK,
};
export const metricsByKind = {
  network: networkMetrics,
  host: [
    "cpu_percent",
    "memory_percent",
    "memory_used_bytes",
    "memory_available_bytes",
    "swap_percent",
    "swap_used_bytes",
    "load_1",
    "load_5",
    "load_15",
    "cpu_count",
    "rx_bytes_per_sec",
    "tx_bytes_per_sec",
    "read_bytes_per_sec",
    "write_bytes_per_sec",
    "read_iops",
    "write_iops",
  ],
  disks: [
    "read_bytes_per_sec",
    "write_bytes_per_sec",
    "read_iops",
    "write_iops",
    "read_ms",
    "write_ms",
    "busy_percent",
  ],
  interfaces: [
    "rx_bytes_per_sec",
    "tx_bytes_per_sec",
    "rx_packets_per_sec",
    "tx_packets_per_sec",
    "rx_errors",
    "tx_errors",
    "rx_dropped",
    "tx_dropped",
  ],
  mounts: [
    "used_percent",
    "used_bytes",
    "total_bytes",
    "available_bytes",
    "inode_percent",
    "inode_used",
    "inode_total",
    "inode_free",
  ],
};
export function historyQuery(
  device: string,
  kind: Kind,
  input: unknown,
  summary = false,
  now = Date.now(),
): HistoryQuery {
  const b = object(input);
  keys(b, ["range", "from", "to", "step", "metrics", "id"]);
  const invalid = () => fail(400, "INVALID_METRIC_QUERY");
  const number = (s: unknown) =>
    typeof s === "string" && /^\d{1,15}$/.test(s) ? Number(s) : invalid();
  if (
    b.range !== undefined &&
    (typeof b.range !== "string" ||
      !Object.hasOwn(ranges, b.range) ||
      b.from !== undefined ||
      b.to !== undefined)
  )
    invalid();
  if ((b.from === undefined) !== (b.to === undefined)) invalid();
  const to = b.to === undefined ? now : number(b.to);
  const from =
    b.from === undefined
      ? to - ranges[b.range ?? (kind === "mounts" ? "7d" : "1h")]!
      : number(b.from);
  const duration = to - from;
  if (
    duration <= 0 ||
    duration > WEEK ||
    from < now - WEEK - 60000 ||
    to > now + 60000 ||
    from < 0
  )
    invalid();
  const grain =
    kind === "mounts"
      ? 0
      : from >= now - HOUR
        ? 15000
        : kind === "host" || kind === "network"
          ? 60000
          : 300000;
  let step =
    grain === 0
      ? 0
      : Math.max(
          grain,
          duration <= HOUR ? 15000 : duration <= 24 * HOUR ? 300000 : 1800000,
        );
  if (b.step !== undefined) {
    step = number(b.step) * 1000;
    if (
      !grain ||
      ![15000, 60000, 300000, 1800000, 3600000].includes(step) ||
      step < grain ||
      duration > step * 720
    )
      invalid();
  }
  const id = b.id ?? "";
  if (
    kind === "host" || kind === "network"
      ? b.id !== undefined
      : typeof id !== "string" || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(id)
  )
    invalid();
  const metrics =
    b.metrics === undefined
      ? []
      : typeof b.metrics === "string"
        ? b.metrics.split(",")
        : invalid();
  if (
    metrics.length > 16 ||
    new Set(metrics).size !== metrics.length ||
    metrics.some((m: string) => !metricsByKind[kind].includes(m))
  )
    invalid();
  return { device, kind, id, from, to, step, grain, now, summary, metrics };
}
export function hostRecord(
  device: string,
  r: HostReading,
  at: number,
  ms: number,
): MetricRecord {
  const m = r.metrics;
  const used =
    m.memory_available_bytes === null
      ? null
      : m.memory_total_bytes - m.memory_available_bytes;
  const swap = m.swap_total_bytes - m.swap_free_bytes;
  return {
    device,
    kind: "host",
    id: "",
    name: "",
    at,
    ms,
    values: {
      cpu_percent: m.cpu_percent,
      cpu_count: r.system.cpu_count,
      memory_percent:
        used === null ? null : (100 * used) / m.memory_total_bytes,
      memory_used_bytes: used,
      memory_available_bytes: m.memory_available_bytes,
      swap_percent: m.swap_total_bytes
        ? (100 * swap) / m.swap_total_bytes
        : null,
      swap_used_bytes: m.swap_total_bytes ? swap : null,
      load_1: m.load[0]!,
      load_5: m.load[1]!,
      load_15: m.load[2]!,
      rx_bytes_per_sec: m.rx_bytes_per_sec,
      tx_bytes_per_sec: m.tx_bytes_per_sec,
    },
  };
}
type Pending = {
  count: number;
  bytes: number;
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
export class MetricHistory {
  private worker?: Worker;
  private queue: MetricRecord[] = [];
  private jobs = new Map<number, Pending>();
  private next = 0;
  private closing = false;
  private retry = 0;
  private timer?: ReturnType<typeof setInterval>;
  private lostUntil = 0;
  private queuedBytes = 0;
  private bytes = 0;
  private rows = 0;
  private stats = {
    received: 0,
    written: 0,
    dropped: 0,
    unconfirmed: 0,
    failures: 0,
    timeouts: 0,
    busy: 0,
    peak_rows: 0,
    last_job_ms: 0,
    trimmed: 0,
    expired: false,
    oldest_raw: 0,
    oldest_rollup: 0,
    free_pages: 0,
    page_bytes: 0,
    used_bytes: 0,
    checked_at: 0,
  };
  get status() {
    return {
      ...this.stats,
      state: this.state,
      queue: this.queue.length,
      pending: this.jobs.size,
      rows: this.rows,
      bytes: this.bytes,
    };
  }
  private degraded = false;
  constructor(private dir: string) {}
  get state() {
    return this.degraded || Date.now() < this.lostUntil ? "degraded" : "ok";
  }
  append(...rows: MetricRecord[]) {
    if (this.closing) return;
    this.stats.received += rows.length;
    // Bound both the local queue and records already posted to the Worker.
    const size =
      this.rows + rows.length > 8192
        ? Infinity
        : rows.reduce(
            (n, row) => n + Buffer.byteLength(JSON.stringify(row)),
            0,
          );
    if (this.bytes + size > 16 * 1024 * 1024) {
      this.stats.dropped += rows.length;
      this.lostUntil = Date.now() + 60000;
      return;
    }
    this.rows += rows.length;
    this.bytes += size;
    this.queuedBytes += size;
    this.stats.peak_rows = Math.max(this.stats.peak_rows, this.rows);
    this.queue.push(...rows);
    if (this.queue.length >= 1024 && this.jobs.size < 2)
      void this.send().catch(() => {});
    if (!this.timer) {
      this.timer = setInterval(() => {
        if (this.queue.length && this.jobs.size < 2)
          void this.send().catch(() => {});
      }, 1000);
      this.timer.unref();
    }
  }
  private start() {
    const file = join(this.dir, "metrics.sqlite");
    const worker = new Worker(
      new URL(
        import.meta.url.endsWith(".ts")
          ? "./metric-worker.ts"
          : "./metric-worker.js",
        import.meta.url,
      ),
      { workerData: { file } },
    );
    this.worker = worker;
    const stop = () => {
      if (worker !== this.worker) return;
      this.worker = undefined;
      if (this.closing && !this.jobs.size) return;
      this.stats.failures++;
      this.retry = Date.now() + 5000;
      this.degraded = true;
      for (const job of this.jobs.values()) {
        clearTimeout(job.timer);
        this.stats.unconfirmed += job.count;
        this.rows -= job.count;
        this.bytes -= job.bytes;
        job.reject(Error("METRIC_STORAGE_UNAVAILABLE"));
      }
      this.jobs.clear();
    };
    worker.on("error", stop);
    worker.on("exit", stop);
    worker.on("message", (r) => {
      if (worker !== this.worker) return;
      this.degraded = r.degraded;
      const job = this.jobs.get(r.id);
      if (!job) return;
      this.jobs.delete(r.id);
      this.rows -= job.count;
      this.bytes -= job.bytes;
      this.stats.dropped += r.dropped;
      this.stats.written += job.count - r.dropped;
      if (r.error) this.stats.failures++;
      if (r.dropped) this.lostUntil = Date.now() + 60000;
      Object.assign(this.stats, r.stats, { last_job_ms: r.ms });
      clearTimeout(job.timer);
      if (r.error) job.reject(Error("METRIC_STORAGE_UNAVAILABLE"));
      else job.resolve(r.value);
    });
    return worker;
  }
  private async send(query?: HistoryQuery, close = false): Promise<any> {
    if (Date.now() < this.retry || (this.jobs.size >= 16 && !close)) {
      this.stats.busy++;
      throw Error("METRIC_STORAGE_BUSY");
    }
    const worker = this.worker ?? this.start(),
      id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.degraded = true;
        this.stats.timeouts++;
        void worker.terminate();
      }, 10000);
      this.jobs.set(id, {
        resolve,
        reject,
        timer,
        count: this.queue.length,
        bytes: this.queuedBytes,
      });
      this.queuedBytes = 0;
      const job: Job = { id, query, rows: this.queue, now: Date.now(), close };
      this.queue = [];
      worker.postMessage(job);
    });
  }
  async read(q: HistoryQuery) {
    if (this.closing) fail(503, "METRIC_STORAGE_UNAVAILABLE");
    try {
      return await this.send(q);
    } catch {
      fail(503, "METRIC_STORAGE_UNAVAILABLE");
    }
  }
  async catalog(device: string, kind: Kind) {
    const now = Date.now();
    return this.read({
      device,
      kind,
      id: "",
      now,
      from: now - WEEK,
      to: now,
      grain: 0,
      step: 0,
      summary: false,
      metrics: [],
      catalog: true,
    }) as Promise<{ id: string; name: string; checked_at: number }[]>;
  }
  async close() {
    clearInterval(this.timer);
    if (this.closing) return;
    this.closing = true;
    if (!this.worker && !this.queue.length) return;
    try {
      await this.send(undefined, true);
    } catch {
      this.degraded = true;
    } finally {
      await this.worker?.terminate();
    }
  }
}
