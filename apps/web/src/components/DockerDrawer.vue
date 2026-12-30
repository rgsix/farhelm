<script setup lang="ts">
import { ref, watch } from "vue";
import { api } from "../api/client";
import { formatTime } from "../model";
import {
  type Container,
  type ContainerDetail,
  type DockerLogs,
  containerPath,
  dockerError,
  stateLabel,
  healthLabel,
} from "../docker";
import AppOverlay from "./ui/AppOverlay.vue";
import AppIcon from "./ui/AppIcon.vue";
import HelpNote from "./ui/HelpNote.vue";

const props = defineProps<{
  base: string;
  row: Container;
  logs: boolean;
  canFiles: boolean;
}>();
const emit = defineEmits<{ close: []; files: [path: string] }>();
const tail = ref(200);
const timestamps = ref(false);
const revision = ref(0);
const loading = ref(false);
const error = ref("");
const detail = ref<ContainerDetail>();
const output = ref<DockerLogs>();
watch(
  [tail, timestamps, revision],
  async (_, __, onCleanup) => {
    let current = true;
    onCleanup(() => {
      current = false;
    });
    loading.value = true;
    error.value = "";
    output.value = undefined;
    detail.value = undefined;
    const path = containerPath(props.base, props.row.id);
    try {
      if (props.logs) {
        const data = await api.request<DockerLogs>(
          path + "/logs?tail=" + tail.value + "&timestamps=" + timestamps.value,
        );
        if (current) output.value = data;
      } else {
        const data = await api.request<ContainerDetail>(path);
        if (current) detail.value = data;
      }
    } catch (e) {
      if (current) error.value = dockerError(e);
    } finally {
      if (current) loading.value = false;
    }
  },
  { immediate: true },
);

function masked(entry: string) {
  const name = entry.split("=", 1)[0];
  return /PASSWORD|SECRET|TOKEN|KEY|PASS|CREDENTIAL|AUTH|PRIVATE|COOKIE|DSN/i.test(
    name,
  )
    ? name + "=******"
    : entry;
}
</script>
<template>
  <AppOverlay
    variant="drawer"
    :size="logs ? 'lg' : 'md'"
    :label="logs ? '容器日志' : '容器详情'"
    @close="emit('close')"
  >
    <section class="drawer">
      <header>
        <h2>{{ logs ? "容器日志" : "容器详情" }} · {{ row.name }}</h2>
        <button class="icon-button" aria-label="关闭" @click="emit('close')">
          <AppIcon name="close" />
        </button>
      </header>
      <div class="tools">
        <template v-if="logs">
          <select v-model="tail" aria-label="日志行数">
            <option
              v-for="size in [200, 500, 1000, 2000]"
              :key="size"
              :value="size"
            >
              最近 {{ size }} 行
            </option>
          </select>
          <label><input type="checkbox" v-model="timestamps" />时间戳</label>
        </template>
        <button
          class="button secondary small"
          :disabled="loading"
          @click="revision++"
        >
          <AppIcon name="refresh" :size="14" />刷新
        </button>
      </div>
      <p v-if="loading" role="status">正在读取…</p>
      <p v-else-if="error" role="alert">{{ error }}</p>
      <template v-else-if="output">
        <p v-if="output.truncated" role="status">仅展示最新日志（已截断）</p>
        <pre tabindex="0">{{ output.text || "暂无日志" }}</pre>
      </template>
      <template v-else-if="detail">
        <dl>
          <dt>容器 ID</dt>
          <dd class="mono">{{ detail.id }}</dd>
          <dt>镜像</dt>
          <dd>{{ detail.image }}</dd>
          <dt>状态</dt>
          <dd>
            {{ stateLabel(detail.state)
            }}{{ detail.health ? " · " + healthLabel(detail.health) : "" }}
          </dd>
          <dt>启动时间</dt>
          <dd>{{ formatTime(detail.started_at) }}</dd>
          <dt>重启策略</dt>
          <dd>{{ detail.restart_policy || "无" }}</dd>
          <dt>端口映射</dt>
          <dd class="mono">{{ detail.ports.join("\n") || "无" }}</dd>
          <dt>网络</dt>
          <dd>{{ detail.networks.join("、") || "无" }}</dd>
        </dl>
        <h3>挂载卷</h3>
        <p v-if="!detail.mounts.length">无挂载</p>
        <article v-for="mount in detail.mounts" :key="mount.destination">
          <div class="tools">
            {{ mount.type }} · {{ mount.rw ? "读写" : "只读" }}
            <button
              v-if="canFiles && mount.source.startsWith('/')"
              class="text-button"
              @click="emit('files', mount.source)"
            >
              打开文件管理
            </button>
          </div>
          <code>{{ mount.source || "—" }} → {{ mount.destination }}</code>
        </article>
        <h3>环境变量</h3>
        <HelpNote summary="脱敏说明"
          >密码、令牌等敏感变量按名称遮盖，请谨慎分享其余内容。</HelpNote
        >
        <p v-if="!detail.env.length">无环境变量</p>
        <div v-else class="env">
          <code v-for="(value, index) in detail.env" :key="index">{{
            masked(value)
          }}</code>
        </div>
      </template>
    </section>
  </AppOverlay>
</template>
<style scoped>
.drawer {
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
  overflow: auto;
  height: 100%;
  color: var(--text-primary);
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
header,
.tools,
label {
  display: flex;
  align-items: center;
  gap: 10px;
}
header {
  justify-content: space-between;
}
.tools {
  flex-wrap: wrap;
}
input,
select,
label {
  margin: 0;
  width: auto;
  accent-color: var(--accent);
}
h2,
h3,
p,
dl,
dd,
pre {
  margin: 0;
}
dl {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 12px 20px;
}
dt,
p,
article {
  color: var(--text-secondary);
}
dd,
code,
pre {
  white-space: pre-wrap;
}
article,
.env {
  display: grid;
  gap: 6px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  padding: 12px;
  border-radius: var(--radius-sm);
}
code,
pre {
  font: var(--text-xs)/1.7 var(--font-mono);
  font-variant-numeric: tabular-nums;
}
pre {
  background: var(--surface-terminal);
  color: var(--surface-subtle);
  padding: 16px;
  border-radius: var(--radius-md);
  overflow: auto;
  flex: 1;
  min-height: 180px;
}
[role="alert"],
p[role="status"] {
  color: var(--warn-fg);
}
</style>
