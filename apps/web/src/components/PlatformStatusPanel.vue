<script setup lang="ts">
import {
  computed,
  ref,
  shallowRef,
  onBeforeUnmount,
  onMounted,
  watch,
} from "vue";
import { api } from "../api/client";
type Point = {
  at: number;
  rss: number;
  cpu_cores: number;
  loop_p99_ms: number;
  requests: number;
  in_bytes: number;
  out_bytes: number;
};
type Status = {
  started_at: number;
  at: number;
  minutes: number;
  latest: Point | null;
  timeline: Point[];
  devices: { online: number; total: number; ssh: number; connections: number };
  terminals: number;
  transfers: number;
  inflight: number;
  rss: number;
  heap: number;
  external: number;
  alerts: { active: number; rules: number; degraded: boolean };
  tasks: { queued: number; unknown: number };
  history: {
    state: string;
    rows: number;
    peak_rows: number;
    bytes: number;
    written: number;
    dropped: number;
    unconfirmed: number;
    expired: boolean;
    trimmed: number;
    used_bytes: number;
    pending: number;
    failures: number;
  };
  activity: Record<string, number>;
  storage: {
    at: number;
    free: number | null;
    fleet: number | null;
    fleet_wal: number | null;
    metrics: number | null;
    metrics_wal: number | null;
  };
  routes: Array<{
    route: string;
    requests: number;
    errors: number;
    limited: number;
    p50_ms: number;
    p95_ms: number;
    p99_ms: number;
  }>;
};
const open = ref(false),
  minutes = ref(60),
  data = shallowRef<Status>(),
  error = ref(false),
  busy = ref(false);
const windows = [
  [1, "1 分钟"],
  [5, "5 分钟"],
  [60, "1 小时"],
  [1440, "24 小时"],
] as const;
const alerts = ref<string[]>([]),
  growth = ref<string>();
let timer: ReturnType<typeof setTimeout> | undefined,
  controller: AbortController | undefined,
  retry = 15000;
function size(bytes?: number | null) {
  if (bytes == null) return "—";
  const unit = Math.min(
    3,
    Math.floor(Math.log2(Math.max(1, Math.abs(bytes))) / 10),
  );
  return (
    (bytes / 1024 ** unit).toFixed(unit ? 1 : 0) +
    " " +
    ["B", "KiB", "MiB", "GiB"][unit]
  );
}
const disk = (d: Status) => {
  const { fleet, metrics, fleet_wal, metrics_wal } = d.storage;
  return fleet == null ||
    metrics == null ||
    fleet_wal == null ||
    metrics_wal == null
    ? null
    : fleet + metrics + fleet_wal + metrics_wal;
};
function update(d: Status) {
  const prev = data.value,
    notes: string[] = [];
  const available = d.storage.free;
  if (available == null) notes.push("无法读取磁盘空间");
  else if (available < 512 * 1024 ** 2)
    notes.push("可用空间不足 512 MiB，请检查数据目录");
  if (d.activity.terminal_incomplete! > 0)
    notes.push(
      "本次启动后有 " +
        d.activity.terminal_incomplete +
        " 个终端会话审计不完整，请核对录制记录",
    );
  if (d.history.state !== "ok" || d.history.expired)
    notes.push("历史写入或过期清理滞后");
  if (d.history.rows >= 4096) notes.push("历史样本积压已达队列容量的一半");
  if (d.alerts.degraded) notes.push("最近一分钟有告警处理失败");
  if ((d.latest?.loop_p99_ms ?? 0) > 100)
    notes.push("事件循环延迟 P99 超过 100 ms");
  if (d.tasks.unknown) notes.push("存在执行结果不明的任务，请核实后再操作");
  if (!prev || prev.started_at !== d.started_at) growth.value = undefined;
  else {
    const a = disk(prev),
      b = disk(d);
    if (a != null && b != null && d.storage.at > prev.storage.at)
      growth.value = (b > a ? "+" : "") + size(b - a);
    if (
      prev.devices.online - d.devices.online >=
      Math.max(3, prev.devices.online * 0.2)
    )
      notes.push("多台 Agent 同时离线");
    if (d.activity.rollbacks! > prev.activity.rollbacks!)
      notes.push("主库事务出现回滚，请核对任务与终端审计记录");
  }
  alerts.value = notes;
  data.value = d;
}
function halt() {
  clearTimeout(timer);
  controller?.abort();
  controller = undefined;
  busy.value = false;
}
async function refresh() {
  if (!open.value || document.hidden || controller) return;
  clearTimeout(timer);
  const task = new AbortController();
  controller = task;
  busy.value = true;
  try {
    const result = await api.request<Status>(
      "/settings/platform-status?minutes=" + minutes.value,
      { signal: task.signal },
    );
    if (task.signal.aborted) return;
    update(result);
    error.value = false;
    retry = 15000;
  } catch {
    if (task.signal.aborted) return;
    data.value = undefined;
    error.value = true;
    retry = Math.min(retry * 2, 120000);
  } finally {
    if (task === controller) {
      controller = undefined;
      busy.value = false;
      if (open.value && !document.hidden) timer = setTimeout(refresh, retry);
    }
  }
}
function resume() {
  halt();
  if (open.value && !document.hidden) void refresh();
}
watch([open, minutes], () => {
  data.value = undefined;
  error.value = false;
  retry = 15000;
  resume();
});
onMounted(() => document.addEventListener("visibilitychange", resume));
onBeforeUnmount(() => {
  document.removeEventListener("visibilitychange", resume);
  halt();
});
const graphs = computed(() => {
  const d = data.value;
  if (!d) return [];
  const plot = (label: string, key: keyof Point, current: string) => {
    const max = Math.max(...d.timeline.map((p) => p[key]), 0.001);
    const points = d.timeline
      .map((p, i) =>
        [
          (i * 300) / Math.max(d.timeline.length - 1, 1),
          40 - (38 * p[key]) / max,
        ].join(","),
      )
      .join(" ");
    return { label, current, points };
  };
  return [
    plot(
      "CPU 占用",
      "cpu_cores",
      d.latest ? d.latest.cpu_cores.toFixed(2) + " 核" : "—",
    ),
    plot("常驻内存", "rss", size(d.rss)),
    plot(
      "循环延迟 P99",
      "loop_p99_ms",
      d.latest ? d.latest.loop_p99_ms + " ms" : "—",
    ),
  ];
});
const time = (ms: number) =>
  new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
