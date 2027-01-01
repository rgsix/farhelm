<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { api } from "../api/client";
import type { DeviceHost } from "../api/types";
import { diskBytes } from "../disk";
import { formatTime } from "../model";

const props = defineProps<{
  host: DeviceHost;
  deviceId: string;
  compact?: boolean;
}>();
const emit = defineEmits<{ changed: [] }>();
const labels = {
  current: "Agent 实时采集",
  snapshot: "SSH 快照",
  offline: "Agent 离线",
  unsupported: "Agent 未启用采集",
  waiting: "等待采样",
  on_demand: "SSH 按需采集",
  stale: "快照已过期",
};
const status = computed(() => labels[props.host.status]);
const available = computed(
  () => props.host.status === "current" || props.host.status === "snapshot",
);
const metrics = computed(() => (available.value ? props.host.metrics : null));
const system = computed(() => (available.value ? props.host.system : null));
const usage = computed(() => {
  const m = metrics.value;
  if (!m) return [];
  const used =
    m.memory_available_bytes == null
      ? null
      : m.memory_total_bytes - m.memory_available_bytes;
  return [
    {
      label: "CPU",
      percent: m.cpu_percent,
      detail: system.value?.cpu_count + " 个逻辑核",
    },
    {
      label: "内存",
      percent: used == null ? null : (used / m.memory_total_bytes) * 100,
      detail:
        (used == null ? "—" : diskBytes(used)) +
        " / " +
        diskBytes(m.memory_total_bytes),
    },
  ];
});
function speed(bytes: number | null) {
  return bytes == null ? "—" : diskBytes(bytes) + "/s";
}
function uptime(seconds: number) {
  const days = Math.floor(seconds / 86400),
    hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  if (days) return days + " 天 " + hours + " 小时";
  if (hours) return hours + " 小时 " + minutes + " 分钟";
  return minutes ? minutes + " 分钟" : seconds + " 秒";
}
const busy = ref(false);
const error = ref("");
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});
async function collect() {
  if (props.compact || props.host.source !== "ssh" || busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await api.request(
      "/devices/" + encodeURIComponent(props.deviceId) + "/metrics/collect",
      {
        method: "POST",
        body: { v: 1 },
        timeoutMs: 25000,
      },
    );
    // The parent refreshes the authorized device, including current routing and permissions.
    if (!disposed) emit("changed");
  } catch (e) {
    if (!disposed)
      error.value = e instanceof Error ? e.message : "未能采集资源快照。";
  } finally {
    if (!disposed) busy.value = false;
  }
}
</script>

