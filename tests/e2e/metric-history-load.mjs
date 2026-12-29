// Accelerated SQLite worker benchmark, not an Agent or wall-clock soak test.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import {
  historyQuery,
  metricsByKind,
} from "../../apps/server/dist/metric-history.js";

const dir = mkdtempSync(join(tmpdir(), "farhelm-history-load-"));
const file = join(dir, "metrics.sqlite");
const worker = new Worker(
  new URL("../../apps/server/dist/metric-worker.js", import.meta.url),
  { workerData: { file } },
);
let id = 0,
  peakWal = 0,
  rss = 0;
const start = performance.now(),
  cpu = process.cpuUsage();
const end = Math.floor(Date.now() / 1800000) * 1800000,
  day = 86400000;
async function run(now, rows = [], query) {
  const result = once(worker, "message");
  worker.postMessage({ id: ++id, rows, query, now, close: false });
  const [r] = await result;
  assert.equal(r.id, id);
  assert.ok(!r.degraded && !r.error, "worker dropped data");
  peakWal = Math.max(
    peakWal,
    statSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0,
  );
  rss = Math.max(rss, process.memoryUsage.rss());
  return r.value;
}
function make(device, kind, entity, at) {
  const values = Object.fromEntries(
    metricsByKind[kind].map((k, i) => [
      k,
      k === "cpu_count"
        ? 4
        : k.endsWith("_bytes")
          ? 1e9 + i
          : k.endsWith("_per_sec")
            ? 123456
            : (at / 15000 + i) % 100,
    ]),
  );
  return {
    device: "node-" + device.toString().padStart(30, "0"),
    kind,
    id: entity ? entity.toString().padStart(32, "0") : "",
    name: String(entity),
    at,
    ms: 15000,
    values,
  };
}
function query(device, range, now = end) {
  return historyQuery(
    make(device, "host", 0, now).device,
    "host",
    { range, metrics: "cpu_percent" },
    false,
    now,
  );
}
async function daily() {
  for (let t = end - day; t < end; t += 15000) {
    const rows = [];
    for (let n = 0; n < 50; n++) {
      rows.push(make(n, "host", 0, t));
      for (let i = 1; i <= 6; i++)
        rows.push(make(n, i <= 2 ? "disks" : "interfaces", i, t));
    }
    await run(t, rows);
  }
  for (let n = 0; n < 50; n++) {
    const d = await run(end, [], query(n, "24h"));
    assert.equal(d.series[0].count, 5760);
    assert.equal(d.series[0].points.length, 288);
  }
  const db = new DatabaseSync(file, { readOnly: true });
  const usage = process.cpuUsage(cpu);
  console.log(
    JSON.stringify({
      scenario: "50 x 24h, accelerated",
      samples: 5760 * 50 * 7,
      rows: db.prepare("SELECT count(*) AS n FROM samples").get().n,
      elapsed_ms: Math.round(performance.now() - start),
      process_cpu_ms: Math.round((usage.system + usage.user) / 1000),
      rss_peak_bytes: rss,
      db_bytes: statSync(file).size,
      wal_peak_bytes: peakWal,
    }),
  );
  db.close();
}
async function weekly() {
  // Separate logical devices. One host observation per display slot, not raw 15s samples.
  // Advance the simulated clock past the wall clock so that a real minute
  // retention tick cannot remove the first slot during this accelerated replay.
  const end = (Math.ceil(Date.now() / 1800000) + 1) * 1800000;
  for (let t = end - 7 * day; t < end; t += 1800000)
    await run(
      end,
      Array.from({ length: 500 }, (_, n) => make(n + 50, "host", 0, t)),
    );
  const durations = [];
  for (let n = 50; n < 550; n++) {
    const before = performance.now();
    const d = await run(end, [], query(n, "7d", end));
    durations.push(performance.now() - before);
    assert.equal(d.series[0].count, 336);
    assert.equal(d.series[0].points.length, 336);
  }
  durations.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      scenario: "500 separate sequential 7d CPU queries, 336 samples each",
      p95_ms: durations[474],
      max_ms: durations.at(-1),
    }),
  );
}
try {
  if (!process.argv.includes("--week-only")) await daily();
  await weekly();
} finally {
  await worker.terminate();
  rmSync(dir, { recursive: true, force: true });
}