</script>
<template>
  <section class="panel platform" aria-label="平台运行状态">
    <header>
      <div>
        <h2>平台运行状态</h2>
        <span class="muted">{{
          data
            ? "更新于 " +
              time(data.at) +
              " · 已运行 " +
              Math.floor((data.at - data.started_at) / 60000) +
              " 分钟"
            : "查看资源、连接、存储与慢请求"
        }}</span>
      </div>
      <button
        class="button secondary small"
        :aria-expanded="open"
        @click="open = !open"
      >
        {{ open ? "收起" : "查看运行状态" }}
      </button>
    </header>
    <div v-if="open" class="details">
      <div class="controls">
        <div role="group" aria-label="统计窗口">
          <button
            v-for="[n, label] of windows"
            :key="n"
            :aria-pressed="minutes === n"
            @click="minutes = n"
          >
            {{ label }}
          </button>
        </div>
        <button
          class="button secondary small"
          :disabled="busy"
          @click="refresh"
        >
          刷新
        </button>
      </div>
      <p v-if="error" role="alert" class="notice warning">
        无法获取平台状态，请检查权限或稍后重试。
      </p>
      <p v-else-if="!data" role="status">正在读取平台状态…</p>
      <template v-if="data">
        <div v-if="alerts.length" class="notice warning" role="status">
          <p v-for="a of alerts" :key="a">{{ a }}</p>
        </div>
        <div class="summary">
          <strong :class="{ caution: alerts.length }">{{
            alerts.length ? "需要关注" : "运行正常"
          }}</strong
          ><span
            >Agent 在线 {{ data.devices.online }} /
            {{ data.devices.total - data.devices.ssh }}</span
          ><span>SSH 设备 {{ data.devices.ssh }}</span
          ><span>终端 {{ data.terminals }}</span
          ><span>传输 {{ data.transfers }}</span
          ><span>活动告警 {{ data.alerts.active }}</span>
        </div>
        <div class="graphs">
          <div v-for="g of graphs" :key="g.label">
            <span>{{ g.label }}</span
            ><b>{{ g.current }}</b>
            <svg
              v-if="data.timeline.length > 1"
              viewBox="0 0 300 44"
              preserveAspectRatio="none"
              role="img"
              :aria-label="g.label + '分钟峰值趋势'"
            >
              <polyline
                :points="g.points"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                vector-effect="non-scaling-stroke"
              />
            </svg>
            <small v-else>正在积累趋势数据</small>
          </div>
        </div>
        <small
          >数值约每 5 秒采样，曲线显示每分钟峰值。{{
            data.timeline.length
              ? time(data.timeline[0]!.at) + " 至 " + time(data.at)
              : "尚无分钟记录"
          }}。页面每 15 秒刷新。</small
        >
        <div class="facts">
          <article>
            <h3>数据目录</h3>
            <p>
              主库 {{ size(data.storage.fleet) }} · WAL
              {{ size(data.storage.fleet_wal) }}
            </p>
            <p>
              历史库 {{ size(data.storage.metrics) }} · WAL
              {{ size(data.storage.metrics_wal) }}
            </p>
            <p>
              可用 {{ size(data.storage.free)
              }}<span v-if="growth"> · 较上次 {{ growth }}</span>
            </p>
          </article>
          <article>
            <h3>历史采样</h3>
            <p>
              待确认 {{ data.history.rows }} 条 · {{ size(data.history.bytes) }}
            </p>
            <p>
              写入 {{ data.history.written }} · 清理 {{ data.history.trimmed }}
            </p>
            <p>
              丢弃 {{ data.history.dropped }} · 结果未知
              {{ data.history.unconfirmed }}
            </p>
          </article>
          <article>
            <h3>连接与任务</h3>
            <p>
              Agent 收 {{ size(data.activity.agent_bytes_in) }} · 发
              {{ size(data.activity.agent_bytes_out) }}
            </p>
            <p>
              排队 {{ data.tasks.queued }} · 结果未知 {{ data.tasks.unknown }}
            </p>
            <p>
              终端审计 {{ data.activity.terminal_records }} 条 · 事务回滚
              {{ data.activity.rollbacks }}
            </p>
          </article>
        </div>
        <h3>请求耗时</h3>
        <small
          >按 P95 排序，显示最慢的 10 条路由。分位数为近似值，最多统计近 60
          分钟。累计计数在平台重启后归零。</small
        >
        <div class="routes" tabindex="0" role="region" aria-label="路由耗时">
          <table>
            <thead>
              <tr>
                <th>路由</th>
                <th>请求</th>
                <th>5xx</th>
                <th>429</th>
                <th>P50</th>
                <th>P95</th>
                <th>P99</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in data.routes.slice(0, 10)" :key="row.route">
                <td>{{ row.route }}</td>
                <td data-title="请求">{{ row.requests }}</td>
                <td data-title="5xx">{{ row.errors }}</td>
                <td data-title="429">{{ row.limited }}</td>
                <td data-title="P50">{{ row.p50_ms }} ms</td>
                <td data-title="P95">{{ row.p95_ms }} ms</td>
                <td data-title="P99">{{ row.p99_ms }} ms</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </div>
  </section>
