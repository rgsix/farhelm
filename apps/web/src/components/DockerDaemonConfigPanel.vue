<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api } from "../api/client";
import type { Device, User } from "../api/types";
import { canOpenTerminal, type ConfigCommand } from "../config-command";
import { diskBytes } from "../disk";
import { dockerError } from "../docker";
import {
  daemonCommand,
  daemonChanges,
  daemonLock,
  formatDaemon,
  parseDaemon,
  patchDaemon,
  quickFields,
  validateDaemon,
  type ApplyMode,
  type DockerDaemonConfig,
  type QuickField,
} from "../docker-daemon-config";
import { hasPermission } from "../model";
import { copyText } from "../clipboard";
import ConfigCommandDialog from "./ConfigCommandDialog.vue";
import AppIcon from "./ui/AppIcon.vue";

const props = defineProps<{ device: Device; user: User }>();
const emit = defineEmits<{ terminal: [command?: ConfigCommand] }>();
const canManage = computed(() =>
  hasPermission(props.user, "docker.manage", props.device.id),
);
const canTerminal = computed(() => canOpenTerminal(props.user, props.device));
const available = computed(
  () => props.device.terminal_available ?? props.device.control_online,
);
const config = ref<DockerDaemonConfig>();
const source = ref("");
const fields = ref(quickFields({}));
const busy = ref(false);
const error = ref("");
const notice = ref("");
const dialog = ref(false);
const mode = ref<ApplyMode>("reload");
const revision = ref(0);
const locked = computed(() => (config.value ? daemonLock(config.value) : ""));
const editable = computed(
  () => canManage.value && !!config.value && !locked.value,
);
const original = computed(() =>
  config.value && !locked.value
    ? parseDaemon(config.value.content ?? "{}")
    : {},
);
const customDrivers = computed(() => [
  ...new Set(
    [original.value["log-driver"], fields.value["log-driver"]].filter(
      (v): v is string =>
        typeof v === "string" && !!v && !["json-file", "local"].includes(v),
    ),
  ),
]);
const status = computed(() => {
  const c = config.value;
  if (!c) return "";
  if (c.masked) return "已脱敏只读";
  if (!c.readable)
    return c.error === "DOCKER_CONFIG_PERMISSION_DENIED"
      ? "无读取权限"
      : "无法读取";
  if (locked.value) return "已锁定";
  return c.exists ? "已配置" : "使用默认配置";
});
const draft = computed(() => {
  try {
    const data = parseDaemon(source.value);
    const changes = daemonChanges(original.value, data);
    try {
      validateDaemon(data);
      return { data, changes };
    } catch (e) {
      return { data, changes, error: (e as Error).message };
    }
  } catch (e) {
    return { changes: [], error: (e as Error).message };
  }
});
function setSource(text: string) {
  source.value = text;
  if (draft.value.data) fields.value = quickFields(draft.value.data);
}
function patch(key: QuickField, event: Event) {
  if (!editable.value || !draft.value.data) return;
  const input = event.target as HTMLInputElement;
  const value = key === "live-restore" ? input.checked : input.value;
  fields.value = { ...fields.value, [key]: value };
  source.value = formatDaemon(patchDaemon(draft.value.data, key, value));
}
const badOpts = computed(() => {
  const opts = draft.value.data?.["log-opts"];
  return (
    opts !== undefined &&
    (typeof opts !== "object" || opts === null || Array.isArray(opts))
  );
});
function refresh() {
  if (
    editable.value &&
    source.value !== (config.value?.content ?? "{}") &&
    !window.confirm("刷新将丢弃当前编辑，继续吗？")
  )
    return;
  revision.value++;
}
watch(
  [() => props.device.id, revision],
  async ([id], _, onCleanup) => {
    let current = true;
    onCleanup(() => (current = false));
    config.value = undefined;
    busy.value = true;
    dialog.value = false;
    notice.value = error.value = "";
    try {
      const data = await api.request<DockerDaemonConfig>(
        "/devices/" + encodeURIComponent(id) + "/docker/daemon-config",
      );
      if (!current) return;
      if (data.device_id !== id || data.v !== 1)
        throw new Error("配置与当前设备不匹配，请刷新。");
      config.value = data;
      setSource(data.content ?? (data.exists ? "" : "{}"));
    } catch (e) {
      if (current) error.value = dockerError(e);
    } finally {
      if (current) busy.value = false;
    }
  },
  { immediate: true },
);
watch(editable, (enabled) => {
  if (!enabled) {
    dialog.value = false;
    setSource(
      config.value?.content ?? (config.value?.exists === false ? "{}" : ""),
    );
  }
});
async function copySnapshot() {
  if (!config.value?.content) return;
  try {
    await copyText(config.value.content);
    notice.value = "快照已复制。";
  } catch {
    notice.value = "复制失败，请手动选择并复制。";
  }
}
const preview = computed(() => {
  if (!dialog.value || !editable.value || !config.value) return { command: "" };
  try {
    return { command: daemonCommand(config.value, source.value, mode.value) };
  } catch (e) {
    return { command: "", error: (e as Error).message };
  }
});
const risk = computed(() =>
  mode.value === "restart"
    ? "重启 Docker 会短暂中断该机所有容器。"
    : mode.value === "reload"
      ? "仅支持热重载的选项立即生效，不中断容器。修改 data-root、log-driver、registry-mirrors 等可能需要重启 Docker。"
      : "仅写入文件，稍后请手动重启 Docker。",
);
</script>
<template>
  <section class="management-form daemon" aria-label="守护进程配置">
    <div class="row-actions">
      <strong class="mono">{{ config?.path ?? "daemon.json" }}</strong>
      <span v-if="config" class="config-badge" :class="{ warn: locked }">{{
        status
      }}</span>
      <span v-if="config?.size_bytes != null">{{
        diskBytes(config.size_bytes)
      }}</span>
      <button
        class="button secondary small spacer"
        :disabled="busy"
        @click="refresh"
      >
        <AppIcon name="refresh" :size="14" />{{ busy ? "读取中…" : "刷新" }}
      </button>
    </div>
    <p v-if="error" role="alert" class="notice-bar error">{{ error }}</p>
    <template v-if="config">
      <p v-if="locked" role="alert" class="notice-bar warn">
        {{ config.error ? dockerError(config.error) : "" }}{{ locked }}
      </p>
      <p v-else-if="!config.exists" class="notice-bar">
        尚未创建 daemon.json，Docker 正在使用默认配置。
      </p>
      <p v-if="!canManage" class="meta">当前账号仅可查看配置。</p>
      <div v-if="locked || !canManage" class="row-actions">
        <button
          v-if="config.content"
          class="button secondary small"
          @click="copySnapshot"
        >
          {{ config.masked ? "复制脱敏快照" : "复制配置快照" }}
        </button>
        <button
          v-if="locked && canTerminal"
          class="button secondary small"
          :disabled="!available"
          @click="emit('terminal')"
        >
          在网页终端手动{{ config.readable ? "编辑" : "排查" }}
        </button>
        <span v-if="locked && !canTerminal"
          >当前账号无终端权限，请联系管理员手动排查。</span
        >
        <span role="status">{{ notice }}</span>
      </div>
      <div class="editors" :class="{ single: !editable }">
        <fieldset v-if="editable" :disabled="!draft.data">
          <legend>常用配置</legend>
          <label
            >镜像加速地址 · 每行一个<textarea
              aria-label="镜像加速地址"
              rows="2"
              :value="fields['registry-mirrors']"
              @input="patch('registry-mirrors', $event)"
              placeholder="https://mirror.example.com"
            ></textarea>
          </label>
          <div class="logs">
            <label
              >日志驱动<select
                :value="fields['log-driver']"
                @change="patch('log-driver', $event)"
              >
                <option value="">使用默认</option>
                <option
                  v-for="driver in customDrivers"
                  :key="driver"
                  :value="driver"
                >
                  保留 {{ driver }}
                </option>
                <option>json-file</option>
                <option>local</option>
              </select></label
            >
            <label
              >max-size<input
                list="log-size"
                :disabled="badOpts"
                :value="fields['max-size']"
                @input="patch('max-size', $event)"
                placeholder="10m"
            /></label>
            <label
              >max-file<input
                list="log-count"
                :disabled="badOpts"
                :value="fields['max-file']"
                @input="patch('max-file', $event)"
                placeholder="3"
            /></label>
            <datalist id="log-size">
              <option v-for="n in ['10m', '50m', '100m']" :key="n" :value="n" />
            </datalist>
            <datalist id="log-count">
              <option value="3" />
              <option value="5" />
            </datalist>
          </div>
          <label
            >私有 HTTP 仓库 · 每行一个<textarea
              aria-label="私有 HTTP 仓库"
              rows="2"
              :value="fields['insecure-registries']"
              @input="patch('insecure-registries', $event)"
              placeholder="registry.example.com:5000"
            ></textarea>
          </label>
          <label
            >Docker 数据目录<input
              aria-label="Docker 数据目录"
              :value="fields['data-root']"
              @input="patch('data-root', $event)"
              placeholder="/var/lib/docker"
          /></label>
          <p class="notice-bar warn">
            修改 data-root 不会自动迁移已有镜像与容器。
          </p>
          <label class="check"
            ><input
              type="checkbox"
              :checked="fields['live-restore']"
              @change="patch('live-restore', $event)"
            />平滑重启（live-restore）</label
          >
        </fieldset>
        <label v-if="config.readable" class="source"
          >JSON 源码
          <textarea
            aria-label="JSON 源码"
            spellcheck="false"
            rows="14"
            :readonly="!editable"
            :value="source"
            @input="setSource(($event.target as HTMLTextAreaElement).value)"
          ></textarea>
        </label>
      </div>
      <template v-if="editable">
        <p v-if="draft.error" class="notice-bar error" role="alert">
          {{ draft.error }}
        </p>
        <div class="row-actions" aria-live="polite">
          <strong>变更摘要</strong>
          <span
            v-for="change in draft.changes"
            :key="change"
            class="config-badge"
            >{{ change }}</span
          >
          <span v-if="!draft.changes.length">{{
            draft.error ? "请先修正配置" : "无实际变更"
          }}</span>
        </div>
        <div class="row-actions">
          <button
            class="button secondary"
            @click="setSource(config.content ?? '{}')"
          >
            还原配置
          </button>
          <button
            class="button primary"
            :disabled="!!draft.error || !draft.changes.length"
            @click="
              mode = 'reload';
              dialog = true;
            "
          >
            生成应用命令
          </button>
        </div>
      </template>
    </template>
    <ConfigCommandDialog
      v-if="dialog && editable"
      title="应用 Docker 守护进程配置"
      resilient
      :command="preview.command"
      :error="preview.error"
      :warning="risk"
      :can-terminal="canTerminal"
      :available="available"
      @close="dialog = false"
      @terminal="emit('terminal', $event)"
    >
      <strong class="mono">{{ config?.path }}</strong>
      <label
        >应用方式<select v-model="mode" aria-label="应用方式">
          <option value="reload">写入并重载</option>
          <option value="restart">写入并重启 Docker</option>
          <option value="write-only">仅写入配置</option>
        </select></label
      >
      <p v-if="mode === 'restart'" class="notice-bar error" role="alert">
        重启会中断容器，请确认维护窗口。
      </p>
      <p>
        请核对变更。命令会备份现有文件，校验 JSON
        语法后原子替换。语法正确仍可能因 Docker 选项冲突而启动失败。
      </p>
      <div class="row-actions">
        <span
          v-for="change in draft.changes"
          :key="change"
          class="config-badge"
          >{{ change }}</span
        >
      </div>
    </ConfigCommandDialog>
  </section>
</template>
<style scoped src="../styles/docker-management.css"></style>
<style scoped>
.editors,
.logs,
fieldset,
.source {
  display: grid;
  min-width: 0;
  gap: 12px;
}
.editors {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr));
  gap: 22px;
}
.editors.single {
  grid-template-columns: minmax(0, 1fr);
}
.logs {
  grid-template-columns: 1.5fr 1fr 1fr;
}
fieldset {
  padding: 0;
  border: 0;
  margin: 0;
}
legend,
.source {
  font-weight: 600;
  color: var(--text-primary);
}
legend {
  padding: 0 0 12px;
}
.source {
  grid-template-rows: auto 1fr;
}
.source textarea {
  background: var(--surface-code);
  font: var(--text-sm)/1.6 var(--font-mono);
  font-variant-numeric: tabular-nums;
}
input,
select,
textarea {
  min-width: 0;
  width: 100%;
  font-variant-numeric: tabular-nums;
}
textarea {
  resize: vertical;
}

@media (max-width: 560px) {
  .daemon {
    padding: 14px;
  }
  .logs {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .logs label:first-child {
    grid-column: 1/-1;
  }
}
</style>
