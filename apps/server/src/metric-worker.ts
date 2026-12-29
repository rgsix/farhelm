// Keep synchronous SQLite, aggregation and retention off the control socket loop.
// Only built-in runtime imports: this worker runs both from TS (Node 24) and dist.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, statfsSync } from "node:fs";
import type { MetricRecord, HistoryQuery, Job } from "./metric-history.js";

const HOUR = 3600000,
  WEEK = HOUR * 168;
const db = new DatabaseSync(workerData.file);
chmodSync(workerData.file, 0o600);
db.exec(`PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA busy_timeout=1000;
PRAGMA cache_size=-8192;
CREATE TABLE IF NOT EXISTS samples(
 device TEXT NOT NULL,kind TEXT NOT NULL,entity TEXT NOT NULL,grain INTEGER NOT NULL,
 at INTEGER NOT NULL, payload TEXT NOT NULL,
 PRIMARY KEY(device,kind,entity,grain,at)
);
CREATE INDEX IF NOT EXISTS expiry ON samples(grain,at);
CREATE TABLE IF NOT EXISTS entities(
 device TEXT NOT NULL, kind TEXT NOT NULL, entity TEXT NOT NULL, name TEXT NOT NULL, seen INTEGER NOT NULL,
 PRIMARY KEY(device,kind,entity)
) WITHOUT ROWID;`);
const get = db.prepare(
  "SELECT payload FROM samples WHERE device=? AND kind=? AND entity=? AND grain=? AND at=?",
);
// Time-adjacent inserts share data pages. Update an existing rollup in place
// so its primary and retention indexes are not re-written for every reading.
const put = db.prepare(
  "INSERT INTO samples VALUES(?,?,?,?,?,?) ON CONFLICT(device,kind,entity,grain,at) DO UPDATE SET payload=excluded.payload",
);
const select = db.prepare(
  "SELECT at,payload FROM samples WHERE device=? AND kind=? AND entity=? AND grain=? AND at>=? AND at<? ORDER BY at DESC LIMIT 10083",
);
const list = db.prepare(
  "SELECT entity AS id,name,seen AS checked_at FROM entities WHERE device=? AND kind=? AND seen>=? ORDER BY seen DESC,name LIMIT 256",
);
const admit = db.prepare(
  "SELECT 1 WHERE EXISTS(SELECT 1 FROM entities WHERE device=? AND kind=? AND entity=?) OR (SELECT COUNT(*) FROM entities WHERE device=? AND kind=?)<256",
);
const catalog = db.prepare("INSERT OR REPLACE INTO entities VALUES(?,?,?,?,?)");
const trim = db.prepare(`DELETE FROM samples WHERE rowid IN
(SELECT rowid FROM samples WHERE grain=? AND at<? ORDER BY at LIMIT 256)`);
const remove = db.prepare("DELETE FROM entities WHERE seen<?");
let lastTrim = 0;
const oldest = db.prepare(
  "SELECT at FROM samples WHERE grain=? ORDER BY at LIMIT 1",
);
const pages = db.prepare(
  "SELECT page_count,page_size,freelist_count FROM pragma_page_count,pragma_page_size,pragma_freelist_count",
);
const stats = {
  trimmed: 0,
  expired: false,
  oldest_raw: 0,
  oldest_rollup: 0,
  free_pages: 0,
  page_bytes: 0,
  used_bytes: 0,
  checked_at: 0,
};
const grains = [15000, 60000, 300000, 0];
const expiry = (now: number, g: number) =>
  now - (g === 15000 ? HOUR : WEEK) - g;