</template>
<style scoped>
.platform {
  padding: 22px;
  margin-bottom: 20px;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}
header,
.controls,
.summary {
  display: flex;
  align-items: center;
  gap: 10px 18px;
  flex-wrap: wrap;
}
header,
.controls {
  justify-content: space-between;
}
.details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  margin-top: 20px;
}
.controls div {
  display: flex;
  flex-wrap: wrap;
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 3px;
}
.controls div button {
  padding: 6px 10px;
  border: none;
  background: transparent;
  color: var(--navy);
  border-radius: 5px;
}
.controls button[aria-pressed="true"] {
  color: white;
  background: var(--teal);
}
strong,
svg {
  color: var(--teal);
}
.graphs,
.facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
  gap: 12px;
}
.graphs div,
article {
  padding: 14px 16px;
  border: 1px solid var(--border);
  border-radius: 9px;
}
.graphs div {
  background: #f6faf9;
}
.graphs b {
  display: block;
  font-size: 23px;
  font-variant-numeric: tabular-nums;
}
svg,
.graphs small {
  display: block;
  height: 44px;
  width: 100%;
  margin-top: 10px;
}
article p {
  margin: 5px 0 0;
  color: #405569;
}
h3 {
  font-size: 15px;
}
small {
  color: #586b7b;
}
.routes {
  overflow: auto;
}
table {
  width: 100%;
  font-variant-numeric: tabular-nums;
  border-collapse: collapse;
}
th,
td {
  text-align: right;
  padding: 8px;
  white-space: nowrap;
  border-bottom: 1px solid var(--border);
}
th:first-child,
td:first-child {
  text-align: left;
}
.caution {
  color: #96570f;
}
@media (max-width: 600px) {
  .graphs small {
    height: auto;
  }
  .controls {
    gap: 6px;
  }
  table,
  tbody {
    display: block;
  }
  thead {
    position: absolute;
    clip-path: inset(50%);
    width: 1px;
    height: 1px;
    overflow: hidden;
  }
  tr {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    padding: 10px 0;
    border-top: 1px solid var(--border);
  }
  td {
    padding: 3px 4px;
    white-space: normal;
    text-align: left;
    font-size: 13px;
    border: 0;
  }
  td:first-child {
    grid-column: 1/-1;
    font-weight: 600;
  }
  td[data-title]::before {
    content: attr(data-title);
    display: block;
    color: #596c80;
    font-size: 12px;
  }
  .platform {
    padding: 14px;
  }
  .controls div button {
    padding: 6px 7px;
  }
}
</style>
