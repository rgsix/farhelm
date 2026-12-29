import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertValid } from "../../../tests/contracts/validate.mjs";
import {
  MetricHistory,
  historyQuery,
  type MetricRecord,
} from "../src/metric-history.js";

const now = Math.floor(Date.now() / 300000) * 300000,
  t = now - 600000;
const row = (time: number, value: number, ms = 15000): MetricRecord => ({
  device: "one",
  kind: "host",
  id: "",
  name: "",
  at: time,
  ms,
  values: { cpu_percent: value, swap_percent: null },
});
test("history validates parameters and selects only retained resolutions", () => {
  for (const q of [
    { range: "more" },
    { range: "constructor" },
    { step: "1" },
    { step: "15", range: "7d" },
    { from: "0" },
    { metrics: "keys" },
    { metrics: "cpu_percent,cpu_percent" },
    { id: "one" },
    { to: "1", from: "5" },
    { range: "7d", to: String(now), from: String(t) },
  ]) {
    assert.throws(() => historyQuery("one", "host", q));
  }
  assert.throws(() => historyQuery("one", "interfaces", { id: "../" }));
  assert.equal(historyQuery("one", "host", { range: "15m" }).grain, 15000);
  assert.equal(historyQuery("one", "host", { range: "24h" }).step, 300000);
  assert.equal(
    historyQuery("one", "disks", { range: "7d", id: "vda" }).grain,
    300000,
  );
});
test("worker persists weighted averages, peaks, gaps, traffic and sparse mount snapshots independently of fleet", async (tctx) => {
  const dir = mkdtempSync(join(tmpdir(), "fh-metrics-"));
  let store = new MetricHistory(dir);
  tctx.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.append(
    row(t, 20, 5000),
    row(t + 15000, 100),
    row(t + 90000, 50),
    { ...row(t, 2), device: "two" },
    row(t - 9 * 86400000, 2),
    {
      ...row(t, 0),
      kind: "interfaces",
      id: "if0",
      name: "wan",
      values: { rx_bytes_per_sec: 60 },
      bytes: { rx_bytes_per_sec: 900 },
    },
    {
      ...row(t, 0),
      kind: "mounts",
      source: "ssh",
      name: "/data",
      id: "fs1",
      ms: 0,
      values: { used_percent: 96 },
    },
  );
  await store.close();
  store = new MetricHistory(dir);
  const read = (range: string, summary = false) =>
    store.read(historyQuery("one", "host", { range }, summary));
  const raw = await read("1h");
  assertValid("metric-history", { ...raw, storage: "ok" });
  assert.equal(raw.series.length, 1);
  assert.equal(raw.source, "agent");
  const custom = await store.read(
    historyQuery("one", "host", { from: String(t + 1), to: String(t + 90000) }),
  );
  assert.equal(custom.series[0].count, 1);
  assert.equal(custom.series[0].peak_at, t + 15000);
  const s = raw.series[0];
  assert.equal(s.count, 3);
  assert.equal(s.min, 20);
  assert.equal(s.peak_at, t + 15000);
  assert.equal(s.covered_ms, 35000);
  assert.equal(s.points[2].at - s.points[1].at, 75000);
  const day = await read("24h");
  assert.equal(day.series[0].points.length, 1);
  assert.equal(day.series[0].max, 100);
  assert.equal(day.series[0].avg, (20 * 5 + 100 * 15 + 50 * 15) / 35);
  assert.deepEqual((await read("7d", true)).series[0].points, []);
  assert.equal((await store.catalog("one", "interfaces"))[0]?.name, "wan");
  const snapshots = await store.read(
    historyQuery("one", "mounts", { id: "fs1" }),
  );
  assert.equal(snapshots.source, "ssh");
  assert.equal(snapshots.series[0].points[0].source, "ssh");
  assertValid("metric-history", { ...snapshots, storage: "ok" });
  assert.equal(
    (await store.read(historyQuery("one", "interfaces", { id: "if0" }, true)))
      .series[0].bytes,
    900,
  );
  assert.equal(
    (await store.read(historyQuery("one", "mounts", { id: "fs1" }))).series[0]
      .points[0].at,
    t,
  );
  const db = new DatabaseSync(join(dir, "metrics.sqlite"), { readOnly: true });
  assert.equal(
    db
      .prepare("SELECT count(*) AS n FROM samples WHERE at<?")
      .get(now - 8 * 86400000)?.n,
    0,
  );
  db.close();
});
test("an unavailable history file fails the query without throwing in the sample path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fh-metrics-offline-"));
  const store = new MetricHistory(dir);
  try {
    writeFileSync(join(dir, "metrics.sqlite"), "invalid".repeat(1024));
    store.append(row(t, 1));
    await assert.rejects(
      store.read(historyQuery("one", "host", {})),
      /METRIC_STORAGE_UNAVAILABLE/,
    );
    assert.equal(store.state, "degraded");
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("queue and high-churn interface catalogs stay bounded while host samples remain available", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fh-churn-")),
    store = new MetricHistory(dir);
  try {
    store.append(...Array.from({ length: 8193 }, () => row(t, 100)));
    assert.equal(store.state, "degraded");
    store.append(
      ...Array.from({ length: 257 }, (_, i): MetricRecord => ({
        ...row(t, 0),
        kind: "interfaces",
        values: { rx_bytes_per_sec: null },
        id: "net-" + i,
        name: "veth" + i,
      })),
      row(t, 25),
    );
    assert.equal((await store.catalog("one", "interfaces")).length, 256);
    assert.equal(
      (await store.read(historyQuery("one", "host", {}))).series[0].last,
      25,
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("the Worker catches up beyond one retention chunk and bounds all outstanding records", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "farhelm-expire-"));
  const history = new MetricHistory(dir);
  t.after(async () => {
    await history.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const q = historyQuery("one", "host", {});
  const initial = new MetricHistory(dir);
  await initial.read(q);
  await initial.close();
  const db = new DatabaseSync(join(dir, "metrics.sqlite"));
  db.exec(
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4100) INSERT INTO samples SELECT 'old','host','',15000,i,'{}' FROM n",
  );
  db.close();
  history.append(...Array(8193).fill(row(now, 1)));
  history.append({ ...row(now, 2), name: "x".repeat(16 * 1024 * 1024) });
  assert.equal(history.status.dropped, 8194);
  assert.equal(history.status.rows, 0);
  await history.read(q);
  assert.equal(history.status.trimmed, 0);
  for (let i = 0; i < 6 && history.status.trimmed < 4100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1050));
    await history.read(q);
  }
  assert.equal(history.status.trimmed, 4100);
  assert.equal(history.status.expired, false);
  history.append(row(now, 3));
  await history.read(q);
  assert.equal(history.status.written, 1);
  assert.equal(history.status.bytes, 0);
});
