import {
  monitorEventLoopDelay,
  performance,
  PerformanceObserver,
} from "node:perf_hooks";
import { stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

// Per-process totals, never keyed by user input, device, URL or payload.
export class Activity {
  transactions = 0;
  rollbacks = 0;
  transaction_ms = 0;
  slow_transactions = 0;
  connected = 0;
  disconnected = 0;
  heartbeats = 0;
  heartbeat_writes = 0;
  agent_frames_in = 0;
  agent_frames_out = 0;
  agent_bytes_in = 0;
  agent_bytes_out = 0;
  backpressure = 0;
  host_samples = 0;
  events = 0;
  event_ms = 0;
  event_replays = 0;
  terminal_records = 0;
  terminal_ms = 0;
  terminal_incomplete = 0;
  file_requests = 0;
  file_bytes_in = 0;
  file_bytes_out = 0;
  file_errors = 0;
  alert_evaluations = 0;
  alert_ms = 0;
  alert_failures = 0;
  notifications = 0;
  gc_count = 0;
  gc_ms = 0;
}
const limits = [
  1, 2, 5, 10, 15, 20, 30, 40, 50, 75, 100, 125, 150, 200, 250, 300, 400, 500,
  600, 800, 1000, 1500, 2000, 3000, 5000, 10000, 30000, 60000,
];
class Histogram {
  bins = new Uint32Array(limits.length + 1);
  requests = 0;
  errors = 0;
  limited = 0;
  max = 0;
  total = 0;
  add(ms: number, status: number) {
    this.requests++;
    if (status >= 500) this.errors++;
    if (status === 429) this.limited++;
    this.total += ms;
    this.max = Math.max(this.max, ms);
    let i = 0;
    while (i < limits.length && limits[i]! < ms) i++;
    this.bins[i] = this.bins[i]! + 1;
  }
  merge(h: Histogram) {
    this.requests += h.requests;
    this.errors += h.errors;
    this.limited += h.limited;
    this.max = Math.max(this.max, h.max);
    this.total += h.total;
    h.bins.forEach((v, i) => {
      this.bins[i] = this.bins[i]! + v;
    });
  }
  summary(route: string) {
    const percentile = (fraction: number) => {
      let left = Math.ceil(this.requests * fraction);
      for (let i = 0; i < this.bins.length; i++) {
        left -= this.bins[i]!;
        if (left <= 0)
          return Math.ceil(Math.min(this.max, limits[i] ?? Infinity));
      }
      return 0;
    };
    return {
      route,
      requests: this.requests,
      errors: this.errors,
      limited: this.limited,
      avg_ms: Math.round((this.total / Math.max(1, this.requests)) * 100) / 100,
      p50_ms: percentile(0.5),
      p95_ms: percentile(0.95),
      p99_ms: percentile(0.99),
      max_ms: Math.ceil(this.max),
    };
  }
}
const minute = 60000;
export class Requests {
  private windows = new Map<number, Map<string, Histogram>>();
  add(route: string, ms: number, status: number, now = Date.now()) {
    const slot = Math.floor(now / minute);
    let routes = this.windows.get(slot);
    if (!routes) {
      routes = new Map();
      this.windows.set(slot, routes);
      if (this.windows.size > 60)
        this.windows.delete(this.windows.keys().next().value!);
    }
    if (routes.size >= 128 && !routes.has(route)) route = "other";
    const h = routes.get(route) ?? new Histogram();
    h.add(ms, status);
    routes.set(route, h);
  }
  read(minutes: number, now = Date.now()) {
    const current = Math.floor(now / minute),
      combined = new Map<string, Histogram>();
    for (const [slot, routes] of this.windows) {
      if (slot <= current - minutes || slot > current) continue;
      for (const [k, h] of routes) {
        const into = combined.get(k) ?? new Histogram();
        into.merge(h);
        combined.set(k, into);
      }
    }
    return [...combined]
      .map(([route, h]) => h.summary(route))
      .sort((a, b) => b.p95_ms - a.p95_ms || b.requests - a.requests);
  }
}
type Point = {
  at: number;
  rss: number;
  cpu_cores: number;
  loop_p99_ms: number;
  loop_busy: number;
  in_bytes: number;
  out_bytes: number;
  requests: number;
};
export class PlatformMonitor {
  private histogram = monitorEventLoopDelay({ resolution: 10 });
  private observer: PerformanceObserver;
  private timer: ReturnType<typeof setInterval>;
  private routes = new Requests();
  private cpu = process.cpuUsage();
  private loop = performance.eventLoopUtilization();
  private time = performance.now();
  private started = Date.now();
  private received = 0;
  private sent = 0;
  private requests = 0;
  private inflight = 0;
  private transfers = 0;
  private timeline: Point[] = [];
  private latest?: Point;
  private disk?: {
    at: number;
    fleet: number | null;
    fleet_wal: number | null;
    metrics: number | null;
    metrics_wal: number | null;
    free: number | null;
  };
  private checking?: Promise<void>;
  constructor(
    app: FastifyInstance,
    private activity: Activity,
    private dir: string,
  ) {
    this.histogram.enable();
    this.observer = new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries()) {
        activity.gc_count++;
        activity.gc_ms += entry.duration;
      }
    });
    this.observer.observe({ entryTypes: ["gc"] });
    this.timer = setInterval(() => this.sample(), 5000);
    this.timer.unref();
    app.addHook("onRequest", (req, reply, done) => {
      const start = performance.now(),
        route = req.routeOptions.url ?? "unmatched";
      const file =
        route.startsWith("/api/agent/files/") || route.includes("/chunks/");
      this.inflight++;
      if (file) this.transfers++;
      const finish = () => {
        reply.raw.removeListener("finish", finish);
        reply.raw.removeListener("close", finish);
        this.inflight--;
        this.requests++;
        const status = reply.raw.writableFinished ? reply.raw.statusCode : 499;
        this.routes.add(
          (req.routeOptions.method ?? "OTHER") + " " + route,
          performance.now() - start,
          status,
        );
        if (file) {
          this.transfers--;
          activity.file_requests++;
          if (status >= 400) activity.file_errors++;
          const incoming = Number(req.headers["content-length"]),
            outgoing = Number(reply.raw.getHeader("content-length"));
          if (Number.isSafeInteger(incoming) && incoming >= 0)
            activity.file_bytes_in += incoming;
          if (Number.isSafeInteger(outgoing) && outgoing >= 0)
            activity.file_bytes_out += outgoing;
        }
      };
      reply.raw.once("finish", finish);
      reply.raw.once("close", finish);
      done();
    });
    app.addHook("onClose", async () => {
      clearInterval(this.timer);
      this.histogram.disable();
      this.observer.disconnect();
    });
  }
  private sample() {
    const now = performance.now(),
      cpu = process.cpuUsage(),
      loop = performance.eventLoopUtilization(),
      a = this.activity;
    const point: Point = {
      at: Date.now(),
      rss: process.memoryUsage.rss(),
      cpu_cores:
        Math.round(
          (cpu.user + cpu.system - this.cpu.user - this.cpu.system) /
            Math.max(1, now - this.time),
        ) / 1000,
      loop_p99_ms: Math.round(this.histogram.percentile(99) / 10000) / 100,
      loop_busy:
        Math.round(
          performance.eventLoopUtilization(loop, this.loop).utilization * 10000,
        ) / 10000,
      in_bytes: a.agent_bytes_in - this.received,
      out_bytes: a.agent_bytes_out - this.sent,
      requests: this.requests,
    };
    this.latest = point;
    this.histogram.reset();
    this.cpu = cpu;
    this.loop = loop;
    this.time = now;
    this.received = a.agent_bytes_in;
    this.sent = a.agent_bytes_out;
    this.requests = 0;
    const at = Math.floor(point.at / minute) * minute;
    const prev = this.timeline.at(-1);
    if (prev && prev.at === at) {
      prev.rss = Math.max(prev.rss, point.rss);
      prev.cpu_cores = Math.max(prev.cpu_cores, point.cpu_cores);
      prev.loop_p99_ms = Math.max(prev.loop_p99_ms, point.loop_p99_ms);
      prev.loop_busy = Math.max(prev.loop_busy, point.loop_busy);
      prev.in_bytes += point.in_bytes;
      prev.out_bytes += point.out_bytes;
      prev.requests += point.requests;
    } else {
      this.timeline.push({ ...point, at });
      if (this.timeline.length > 1440) this.timeline.shift();
    }
  }
  private async storage() {
    const size = (file: string) =>
      stat(join(this.dir, file)).then(
        (s) => s.size,
        (e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? 0 : null),
      );
    const [fleet, fleet_wal, metrics, metrics_wal, free] = await Promise.all([
      size("fleet.sqlite"),
      size("fleet.sqlite-wal"),
      size("metrics.sqlite"),
      size("metrics.sqlite-wal"),
      statfs(this.dir).then(
        (s) => s.bavail * s.bsize,
        () => null,
      ),
    ]);
    this.disk = {
      at: Date.now(),
      fleet,
      fleet_wal,
      metrics,
      metrics_wal,
      free,
    };
  }
  async read(minutes: number) {
    if (!this.disk || Date.now() - this.disk.at > 10000) {
      this.checking ??= this.storage().finally(() => {
        this.checking = undefined;
      });
      await this.checking;
    }
    const m = process.memoryUsage();
    return {
      started_at: this.started,
      at: Date.now(),
      minutes,
      latest: this.latest ?? null,
      heap: m.heapUsed,
      external: m.external,
      rss: m.rss,
      inflight: this.inflight,
      transfers: this.transfers,
      activity: { ...this.activity },
      storage: this.disk!,
      routes: this.routes.read(Math.min(60, minutes)),
      timeline: this.timeline.filter(
        (p) => p.at >= Date.now() - minutes * minute,
      ),
    };
  }
}