function cleanup(now: number) {
  const until = performance.now() + 20;
  let trimmed = 0;
  // Keep each chunk small even on a cold, fragmented index. Idle ticks catch up.
  for (const g of grains) {
    for (let pass = 0; pass < 16; pass++) {
      const n = Number(trim.run(g, expiry(now, g)).changes);
      trimmed += n;
      if (n < 256 || performance.now() >= until) break;
    }
  }
  remove.run(now - WEEK);
  const times = grains.map((g) => Number(oldest.get(g)?.at ?? 0));
  const rollups = times.slice(1).filter(Boolean);
  const space = pages.get()!,
    free_pages = Number(space.freelist_count),
    page_bytes = Number(space.page_size);
  return {
    trimmed: stats.trimmed + trimmed,
    expired: times.some((at, i) => at > 0 && at < expiry(now, grains[i]!)),
    oldest_raw: times[0]!,
    oldest_rollup: rollups.length ? Math.min(...rollups) : 0,
    free_pages,
    page_bytes,
    used_bytes: (Number(space.page_count) - free_pages) * page_bytes,
    checked_at: now,
  };
}
// Compact, mergeable statistics. Latest time and peak time refer to original readings.
type Stat = [
  sum: number,
  weight: number,
  min: number,
  max: number,
  peakAt: number,
  last: number,
  lastAt: number,
  count: number,
  ms: number,
  bytes: number,
  firstAt: number,
  source?: "agent" | "ssh",
];
type Bucket = Record<string, Stat>;
function merge(dst: Bucket, name: string, s: Stat) {
  const prev = dst[name];
  if (!prev) {
    dst[name] = [...s];
    return;
  }
  prev[0] += s[0];
  prev[1] += s[1];
  prev[2] = Math.min(prev[2], s[2]);
  if (s[3] > prev[3] || (s[3] === prev[3] && s[4] < prev[4])) {
    prev[3] = s[3];
    prev[4] = s[4];
  }
  if (s[6] > prev[6]) {
    prev[5] = s[5];
    prev[6] = s[6];
  }
  prev[7] += s[7];
  prev[8] += s[8];
  prev[9] += s[9];
  prev[10] = Math.min(prev[10], s[10]);
}
function store(r: MetricRecord) {
  const raw: Bucket = {};
  for (const [key, v] of Object.entries(r.values)) {
    if (v == null || !Number.isFinite(v)) continue;
    const w = r.ms || 1;
    raw[key] = [
      v * w,
      w,
      v,
      v,
      r.at,
      v,
      r.at,
      1,
      r.ms,
      r.deltas?.[key] ?? r.bytes?.[key] ?? 0,
      r.at,
    ];
    if (r.kind === "mounts") raw[key][11] = r.source ?? "agent";
  }
  if (r.kind !== "host" && r.kind !== "network") {
    if (!admit.get(r.device, r.kind, r.id, r.device, r.kind)) return false;
    catalog.run(r.device, r.kind, r.id, r.name, r.at);
  }
  if (!Object.keys(raw).length) return;
  const grains =
    r.kind === "mounts"
      ? [0]
      : [15000, r.kind === "host" || r.kind === "network" ? 60000 : 300000];
  for (const grain of grains) {
    const at = grain ? Math.floor(r.at / grain) * grain : r.at;
    const row = get.get(r.device, r.kind, r.id, grain, at);
    const bucket: Bucket = row ? JSON.parse(String(row.payload)) : {};
    for (const [key, v] of Object.entries(raw)) merge(bucket, key, v);
    put.run(r.device, r.kind, r.id, grain, at, JSON.stringify(bucket));
  }
}
function write(records: MetricRecord[], now: number, maintenance = true) {
  const space = statfsSync(workerData.file);
  if (space.bavail * space.bsize < 128 * 1024 * 1024)
    throw Error("low disk space");
  db.exec("BEGIN IMMEDIATE");
  try {
    let dropped = 0;
    for (const r of records) if (store(r) === false) dropped++;
    const update =
      maintenance &&
      (now - lastTrim >= (stats.expired ? 1000 : 10000) || now < lastTrim)
        ? cleanup(now)
        : undefined;
    db.exec("COMMIT");
    if (update) {
      Object.assign(stats, update);
      lastTrim = now;
    }
    return dropped;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
function describe(s: Stat, span: number, traffic: boolean) {
  return {
    avg: s[0] / s[1],
    min: s[2],
    max: s[3],
    peak_at: s[4],
    last: s[5],
    last_at: s[6],
    count: s[7],
    covered_ms: Math.min(span, s[8]),
    ...(traffic ? { bytes: s[9] } : {}),
  };
}
function query(q: HistoryQuery) {
  if (q.catalog) return list.all(q.device, q.kind, q.now - WEEK);
  const { from, to, grain, step } = q,
    buckets = new Map<number, Bucket>(),
    totals: Bucket = {};
  const align = (t: number, g: number) => (g ? Math.floor(t / g) * g : t);
  const rows = select.iterate(
    q.device,
    q.kind,
    q.id,
    grain,
    align(from, grain),
    to,
  );
  let truncated = false;
  const sources = new Set<string>();
  for (const row of rows) {
    const stamp = Number(row.at);
    const at = align(stamp, step);
    if (!buckets.has(at) && buckets.size >= (step ? 721 : 1000)) {
      truncated = true;
      break;
    }
    const target = buckets.get(at) ?? {};
    const data: Bucket = JSON.parse(String(row.payload));
    for (const [key, s] of Object.entries(data)) {
      if (q.metrics.length && !q.metrics.includes(key)) continue;
      // Do not include out-of-window peaks from a partial rollup.
      if (s[10] < from || s[6] >= to) continue;
      sources.add(s[11] ?? "agent");
      merge(target, key, s);
      merge(totals, key, s);
    }
    buckets.set(at, target);
  }
  const times = [...buckets.keys()].reverse();
  const series = Object.entries(totals).map(([metric, s]) => {
    const delta =
      q.kind === "network" && !["curr_estab", "time_wait"].includes(metric);
    const traffic =
      q.kind === "interfaces" &&
      ["rx_bytes_per_sec", "tx_bytes_per_sec"].includes(metric);
    const points = q.summary
      ? []
      : times.flatMap((at) => {
          const v = buckets.get(at)![metric];
          if (!v) return [];
          return [
            {
              at: Math.max(at, from),
              ...(q.kind === "mounts" ? { source: v[11] ?? "agent" } : {}),
              ...(delta ? { delta: v[9] } : {}),
              avg: v[0] / v[1],
              max: v[3],
              min: v[2],
              count: v[7],
              covered_ms: Math.min(step, v[8]),
              peak_at: v[4],
            },
          ];
        });
    return {
      metric,
      ...describe(s, to - from, traffic),
      ...(delta ? { delta: s[9] } : {}),
      points,
    };
  });
  return {
    v: 1,
    device_id: q.device,
    kind: q.kind,
    source:
      sources.size === 0
        ? null
        : sources.size === 1
          ? [...sources][0]
          : "mixed",
    resource_id: q.id || null,
    from,
    to,
    step_ms: step,
    resolution_ms: grain,
    truncated,
    series,
  };
}
let degraded = false;
parentPort!.on("message", (job: Job) => {
  let dropped = 0;
  const start = performance.now();
  try {
    // Queries still see all preceding writes. Never run a retention sweep on
    // their critical path, particularly on the first query after a restart.
    if (
      job.rows.length ||
      (!job.query && job.now - lastTrim >= (stats.expired ? 1000 : 10000))
    ) {
      try {
        dropped = write(job.rows, job.now, !job.query);
        if (job.rows.length) degraded = dropped > 0;
      } catch {
        dropped = job.rows.length;
        degraded = true;
      }
    }
    const value = job.query ? query(job.query) : null;
    if (job.close) db.close();
    parentPort!.postMessage({
      id: job.id,
      value,
      degraded,
      dropped,
      stats,
      ms: performance.now() - start,
    });
  } catch {
    parentPort!.postMessage({
      id: job.id,
      error: true,
      degraded: true,
      dropped,
      stats,
      ms: performance.now() - start,
    });
  }
  if (job.close) parentPort!.close();
});
setInterval(() => {
  try {
    const now = Date.now();
    if (now - lastTrim >= (stats.expired ? 1000 : 10000)) write([], now);
  } catch {
    degraded = true;
  }
}, 1000).unref();
