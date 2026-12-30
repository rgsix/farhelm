import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { historyWindow } from "./day.mjs";
import { render } from "./report.mjs";

const soak = {
  scenario: "soak",
  state: "completed",
  count: 50,
  duration: 3600,
  warmup: 60,
  elapsed: 3600,
  cores: 0.125,
  agent_mean_cores: 0.002,
  http: { page: { count: 1800 }, command: { count: 60 } },
  activity: {
    host_samples: 12000,
    heartbeats: 90000,
    agent_bytes_in: 2 * 1024 ** 2,
    agent_bytes_out: 1024 ** 2,
    disconnected: 1,
  },
  cpu_coverage: { ratio: 1 },
  history: { received: 100000 },
};

test("estimate daily work from measured rates, without scaling reliability or warmup", () => {
  const report = render(soak);
  for (const row of [
    "整机样本 | 12000 | 288000",
    "心跳 | 90000 | 2160000",
    "表内 HTTP 请求（含命令） | 1860 | 44640",
    "其中命令提交请求 | 60 | 1440",
    "控制帧上下行合计（MiB） | 3.00 | 72.00",
    "平台及观察者（核时） | 0.125 | 3.000",
    "全部 Agent（核时） | 0.100 | 2.400",
  ])
    assert.ok(report.includes(row), row);
  assert.doesNotMatch(report, /断线|2400000|NaN/);
  assert.match(report, /未验证全天稳定性/);
});

test("project hourly protocol and real-agent scenarios, never the injected outage", () => {
  for (const scenario of ["protocol", "baseline", "mixed"]) {
    assert.match(render({ ...soak, scenario }), /12000 \| 288000/);
  }
});

test("estimate the work of verified service reloads and journal requests only", () => {
  const report = render({
    ...soak,
    scenario: "mixed",
    service: { verified: 4, markers: 4, logs: 64 },
  });
  assert.match(report, /服务重载并复检次数 \| 4 \| 96/);
  assert.match(report, /服务日志读取请求 \| 64 \| 1536/);
  assert.doesNotMatch(render(soak), /服务日志读取请求/);
});

test("preserve the stop status and normalize by elapsed time, including overruns", () => {
  const report = render({
    ...soak,
    state: "interrupted",
    duration: 86400,
    elapsed: 3601,
  });
  assert.match(report, /原始状态为 interrupted/);
  assert.match(report, /12000 \| 287920/);
  assert.match(
    render({ ...soak, state: "issues", problems: ["slow"] }),
    /- slow/,
  );
});

test("omit estimates for live, failed, short, full-day or unrelated runs", () => {
  for (const change of [
    { state: "running" },
    { state: "failed" },
    { elapsed: 3599.999 },
    { state: "interrupted", elapsed: 15 },
    { elapsed: 86400 },
    { activity: undefined },
    { cpu_coverage: undefined },
    { scenario: "reconnect" },
  ])
    assert.doesNotMatch(render({ ...soak, ...change }), /24 小时负载估算/);
});

test("use complete time slots and apply a one-hour cap only to the raw series", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE samples(grain INTEGER, kind TEXT, at INTEGER, payload TEXT)",
    );
    const insert = db.prepare("INSERT INTO samples VALUES(?,?,?,?)");
    for (const [grain, kind] of [
      [15000, "host"],
      [60000, "host"],
      [300000, "disks"],
    ]) {
      for (let at = 0; at < 3600000; at += grain)
        insert.run(grain, kind, at, "中");
    }
    insert.run(0, "mount", 10000, "snapshot");
    const window = historyWindow(db, 1, 3600);
    assert.deepEqual(
      window.groups.map((g) => g.rows),
      [238, 58, 10],
    );
    assert.equal(window.groups[0].payload_bytes, 238 * 3);
    const report = render({ ...soak, history_window: window });
    assert.match(report, /host \| 15 \| 238 \| 238 \| 240/);
    assert.match(report, /host \| 60 \| 58 \| 58 \| 1440/);
    assert.match(report, /disks \| 300 \| 10 \| 10 \| 288/);
    assert.match(report, /保留约 1968 行/);
    db.exec("DELETE FROM samples WHERE at=60000");
    assert.match(
      render({ ...soak, history_window: historyWindow(db, 1, 3600) }),
      /host \| 60 \| 58 \| 57 \| 1415/,
    );
  } finally {
    db.close();
  }
});

test("separate four simultaneous reader levels from the weighted daily total", () => {
  const matrix = [1, 5, 10, 20].map((readers) => ({
    readers,
    rounds: 450,
    http: {
      page: {
        count: 50 * readers,
        p95: 25,
        failures: 0,
        limited: 0,
        target: 150,
      },
    },
  }));
  const report = render({
    ...soak,
    scenario: "matrix",
    cpu_coverage: undefined,
    http: { page: { count: 16200 } },
    matrix,
  });
  assert.match(report, /20 位观察者，450 轮/);
  assert.match(report, /表内 HTTP 请求 \| 16200 \| 388800/);
  assert.doesNotMatch(report, /心跳|整机样本/);
});
