<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, watch } from "vue";
import { init, use, type ECharts } from "echarts/core";
import { BarChart, LineChart } from "echarts/charts";
import {
  TooltipComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import { historyPath, type HistoryData, type Kind } from "../resource-history";
import { api } from "../api/client";
import type { Overview, Alert } from "../alerts";
use([
  BarChart,
  LineChart,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TooltipComponent,
  CanvasRenderer,
]);
const props = defineProps<{ buckets?: Overview["buckets"]; item?: Alert }>();
const emit = defineEmits<{ pick: [history: boolean, index: number] }>();
const el = ref<HTMLElement>(),
  note = ref("");
let chart: ECharts | undefined,
  resize: ResizeObserver | undefined,
  seq = 0;
const metrics: Record<string, [Kind, string]> = {
  cpu: ["host", "cpu_percent"],
  memory: ["host", "memory_percent"],
  swap: ["host", "swap_percent"],
  capacity: ["mounts", "used_percent"],
  inode: ["mounts", "inode_percent"],
  free: ["mounts", "available_bytes"],
  load: ["host", "load_5"],
  rx: ["interfaces", "rx_bytes_per_sec"],
  tx: ["interfaces", "tx_bytes_per_sec"],
  retransmits: ["network", "retransmits"],
};
async function render() {
  const revision = ++seq;
  const a = props.item,
    b = props.buckets;
  if (!chart) return;
  let series: object[] = [],
    times: number[] = [],
    step = 0;
  const prev = chart;
  note.value = "";
  chart.clear();
  if (b) {
    times = b.map((p) => p.at);
    step = (times[1] ?? 0) - (times[0] ?? 0);
    series = [
      {
        name: "产生",
        type: "bar",
        data: b.map((p) => p.opened),
        barMaxWidth: 16,
      },
      {
        name: "恢复",
        type: "bar",
        data: b.map((p) => p.recovered),
        barMaxWidth: 16,
      },
    ];
  } else if (a && metrics[a.kind]) {
    const [kind, key] = metrics[a.kind]!;
    try {
      const hist = await api.request<HistoryData>(
        historyPath(a.device_id, kind, a.subject || undefined, {
          range: "24h",
        }),
      );
      if (revision !== seq) return;
      const points = hist.series.find((s) => s.metric === key)?.points ?? [];
      step = hist.step_ms;
      const cores = new Map(
        hist.series
          .find((s) => s.metric === "cpu_count")
          ?.points.map((p) => [p.at, p.avg]),
      );
      const map = new Map(points.map((p) => [p.at, p.avg]));
      const start = points[0]?.at ?? 0,
        end = points.at(-1)?.at ?? 0;
      if (!start || !step) {
        note.value = "最近 24 小时无有效历史样本";
        return;
      }
      times = Array.from(
        { length: Math.min(720, Math.floor((end - start) / step) + 1) },
        (_, i) => start + i * step,
      );
      const data = times.map((at) => {
        const n = map.get(at);
        if (n !== undefined && a.kind === "free")
          return Number((n / 1e9).toFixed(2));
        if (n !== undefined && a.kind === "load") {
          const cpu = cores.get(at);
          return cpu ? Number((n / cpu).toFixed(2)) : null;
        }
        return n === undefined
          ? null
          : Number(
              (a.kind === "memory"
                ? 100 - n
                : kind === "interfaces"
                  ? n / 1048576
                  : n
              ).toFixed(2),
            );
      });
      series = [
        {
          type: "line",
          name: "最近 24 小时均值",
          showSymbol: kind === "mounts",
          data,
          markLine: {
            symbol: "none",
            data: [
              { yAxis: a.rule.warning, lineStyle: { color: "#c57f18" } },
              ...(a.rule.critical === null
                ? []
                : [
                    { yAxis: a.rule.critical, lineStyle: { color: "#c24335" } },
                  ]),
            ],
          },
        },
      ];
    } catch {
      if (revision === seq) note.value = "暂时无法读取趋势";
      return;
    }
  } else {
    note.value = "此项以状态时间线为准";
    return;
  }
  const accent = getComputedStyle(prev.getDom())
    .getPropertyValue("--accent")
    .trim();
  prev.setOption({
    animation: false,
    grid: { top: 40, left: 40, right: 35, bottom: 32 },
    color: b ? ["#eab266", accent] : [accent],
    legend: { right: 5, top: 0, itemWidth: 10, itemHeight: 10 },
    tooltip: { trigger: "axis", renderMode: "richText" },
    xAxis: {
      type: "category",
      data: times.map((t) =>
        new Date(t).toLocaleString(
          "zh-CN",
          step >= 86400000
            ? { month: "numeric", day: "numeric" }
            : { hour: "2-digit", minute: "2-digit" },
        ),
      ),
      axisLabel: { hideOverlap: true },
      axisLine: { lineStyle: { color: "#a6b3bf" } },
    },
    yAxis: {
      type: "value",
      minInterval: b ? 1 : undefined,
      splitNumber: 4,
      splitLine: { lineStyle: { color: "#edf0f4" } },
    },
    series,
  });
}
onMounted(() => {
  if (!el.value || typeof ResizeObserver === "undefined") return;
  chart = init(el.value);
  chart.on("click", (params) => {
    if (props.buckets) emit("pick", params.seriesIndex === 1, params.dataIndex);
  });
  resize = new ResizeObserver(() => chart?.resize());
  resize.observe(el.value);
  void render();
});
watch([() => props.buckets, () => props.item?.id], render);
onBeforeUnmount(() => {
  seq++;
  resize?.disconnect();
  chart?.dispose();
});
</script>
<template>
  <small v-if="note" class="muted">{{ note }}</small>
  <div
    ref="el"
    :style="{ height: note ? '0' : '205px', minWidth: '0', width: '100%' }"
  ></div>
</template>