<template>
  <div
    v-if="compact"
    class="summary"
    :title="
      host.checked_at == null
        ? status
        : status + ' · ' + formatTime(host.checked_at)
    "
  >
    <template v-if="metrics">
      <div v-for="row in usage" :key="row.label" class="mini">
        <span>{{ row.label }}</span>
        <span class="track" aria-hidden="true"
          ><i :style="{ width: (row.percent ?? 0) + '%' }"
        /></span>
        <b>{{ row.percent == null ? "—" : row.percent.toFixed(1) + "%" }}</b>
      </div>
      <div class="speeds">
        <span aria-label="接收">↓ {{ speed(metrics.rx_bytes_per_sec) }}</span>
        <span aria-label="发送">↑ {{ speed(metrics.tx_bytes_per_sec) }}</span>
      </div>
      <small v-if="host.source === 'ssh'"
        >SSH 快照 · {{ formatTime(host.checked_at) }}</small
      >
    </template>
    <small v-else>{{ status }}</small>
  </div>
  <section v-else class="panel resources" aria-label="服务器资源">
    <header>
      <h3>服务器资源</h3>
      <span class="source" :class="{ live: host.status === 'current' }">
        {{ status
        }}<template v-if="host.checked_at != null">
          · {{ formatTime(host.checked_at) }}</template
        >
      </span>
      <button
        v-if="host.source === 'ssh'"
        class="button secondary small"
        :disabled="busy"
        @click="collect"
      >
        {{ busy ? "正在采集…" : "采集快照" }}
      </button>
    </header>
    <p v-if="error" class="notice danger" role="alert">{{ error }}</p>
    <template v-if="metrics && system">
      <div class="readings">
        <div v-for="row in usage" :key="row.label" class="reading">
          <span>{{ row.label }}</span>
          <strong>{{
            row.percent == null ? "—" : row.percent.toFixed(1) + "%"
          }}</strong>
          <span class="track" aria-hidden="true"
            ><i :style="{ width: (row.percent ?? 0) + '%' }"
          /></span>
          <small>{{ row.detail }}</small>
        </div>
        <div class="reading">
          <span>平均负载</span>
          <strong>{{ metrics.load[0].toFixed(2) }}</strong>
          <small>1 分钟</small>
          <small
            >5 分钟 {{ metrics.load[1].toFixed(2) }} · 15 分钟
            {{ metrics.load[2].toFixed(2) }}</small
          >
        </div>
        <div class="reading">
          <span>网络速率</span>
          <div class="direction">
            <span>↓ 接收</span><b>{{ speed(metrics.rx_bytes_per_sec) }}</b>
          </div>
          <div class="direction">
            <span>↑ 发送</span><b>{{ speed(metrics.tx_bytes_per_sec) }}</b>
          </div>
        </div>
      </div>
      <dl>
        <div>
          <dt>主机名</dt>
          <dd>{{ system.hostname ?? "—" }}</dd>
        </div>
        <div>
          <dt>操作系统</dt>
          <dd>{{ system.os ?? "—" }}</dd>
        </div>
        <div>
          <dt>内核 / 架构</dt>
          <dd>{{ system.kernel ?? "—" }} · {{ system.arch }}</dd>
        </div>
        <div>
          <dt>CPU 型号</dt>
          <dd>{{ system.cpu_model ?? "—" }}</dd>
        </div>
        <div>
          <dt>运行时长</dt>
          <dd>{{ uptime(metrics.uptime_seconds) }}</dd>
        </div>
        <div>
          <dt>Swap 已用 / 总量</dt>
          <dd>
            {{
              metrics.swap_total_bytes
                ? diskBytes(
                    metrics.swap_total_bytes - metrics.swap_free_bytes,
                  ) +
                  " / " +
                  diskBytes(metrics.swap_total_bytes)
                : "未启用"
            }}
          </dd>
        </div>
      </dl>
    </template>
    <p v-if="host.source === 'ssh'" class="hint">
      仅手动采集，快照保留 5 分钟。连接状态以实际检查为准。
    </p>
    <p v-else-if="host.status === 'unsupported'" class="hint">
      请升级至支持资源采集的 Agent，并检查反向代理是否透传采集握手头。
    </p>
    <p v-else-if="host.status === 'offline'" class="hint">
      Agent 重新连接后将自动采集资源。
    </p>
    <p v-else-if="host.status === 'stale'" class="hint">
      超过 45 秒没有新数据，请检查 Agent 和网络连接。
    </p>
    <p v-else-if="host.status === 'waiting'" class="hint">
      等待网络策略生效和 Agent 上报，页面会自动更新。
    </p>
    <p
      v-else-if="
        metrics &&
        (metrics.cpu_percent == null ||
          metrics.rx_bytes_per_sec == null ||
          metrics.tx_bytes_per_sec == null)
      "
      class="hint"
    >
      CPU 占用和网速需要两次连续采样。缺少有效读数时显示「—」。
    </p>
  </section>
</template>

<style scoped>
.summary,
.resources {
  font-variant-numeric: tabular-nums;
  color: var(--navy);
}
.summary {
  min-width: 150px;
  font-size: var(--text-xs);
  display: grid;
  gap: 4px;
}
.mini {
  display: grid;
  align-items: center;
  grid-template-columns: 30px 1fr 44px;
  gap: 6px;
}
.mini b {
  text-align: right;
  font-weight: 550;
}
.track {
  display: block;
  height: 5px;
  border-radius: 5px;
  background: #e9eef2;
  overflow: hidden;
}
.track i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--accent);
}
.mini:nth-child(2) i,
.reading:nth-child(2) i {
  background: #6366f1;
}
.speeds,
.direction {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 3px 10px;
}
.speeds,
.summary small {
  color: #586d7e;
  font-size: var(--text-xs);
}
.resources {
  min-width: 0;
  padding: 20px 24px;
  overflow-wrap: anywhere;
}
.resources header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 16px;
}
.resources h3,
.resources dd {
  margin: 0;
}
.source,
.reading small,
.resources dt,
.hint {
  font-size: 12px;
  color: #607486;
}
.source.live {
  color: var(--accent);
}
.source.live::before {
  content: "";
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  margin-right: 6px;
}
.resources button {
  margin-left: auto;
}
.readings {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 22px;
  margin: 20px 0;
}
.reading {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.reading > span:first-child {
  color: #506378;
  font-size: 13px;
  font-weight: 500;
}
.reading strong {
  font-size: 26px;
  line-height: 1.3;
  font-weight: 600;
}
.reading .track {
  margin: 6px 0 8px;
}
.direction {
  padding: 6px 0;
  font-size: 13px;
}
.direction span {
  color: var(--accent);
}
.direction b {
  font-weight: 600;
}
.resources dl {
  margin: 0;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px 22px;
  border-top: 1px solid var(--border);
  padding-top: 16px;
}
.resources dd {
  font-size: 13px;
  margin-top: 3px;
}
.hint {
  margin: 12px 0 0;
}
@media (max-width: 1120px) {
  .readings {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 700px) {
  .resources {
    padding: 16px;
  }
  .resources dl {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .readings {
    gap: 16px;
  }
  .reading strong {
    font-size: 22px;
  }
  .resources button {
    margin-left: 0;
  }
}
@media (max-width: 360px) {
  .readings,
  .resources dl {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
