<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { formatTime } from "../model";
import { availableUpgrade, type UpgradeSnapshot } from "../agent-upgrades";
import { api, ApiError } from "../api/client";
import type { Device, User } from "../api/types";
import { canOpenTerminal, type ConfigCommand } from "../config-command";
import { diskBytes, diskPercent } from "../disk";
import {
  type HostConfigResponse,
  type SwapEntry,
  type SwapOptions,
  hostConfigError,
  hostnameCommand,
  timezoneCommand,
  syncCommand,
  swapCommand,
  swapMegabytes,
  removeSwapCommand,
  timezones,
} from "../host-config";
import ConfigCommandDialog from "./ConfigCommandDialog.vue";
import AppIcon from "./ui/AppIcon.vue";

const props = defineProps<{ device: Device; user: User }>();
const emit = defineEmits<{ terminal: [command: ConfigCommand] }>();
const config = ref<HostConfigResponse>();
const busy = ref(false);
const error = ref("");
const upgrade = ref<string>();
const now = ref(Date.now());
const received = ref(0);
let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  timer = setInterval(() => (now.value = Date.now()), 1000);
});
onBeforeUnmount(() => clearInterval(timer));
const revision = ref(0);
watch(
  [() => props.device.id, revision],
  async ([id], _, onCleanup) => {
    let current = true;
    onCleanup(() => (current = false));
    config.value = undefined;
    upgrade.value = undefined;
    busy.value = true;
    error.value = "";
    try {
      const response = await api.request<HostConfigResponse>(
        "/devices/" + encodeURIComponent(id) + "/host-config",
      );
      if (!current) return;
      now.value = received.value = Date.now();
      config.value = response;
    } catch (e) {
      if (!current) return;
      error.value = hostConfigError(e);
      if (
        e instanceof ApiError &&
        e.code === "HOST_CONFIG_AGENT_UPDATE_REQUIRED" &&
        props.user.role === "admin" &&
        !props.user.api_token_id
      ) {
        void api
          .request<UpgradeSnapshot>("/agent-upgrades")
          .then((data) => {
            if (current) upgrade.value = availableUpgrade(data, id) ?? "";
          })
          .catch(() => {
            /* An unavailable catalog says nothing about upgrade eligibility. */
          });
      }
    } finally {
      if (current) busy.value = false;
    }
  },
  { immediate: true },
);
const missing = computed(() =>
  busy.value ? "读取中…" : config.value ? "未上报" : "未获取",
);
const hostname = computed(
  () => config.value?.hostname.current ?? props.device.host?.system?.hostname,
);
const time = computed(() => config.value?.time);
const drift = computed(() =>
  time.value ? time.value.server_time_ms - received.value : 0,
);
const serverTime = computed(() => {
  if (!time.value) return missing.value;
  const local = new Date(
    now.value + drift.value + time.value.utc_offset_seconds * 1000,
  );
  if (!Number.isFinite(local.getTime())) return "—";
  return local.toISOString().slice(0, 19).replace("T", " ");
});
const offset = computed(() => {
  if (!time.value) return missing.value;
  const seconds = time.value.utc_offset_seconds;
  const pad = (v: number) => String(Math.floor(v)).padStart(2, "0");
  return `UTC${seconds < 0 ? "−" : "+"}${pad(Math.abs(seconds) / 3600)}:${pad((Math.abs(seconds) % 3600) / 60)}`;
});
const swap = computed(() => config.value?.swap);
const total = computed(
  () => swap.value?.total_bytes ?? props.device.host?.metrics?.swap_total_bytes,
);
const free = computed(
  () => swap.value?.free_bytes ?? props.device.host?.metrics?.swap_free_bytes,
);
const used = computed(
  () =>
    swap.value?.used_bytes ??
    (total.value != null && free.value != null
      ? Math.max(0, total.value - free.value)
      : undefined),
);
const percent = computed(() =>
  total.value && used.value != null
    ? diskPercent(used.value, total.value)
    : "0.0",
);
const bytes = (n?: number | null) => (n == null ? missing.value : diskBytes(n));
const titles = {
  hostname: "修改主机名",
  timezone: "设置时区",
  sync: "同步时间",
  swap: "配置 Swap",
  remove: "关闭并移除 Swapfile",
};
const dialog = ref<keyof typeof titles>();
const name = ref("");
const zone = ref("");
const entry = ref<SwapEntry>();
const defaults = (): SwapOptions => ({
  path: "/swapfile",
  size: 2,
  unit: "GB",
  persist: true,
});
const options = ref(defaults());
const confirmed = ref(false);
function open(kind: keyof typeof titles, selected?: SwapEntry) {
  name.value = hostname.value ?? "";
  zone.value = time.value?.timezone ?? "";
  entry.value = selected;
  options.value = defaults();
  if (!swap.value) options.value.persist = false;
  if (selected) {
    options.value.path = selected.filename;
    options.value.size = Math.ceil(selected.size_bytes / 1048576);
    options.value.unit = "MB";
  }
  confirmed.value = false;
  dialog.value = kind;
}
const diskRisk = computed(() => {
  const available = swap.value?.root_available_bytes;
  if (dialog.value !== "swap" || available == null) return false;
  try {
    return swapMegabytes(options.value) * 1024 ** 2 > available * 0.8;
  } catch {
    return false;
  }
});
watch(
  () => [options.value.path, options.value.size, options.value.unit],
  () => (confirmed.value = false),
);
const warning = computed(() => {
  switch (dialog.value) {
    case "hostname":
      return "如有自定义 /etc/hosts 的 127.0.1.1 映射，请按需核对。";
    case "sync":
      return "将开启 NTP 并立即同步，时钟跳变可能影响定时任务。";
    case "remove":
      return `将关闭并删除 ${entry.value?.filename}，清理对应的 /etc/fstab 条目。请先确认物理内存充足。`;
    case "swap":
      return (
        (diskRisk.value
          ? "磁盘空间告警：目标大小超过根分区可用空间的 80%。"
          : "") +
        "调整已有文件会先关闭 Swap，请确保内存充足。仅支持 root 管理且组和其他用户不可写的目录。"
      );
  }
});
const preview = computed(() => {
  try {
    let command = "";
    switch (dialog.value) {
      case "hostname":
        command = hostnameCommand(name.value);
        break;
      case "timezone":
        if (!zone.value) return { command: "" };
        command = timezoneCommand(zone.value);
        break;
      case "sync":
        command = syncCommand;
        break;
      case "swap":
        command = swapCommand(options.value);
        if (diskRisk.value && !confirmed.value) command = "";
        break;
      case "remove":
        if (entry.value) command = removeSwapCommand(entry.value);
        break;
    }
    return { command };
  } catch (e) {
    return { command: "", error: (e as Error).message };
  }
});
</script>
<template>
  <div class="management host-config">
    <div class="row-actions">
      <h2>主机配置</h2>
      <button
        class="button secondary small spacer"
        :disabled="busy"
        @click="revision++"
      >
        <AppIcon name="refresh" :size="14" />{{
          busy ? "读取中…" : "重新读取配置"
        }}
      </button>
    </div>
    <div class="field-hint">
      <span v-if="device.agent_version"
        >Agent {{ device.agent_version }} ·
      </span>
      <span v-if="config">配置读取于 {{ formatTime(received) }}</span>
      <span v-else-if="device.host?.checked_at"
        >资源快照 {{ formatTime(device.host.checked_at) }}</span
      >
      <span v-else>{{ busy ? "正在读取配置" : "暂无采集时间" }}</span>
    </div>
    <div v-if="error" role="status" class="notice-bar warn">
      {{ error }}
      <a v-if="upgrade && user.role === 'admin'" href="#/upgrades"
        >查看可用升级 v{{ upgrade }}</a
      >
      <span v-else-if="upgrade === ''">暂无可用的更高版本。</span>
    </div>
    <section class="panel card">
      <header class="row-actions">
        <h3>主机名</h3>
        <button class="button secondary small spacer" @click="open('hostname')">
          修改主机名
        </button>
      </header>
      <dl>
        <div>
          <dt>当前主机名</dt>
          <dd>{{ hostname || missing }}</dd>
        </div>
        <div>
          <dt>静态主机名</dt>
          <dd>{{ config?.hostname.static_name || missing }}</dd>
        </div>
      </dl>
    </section>
    <section class="panel card">
      <header class="row-actions">
        <h3>时区与时间</h3>
        <button class="button secondary small spacer" @click="open('timezone')">
          设置时区
        </button>
        <button class="button secondary small" @click="open('sync')">
          同步时间
        </button>
      </header>
      <dl>
        <div>
          <dt>当前时区</dt>
          <dd>{{ time?.timezone || missing }}</dd>
        </div>
        <div>
          <dt>服务器本地时间</dt>
          <dd>{{ serverTime }}</dd>
          <span v-if="Math.abs(drift) > 5000" class="skew"
            >比浏览器{{ drift > 0 ? "快" : "慢" }}约
            {{ Math.round(Math.abs(drift) / 1000) }} 秒</span
          >
        </div>
        <div>
          <dt>UTC 偏移</dt>
          <dd>{{ offset }}</dd>
        </div>
        <div>
          <dt>NTP 同步</dt>
          <dd>
            <span
              class="config-badge"
              :class="{
                warn: time?.ntp_synchronized === false,
                ok: time?.ntp_synchronized === true,
              }"
              >{{
                time?.ntp_synchronized == null
                  ? missing
                  : time.ntp_synchronized
                    ? "已同步"
                    : "未同步"
              }}</span
            >
            {{
              time?.ntp_enabled == null
                ? ""
                : time.ntp_enabled
                  ? "已开启"
                  : "已关闭"
            }}
          </dd>
        </div>
        <div>
          <dt>NTP 服务</dt>
          <dd>{{ time?.ntp_service ?? missing }}</dd>
        </div>
        <div>
          <dt>NTP 服务器</dt>
          <dd>{{ time?.ntp_servers.join("、") || missing }}</dd>
        </div>
      </dl>
    </section>
    <section class="panel card">
      <header class="row-actions">
        <h3>Swap 内存交换</h3>
        <button class="button secondary small spacer" @click="open('swap')">
          配置 Swap
        </button>
      </header>
      <dl>
        <div>
          <dt>总容量</dt>
          <dd>{{ bytes(total) }}</dd>
        </div>
        <div>
          <dt>已用</dt>
          <dd>{{ bytes(used) }}</dd>
        </div>
        <div>
          <dt>空闲</dt>
          <dd>{{ bytes(free) }}</dd>
        </div>
      </dl>
      <div class="row-actions" v-if="total != null">
        <progress
          aria-label="Swap 使用率"
          :value="Number(percent)"
          max="100"
        ></progress>
        {{ total ? percent + "%" : "未启用" }}
      </div>
      <div class="row-actions">
        vm.swappiness
        <strong>{{ swap?.swappiness ?? missing }}</strong> 根分区可用
        <strong>{{ bytes(swap?.root_available_bytes) }}</strong>
      </div>
      <div v-if="swap?.entries.length" class="scroll">
        <table aria-label="Swap 设备与文件">
          <thead>
            <tr>
              <th>路径</th>
              <th>类型</th>
              <th>大小</th>
              <th>已用</th>
              <th>优先级</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in swap.entries" :key="row.filename">
              <td>{{ row.filename }}</td>
              <td>{{ row.kind === "file" ? "文件" : "分区" }}</td>
              <td>{{ bytes(row.size_bytes) }}</td>
              <td>{{ bytes(row.used_bytes) }}</td>
              <td>{{ row.priority }}</td>
              <td>
                <div v-if="row.kind === 'file'" class="row-actions">
                  <button class="text-button" @click="open('swap', row)">
                    调整</button
                  ><button
                    class="text-button danger"
                    @click="open('remove', row)"
                  >
                    关闭移除
                  </button>
                </div>
                <span v-else>—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
    <ConfigCommandDialog
      v-if="dialog"
      :title="titles[dialog]"
      :resilient="dialog === 'swap' || dialog === 'remove'"
      :command="preview.command"
      :error="preview.error"
      :warning="warning"
      :can-terminal="canOpenTerminal(user, device)"
      :available="device.terminal_available ?? device.control_online"
      @close="dialog = undefined"
      @terminal="emit('terminal', $event)"
    >
      <p class="field-hint">
        目标设备 <strong>{{ device.name }}</strong> ·
        仅预览命令，打开终端并确认后才会执行。
      </p>
      <p v-if="dialog === 'swap' && !swap" class="notice-bar warn">
        未获取 Swap
        文件和根分区可用空间。路径与大小为建议值，请核对已有文件及可用空间。
      </p>
      <p v-if="dialog === 'timezone' && !time?.timezone" class="field-hint">
        未获取当前时区，请选择目标时区。
      </p>
      <label v-if="dialog === 'hostname'"
        >新主机名<input v-model="name" autocomplete="off" spellcheck="false"
      /></label>
      <label v-else-if="dialog === 'timezone'"
        >时区（可自定义）<input
          v-model="zone"
          placeholder="请选择或输入目标时区"
          list="host-timezones" /><datalist id="host-timezones">
          <option v-for="tz in timezones" :key="tz" :value="tz" /></datalist
      ></label>
      <template v-else-if="dialog === 'swap'">
        <label
          >Swapfile 路径<input v-model="options.path" spellcheck="false"
        /></label>
        <div class="row-actions">
          <button
            v-for="n in [1, 2, 4, 8]"
            :key="n"
            class="button secondary small"
            :aria-pressed="options.unit === 'GB' && options.size === n"
            @click="
              options.unit = 'GB';
              options.size = n;
            "
          >
            {{ n }} GB
          </button>
        </div>
        <div class="size">
          <label
            >自定义大小<input
              v-model.number="options.size"
              type="number"
              min="1"
              step="1"
          /></label>
          <label
            >单位<select v-model="options.unit">
              <option>MB</option>
              <option>GB</option>
            </select></label
          >
        </div>
        <label
          >vm.swappiness（0–100）<input
            type="number"
            placeholder="不改动，例如 10 或 60"
            min="0"
            max="100"
            :value="options.swappiness"
            @input="
              options.swappiness =
                ($event.target as HTMLInputElement).value === ''
                  ? undefined
                  : ($event.target as HTMLInputElement).valueAsNumber
            "
        /></label>
        <label class="check"
          ><input type="checkbox" v-model="options.persist" />写入 /etc/fstab
          开机持久化</label
        >
        <label v-if="diskRisk" class="check skew"
          ><input
            type="checkbox"
            v-model="confirmed"
          />已确认磁盘空间风险（根分区可用
          {{ bytes(swap?.root_available_bytes) }}）</label
        >
      </template>
    </ConfigCommandDialog>
  </div>
</template>
<style scoped src="../styles/docker-management.css"></style>
<style scoped>
.host-config,
.card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  min-width: 0;
}
.card {
  padding: 18px 20px;
}
h2,
h3 {
  font-size: var(--text-md);
  margin: 0;
  color: var(--text-primary);
}
dl {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 18px 24px;
  margin: 0;
}
dt {
  font-size: var(--text-xs);
  color: var(--text-muted);
}
dd {
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--text-primary);
  margin: 5px 0 0;
}
.skew {
  color: var(--warn-fg);
}
progress {
  flex: 1;
  min-width: 0;
  accent-color: var(--accent);
  height: 10px;
}
.scroll {
  overflow-x: auto;
}
.size {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 90px;
  gap: 12px;
}
[aria-pressed="true"] {
  background: var(--accent-soft);
  color: var(--accent);
  border-color: var(--accent-border);
}
input,
select,
button {
  font-variant-numeric: tabular-nums;
}
@media (max-width: 780px) {
  dl {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .card {
    padding: 14px;
  }
}
@media (max-width: 480px) {
  dl {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
