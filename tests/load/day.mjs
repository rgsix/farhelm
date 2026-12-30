const hour = 3600,
  day = 24 * hour,
  MiB = 1024 ** 2;

// Only closed buckets in the last measured hour. Leave one report interval
// for the writer. Count missing buckets in the denominator as well.
export function historyWindow(db, started, elapsed) {
  const end = started + Math.round(elapsed * 1000);
  const from = Math.max(started, end - hour * 1000),
    to = end - 15000;
  const groups = db
    .prepare(
      `
    SELECT grain, kind, count(*) AS rows, sum(length(CAST(payload AS BLOB))) AS payload_bytes
    FROM samples WHERE grain IN (15000,60000,300000) AND at>=? AND at+grain<=?
    GROUP BY grain,kind ORDER BY grain,kind`,
    )
    .all(from, to);
  return { from, to, groups };
}

function retainedEstimate({ from, to, groups }) {
  if (!groups.length) return [];
  let rows = 0,
    bytes = 0;
  const table = [];
  for (const g of groups) {
    const slots = Math.floor(to / g.grain) - Math.ceil(from / g.grain);
    if (slots <= 0) continue;
    const seconds = g.grain === 15000 ? hour : day;
    const scale = (seconds * 1000) / g.grain / slots;
    rows += g.rows * scale;
    bytes += g.payload_bytes * scale;
    table.push(
      `| ${g.kind} | ${g.grain / 1000} | ${slots} | ${g.rows} | ${Math.round(g.rows * scale)} |`,
    );
  }
  return [
    "",
    "按空库起算，原始数据保留 1 小时，分钟和五分钟汇总累积 24 小时。只统计完整时间槽。",
    "",
    "| 对象 | 粒度（秒） | 实测时间槽 | 实测行数 | 一天后保留行数估算 |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...table,
    "",
    `预计保留约 ${Math.round(rows)} 行，指标载荷约 ${(bytes / MiB).toFixed(2)} MiB。未含挂载点快照、行头、索引、空闲页和 WAL。`,
  ];
}

export function dailyEstimate(r) {
  if (
    !["soak", "mixed", "protocol", "baseline", "matrix"].includes(r.scenario) ||
    !["completed", "issues", "interrupted"].includes(r.state) ||
    !Number.isFinite(r.elapsed) ||
    r.elapsed < hour ||
    r.elapsed >= day ||
    !r.activity ||
    (r.scenario === "matrix" ? r.matrix?.length !== 4 : !r.cpu_coverage)
  )
    return [];

  const a = r.activity;
  const requests = Object.values(r.http).reduce((sum, h) => sum + h.count, 0);
  const lines = [
    "",
    "## 24 小时负载估算",
    "",
    `按 ${r.elapsed} 秒实测均速换算，假设设备数、观察者和工作负载不变。原始状态为 ${r.state}。`,
    "延迟、内存峰值、故障和采样完整率仅适用于实测窗口，未验证全天稳定性。",
    "",
    "| 指标 | 实测累计 | 24 小时估算 |",
    "| --- | ---: | ---: |",
  ];
  const add = (name, value, precision = 0) => {
    if (!Number.isFinite(value)) return;
    lines.push(
      `| ${name} | ${value.toFixed(precision)} | ${((value * day) / r.elapsed).toFixed(precision)} |`,
    );
  };
  if (r.scenario === "matrix") {
    add("表内 HTTP 请求", requests);
    add("平台及观察者（核时）", (r.cores * r.elapsed) / hour, 3);
    lines.push("", "按 1、5、10、20 人四档各占四分之一时间估算。");
    return lines;
  }
  add("心跳", a.heartbeats);
  add("last_seen 更新", r.last_seen_writes);
  add("整机样本", a.host_samples);
  add("告警评估", a.alert_evaluations);
  add("表内 HTTP 请求（含命令）", requests);
  add("其中命令提交请求", r.http.command?.count);
  add(
    "控制帧上下行合计（MiB）",
    (a.agent_bytes_in + a.agent_bytes_out) / MiB,
    2,
  );
  add("平台及观察者（核时）", (r.cores * r.elapsed) / hour, 3);
  add(
    "全部 Agent（核时）",
    (r.agent_mean_cores * r.count * r.elapsed) / hour,
    3,
  );
  if (r.interactive) {
    add("终端回显次数", r.interactive.timings.echo.count);
    add("文件往返次数", r.interactive.roundtrips);
    add("校验通过的双向文件数据（MiB）", r.interactive.verified_bytes / MiB, 2);
  }
  if (r.service) {
    add("服务重载并复检次数", r.service.verified);
    add("服务日志读取请求", r.service.logs);
  }
  if (r.history_window) lines.push(...retainedEstimate(r.history_window));
  return lines;
}
