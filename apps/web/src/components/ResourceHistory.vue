<script setup lang="ts">
import {
  computed,
  onMounted,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
  nextTick,
} from "vue";
import { init, use, type ECharts } from "echarts/core";
import { LineChart } from "echarts/charts";
import {
  GridComponent,
  TooltipComponent,
  DataZoomComponent,
  MarkAreaComponent,
  TitleComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import { api } from "../api/client";
import { formatTime } from "../model";

import type { NetworkResponse, NetworkEvent } from "../api/types";
import {
  chartGroups,
  display,
  historyPath,
  linePoints,
  names,
  presets,
  type Period,
  type Kind,
  type HistoryData,
} from "../resource-history";
use([
  LineChart,
  GridComponent,
  TooltipComponent,
  DataZoomComponent,
  MarkAreaComponent,
  TitleComponent,
  CanvasRenderer,
]);
const props = defineProps<{
  device: string;
  kind: Kind;
  resource?: string;
  swapDisabled?: boolean;
  offline?: boolean;
}>();
const period = defineModel<Period>({ default: () => ({ range: "1h" }) });
const result = shallowRef<HistoryData>();
const events = shallowRef<NetworkEvent[]>([]);
const interruptions = computed(() =>
  events.value.filter(
    (e) =>
      result.value &&
      e.recovered_at >= result.value.from &&
      e.detected_at < result.value.to,
  ),
);
const mode = ref<"avg" | "max">("avg");
const error = ref(""),
  warning = ref(""),
  busy = ref(false),
  paused = ref(false),
  start = ref(""),
  end = ref("");
const live = computed(() => "range" in period.value && !paused.value);
const chartEl = ref<HTMLDivElement>();
const fields = computed(
  () => new Map(result.value?.series.map((s) => [s.metric, s])),
);
const groups = computed(() =>
  chartGroups[props.kind].filter(([, keys]) =>
    keys.some((k) => fields.value.has(k)),
  ),
);
const times = computed(() =>
  Array.from(
    new Set(result.value?.series.flatMap((s) => s.points.map((p) => p.at))),
  ).sort((a, b) => a - b),
);
const index = ref(0);
const focus = computed(() => times.value[index.value]);
let generation = 0,
  timer: number,
  observer: ResizeObserver | undefined,
  chart: ECharts | undefined;
const colors = ["#2563eb", "#7c3aed", "#d97706", "#0284c7"];
function localTime(time: number) {
  return new Date(time - new Date(time).getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
}
function select(value: Period) {
  warning.value = "";
  if (
    "from" in value &&
    (!Number.isFinite(value.from + value.to) ||
      value.to <= value.from ||
      value.to > Date.now() + 60000 ||
      value.from < Date.now() - 604860000 ||
      value.to - value.from > 604800000)
  ) {
    warning.value = "请选择最近七天以内的有效起止时间。";
    return;
  }
  paused.value = false;
  period.value = value;
}
function toggle() {
  if (!("range" in period.value)) {
    select({ range: "1h" });
    return;
  }
  paused.value = !paused.value;
  if (paused.value) {
    generation++;
    busy.value = false;
  } else void refresh();
}
function locate(time: number) {
  let i = times.value.length - 1;
  while (i > 0 && times.value[i] > time) i--;
  index.value = Math.max(0, i);
  const stamp = focus.value;
  if (chart && stamp != null) {
    const x = chart.convertToPixel({ xAxisIndex: 0 }, stamp);
    chart.dispatchAction({ type: "showTip", x, y: 80 });
  }
}
async function refresh(reset = false) {
  if (document.hidden || (!reset && (busy.value || !live.value))) return;
  const token = ++generation;
  if (reset) {
    result.value = undefined;
    events.value = [];
    clearChart();
  }
  busy.value = true;
  try {
    const data = await api.request<HistoryData>(
      historyPath(props.device, props.kind, props.resource, period.value),
    );
    if (token !== generation) return;
    result.value = data;
    error.value = "";
    if (reset || !start.value) {
      start.value = localTime(data.from);
      end.value = localTime(data.to);
    }
    index.value = Math.max(0, times.value.length - 1);
    if (
      props.kind === "host" ||
      props.kind === "traffic" ||
      props.kind === "network"
    ) {
      void api
        .request<NetworkResponse>(
          "/devices/" + encodeURIComponent(props.device) + "/network",
        )
        .then((n) => {
          if (token === generation) {
            events.value = n.events;
            draw();
          }
        })
        .catch(() => {
          if (token === generation) events.value = [];
        });
    }
    await nextTick();
    if (token === generation) draw();
  } catch (e) {
    if (token === generation) {
      result.value = undefined;
      events.value = [];
      clearChart();
      error.value = e instanceof Error ? e.message : "历史数据读取失败";
    }
  } finally {
    if (token === generation) busy.value = false;
  }
}
function clearChart() {
  observer?.disconnect();
  chart?.dispose();
  chart = undefined;
}
function draw() {
  const container = chartEl.value,
    d = result.value;
  if (!container || !groups.value.length || !d) {
    clearChart();
    return;
  }
  if (!chart) {
    chart = init(container);
    observer = new ResizeObserver(() => chart?.resize());
    observer.observe(container);
    chart.on("datazoom", (evt: unknown) => {
      const { start, end } = evt as { start?: number; end?: number };
      if (start == null || end == null || !result.value) return;
      const { from, to } = result.value;
      const at = (v: number) => Math.round(from + (v * (to - from)) / 100);
      if (end > start) select({ from: at(start), to: at(end) });
    });
  }
  const list = groups.value;
  const band = 190;
  const series = list.flatMap(([, keys], i) =>
    keys
      .filter((k) => fields.value.has(k))
      .map((key, j) => {
        const s = fields.value.get(key)!;
        return {
          type: "line",
          name: names[key],
          xAxisIndex: i,
          yAxisIndex: i,
          animation: false,
          showSymbol: d.step_ms === 0 || s.points.length < 20,
          symbol: "circle",
          symbolSize: 6,
          connectNulls: false,
          lineStyle: {
            width: 2,
            type: key === "cpu_count" ? "dashed" : "solid",
          },
          itemStyle: { color: colors[keys.indexOf(key)] },
          data: linePoints(s.points, d.step_ms, mode.value),
          tooltip: { valueFormatter: (v: number) => display(key, v) },
          markArea:
            j === 0
              ? {
                  silent: true,
                  itemStyle: { color: "rgba(202,103,24,.11)" },
                  data: interruptions.value.map((e) => [
                    { xAxis: Math.max(d.from, e.detected_at) },
                    { xAxis: Math.min(d.to, e.recovered_at) },
                  ]),
                }
              : undefined,
        };
      }),
  );
  chart.setOption(
    {
      animation: false,
      title: list.map(([title, keys], i) => ({
        left: 0,
        top: i * band,
        text: title,
        subtext: keys
          .filter((k) => fields.value.has(k))
          .map((k) => `{c${keys.indexOf(k)}|● ${names[k]}}`)
          .join("  "),
        itemGap: 5,
        textStyle: { fontSize: 14, color: "#23384a" },
        subtextStyle: {
          rich: Object.fromEntries(
            colors.map((color, i) => ["c" + i, { color, fontSize: 11 }]),
          ),
        },
      })),
      grid: list.map((_, i) => ({
        top: i * band + 52,
        left: 78,
        right: 18,
        height: 104,
      })),
      tooltip: {
        trigger: "axis",
        confine: true,
        renderMode: "richText",
        axisPointer: { type: "line" },
      },
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      xAxis: list.map((_, i) => ({
        gridIndex: i,
        type: "time",
        min: d.from,
        max: d.to,
        splitNumber: container.clientWidth < 560 ? 3 : 6,
        axisLabel: { hideOverlap: true },
      })),
      yAxis: list.map(([, keys], i) => ({
        gridIndex: i,
        type: "value",
        min: 0,
        max: keys[0].endsWith("_percent") ? 100 : undefined,
        splitNumber: 3,
        axisLabel: {
          fontSize: 10,
          formatter: (v: number) =>
            display(keys[0], v).replace(" 包/s", "").replace("/s", ""),
        },
      })),
      dataZoom: [
        {
          type: "slider",
          xAxisIndex: list.map((_, i) => i),
          realtime: false,
          bottom: 6,
          height: 25,
          filterMode: "none",
          brushSelect: true,
        },
      ],
      series,
    },
    true,
  );
}
function resume() {
  if (!document.hidden) void refresh(!result.value);
}
watch(
  [period, () => props.device, () => props.kind, () => props.resource],
  () => void refresh(true),
);
watch(mode, draw);
onMounted(() => {
  document.addEventListener("visibilitychange", resume);
  void refresh(true);
  timer = window.setInterval(
    () => void refresh(),
    props.kind === "mounts" ? 60000 : 15000,
  );
});
onBeforeUnmount(() => {
  generation++;
  clearInterval(timer);
  document.removeEventListener("visibilitychange", resume);
  clearChart();
});
</script>
<template>
  <section class="panel trends" aria-label="历史监控">
    <header class="tools">
      <h3>
        {{
          kind === "traffic"
            ? "收发速率趋势"
            : kind === "network"
              ? "连接与报文历史"
              : kind === "host"
                ? "性能趋势"
                : kind === "mounts"
                  ? "容量与 inode 趋势"
                  : kind === "disks"
                    ? "磁盘 I/O 趋势"
                    : "接口流量趋势"
        }}
      </h3>
      <div class="tools">
        <button
          v-for="(name, key) in presets"
          :key="key"
          class="button secondary small"
          :aria-pressed="'range' in period && period.range === key"
          @click="select({ range: key })"
        >
          {{ name }}
        </button>
        <button class="button secondary small" @click="toggle">
          {{ live ? "暂停刷新" : "range" in period ? "继续刷新" : "回到实时" }}
        </button>
      </div>
    </header>
    <div class="tools">
      <details>
        <summary>自定义时间</summary>
        <form
          class="tools"
          @submit.prevent="
            select({ from: Date.parse(start), to: Date.parse(end) })
          "
        >
          <input
            v-model="start"
            type="datetime-local"
            aria-label="开始时间"
            required
          />
          <input
            v-model="end"
            type="datetime-local"
            aria-label="结束时间"
            required
          />
          <button class="button small">查看区间</button>
        </form>
      </details>
      <select v-if="kind !== 'mounts'" v-model="mode" aria-label="曲线统计">
        <option value="avg">区间均值</option>
        <option value="max">区间峰值</option>
      </select>
      <span v-if="busy" role="status">正在读取…</span>
    </div>
    <p v-if="warning || error" role="alert" class="notice warning">
      {{ warning || error }}
    </p>
    <template v-if="result">
      <p class="muted">
        {{ formatTime(result.from) }} 至 {{ formatTime(result.to) }} ·
        {{
          result.step_ms
            ? `每 ${result.step_ms / 1000} 秒一组`
            : "按实际采集时间"
        }}
        · {{ live ? "自动刷新" : "已固定时间" }} · 平台接收时间
        <span v-if="result.source">
          ·
          {{
            result.source === "mixed"
              ? "Agent 和 SSH"
              : result.source === "ssh"
                ? "SSH"
                : "Agent"
          }}</span
        >
      </p>
      <p
        v-if="result.storage === 'degraded' || result.truncated"
        class="notice warning"
      >
        历史存储受限或结果已截断，区间可能不完整。
      </p>
      <p v-if="offline" class="notice neutral">
        当前没有实时读数，下方仅展示保留的历史。
      </p>
      <p v-if="swapDisabled" class="muted">当前未启用 Swap。</p>
      <p v-if="kind === 'host' && !fields.has('read_iops')" class="muted">
        暂无整机磁盘 I/O 数据。需支持明细的 Agent、连续采样及可识别的磁盘拓扑。
      </p>
      <p v-if="!result.series.length" class="notice neutral">
        此区间暂无有效样本。未采集的时段保留空白。
      </p>
      <template v-else>
        <p v-if="kind === 'interfaces'" class="traffic">
          有效区间接收
          {{ display("total_bytes", fields.get("rx_bytes_per_sec")?.bytes) }} ·
          发送
          {{ display("total_bytes", fields.get("tx_bytes_per_sec")?.bytes) }} ·
          缺测时段未外推
        </p>
        <p v-if="interruptions.length" class="muted">
          浅橙色为 Agent
          记录的连接中断或重启时段，设备时钟可能有偏差。最近一次记录于平台
          {{ formatTime(interruptions[0].received_at) }} 收到。
        </p>
        <p class="muted">
          {{
            kind === "mounts"
              ? "各点是成功采集的快照。"
              : "数据缺口不代表设备断网。"
          }}
          拖动图底部滑块放大区间，使用读数时间滑块逐点读取。
        </p>
        <div class="readout" v-if="times.length">
          <label class="tools" v-if="times.length"
            >读数时间 {{ formatTime(focus)
            }}<input
              type="range"
              min="0"
              :max="times.length - 1"
              :value="index"
              @input="
                locate(times[Number(($event.target as HTMLInputElement).value)])
              "
          /></label>

          <div class="readings">
            <span v-for="series in result.series" :key="series.metric">
              {{ names[series.metric] }}
              <b>{{
                display(
                  series.metric,
                  series.points.find((p) => p.at === focus)?.[mode],
                )
              }}</b>
              {{
                kind === "mounts"
                  ? series.count + " 个快照"
                  : "覆盖 " +
                    (
                      (100 * series.covered_ms) /
                      (result.to - result.from)
                    ).toFixed(1) +
                    "%"
              }}
            </span>
          </div>
        </div>
        <div
          v-if="groups.length"
          ref="chartEl"
          class="plot"
          :style="{ height: groups.length * 190 + 44 + 'px' }"
          role="img"
          aria-label="联动历史曲线，数值见下表"
        />
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th>指标</th>
                <th>选中</th>
                <th>最近读数</th>
                <th>平均</th>
                <th>最低</th>
                <th>峰值 · 点击定位</th>
                <th>{{ kind === "mounts" ? "快照数" : "覆盖率" }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in result.series" :key="s.metric">
                <th>
                  {{ names[s.metric]
                  }}<small v-if="s.delta != null">
                    · 区间新增 {{ s.delta }}</small
                  >
                </th>
                <td data-label="选中">
                  {{
                    display(
                      s.metric,
                      s.points.find((p) => p.at === focus)?.[mode],
                    )
                  }}
                </td>
                <td data-label="最近读数">
                  {{ display(s.metric, s.last)
                  }}<small>{{ formatTime(s.last_at) }}</small>
                </td>
                <td data-label="平均">{{ display(s.metric, s.avg) }}</td>
                <td data-label="最低">{{ display(s.metric, s.min) }}</td>
                <td data-label="峰值 · 点击定位">
                  <button class="text-button" @click="locate(s.peak_at)">
                    {{ display(s.metric, s.max)
                    }}<small>{{ formatTime(s.peak_at) }}</small>
                  </button>
                </td>
                <td :data-label="kind === 'mounts' ? '快照数' : '覆盖率'">
                  {{
                    kind === "mounts"
                      ? s.count
                      : (
                          (100 * s.covered_ms) /
                          (result.to - result.from)
                        ).toFixed(1) + "%"
                  }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </template>
  </section>
</template>
<style scoped>
.trends {
  overflow: clip;
  display: grid;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  padding: 20px;
}
.tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: space-between;
}
summary {
  cursor: pointer;
  color: var(--accent);
}
.tools [aria-pressed="true"] {
  background: var(--accent);
  color: white;
}
.tools input,
.tools select {
  max-width: 100%;
  width: auto;
}
.tools input[type="range"] {
  flex: 1;
  min-width: 130px;
  accent-color: var(--accent);
}
.readout {
  position: sticky;
  top: var(--topbar-height, 56px);
  z-index: 2;
  background: var(--surface);
  border-block: 1px solid var(--border);
  padding: 6px 0;
  font-size: var(--text-xs);
}
.readings {
  display: flex;
  gap: 16px;
  overflow-x: auto;
  white-space: nowrap;
  color: var(--text-secondary);
}
.readings b {
  color: var(--text-primary);
}
.plot,
.scroll {
  width: 100%;
  min-width: 0;
  overflow: auto;
}
table {
  width: 100%;
  font-variant-numeric: tabular-nums;
  border-collapse: collapse;
}
th,
td {
  white-space: nowrap;
  text-align: left;
  border-bottom: 1px solid var(--border);
  padding: 9px;
}
small {
  display: block;
  color: var(--muted);
}
.traffic {
  color: var(--accent);
  font-weight: 600;
}
@media (max-width: 600px) {
  table,
  tbody,
  tr {
    display: block;
    width: 100%;
  }
  thead {
    display: none;
  }
  tr {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    margin-bottom: 14px;
    padding: 10px 0;
    border-bottom: 1px solid var(--border);
  }
  th,
  td {
    display: block;
    min-width: 0;
    padding: 0;
    border: none;
    white-space: normal;
    overflow-wrap: anywhere;
    font-size: 12px;
  }
  th {
    grid-column: 1/-1;
    color: var(--navy);
    font-size: 14px;
  }
  td::before {
    display: block;
    content: attr(data-label);
    color: var(--muted);
    font-size: var(--text-xs);
  }
  .trends {
    padding: 12px;
  }
  .tools,
  details,
  form {
    min-width: 0;
    max-width: 100%;
  }
}
</style>
