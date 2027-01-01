<script setup lang="ts">
import DevicePicker from "./DevicePicker.vue";
import { computed, ref, watch } from "vue";
import type { Device } from "../api/types";
import { statusLabels } from "../model";
import { auditActionLabels } from "../audit";
import {
  emptyHistoryFilters,
  type HistoryFilters,
} from "../composables/useHistoryList";
const props = defineProps<{
  kind: "tasks" | "audit" | "terminals";
  filters: HistoryFilters;
  devices: Device[];
}>();
const emit = defineEmits<{ apply: [filters: HistoryFilters] }>();
const draft = ref({ ...props.filters });
const error = ref("");
const expanded = ref(false),
  eventSearch = ref("");
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const count = computed(
  () =>
    Object.entries(draft.value).filter(([key, value]) => key !== "q" && !!value)
      .length,
);
const groups: Record<string, string> = {
  device: "设备",
  agent: "Agent",
  user: "账号",
  access: "访问控制",
  api_token: "API Token",
  terminal: "终端",
  task: "任务",
  script: "操作台",
  command: "命令",
  service: "服务",
  health: "健康检查",
  network: "网络",
  file: "文件",
  files: "文件",
  docker: "Docker",
  cert_center: "证书",
  mapping: "端口映射",
  process: "进程",
  host_config: "主机配置",
  alert: "告警",
  platform: "平台",
};
const eventOptions = computed(() => {
  const result = new Map<string, [string, string][]>();
  const term = eventSearch.value.trim().toLowerCase();
  for (const [action, label] of Object.entries(auditActionLabels)) {
    const prefix = action.split(".")[0]!;
    const group = groups[prefix] ?? prefix;
    if (
      action !== draft.value.action &&
      !(group + action + label).toLowerCase().includes(term)
    )
      continue;
    if (!result.has(group)) result.set(group, []);
    result.get(group)!.push([action, label]);
  }
  return [...result];
});
function recent(days: number) {
  const since = new Date(Date.now() - days * 86400000);
  if (!days) since.setHours(0, 0, 0, 0);
  draft.value.from = new Date(
    since.getTime() - since.getTimezoneOffset() * 60000,
  )
    .toISOString()
    .slice(0, 16);
  draft.value.to = "";
  apply();
}
watch(
  () => props.filters,
  (value) => {
    draft.value = { ...value };
    error.value = "";
  },
);
const statuses = computed(() =>
  props.kind === "tasks"
    ? statusLabels
    : {
        OPENING: "正在连接",
        OPEN: "已连接",
        CLOSED: "已结束",
        INTERRUPTED: "中断",
      },
);
function apply() {
  const { from, to } = draft.value;
  if (
    (from && !Number.isFinite(new Date(from).getTime())) ||
    (to && !Number.isFinite(new Date(to).getTime())) ||
    (from && to && new Date(from).getTime() > new Date(to).getTime())
  ) {
    error.value = "请输入有效时间，结束时间不能早于开始时间。";
    return;
  }
  error.value = "";
  emit("apply", {
    ...draft.value,
    q: draft.value.q.trim(),
    actor_id: draft.value.actor_id.trim(),
    action: draft.value.action.trim(),
  });
}
function clear() {
  eventSearch.value = "";
  draft.value = emptyHistoryFilters();
  apply();
}
</script>

<template>
  <form
    class="history-filters"
    aria-label="历史查询条件"
    @submit.prevent="apply"
  >
    <label
      >关键词<input
        v-model="draft.q"
        type="search"
        maxlength="256"
        placeholder="搜索 ID、设备名称或内容"
    /></label>
    <div class="history-filter-actions shortcuts">
      <button type="button" class="text-button" @click="recent(0)">今天</button>
      <button type="button" class="text-button" @click="recent(1)">
        近 24 小时
      </button>
      <button type="button" class="text-button" @click="recent(7)">
        近 7 天
      </button>
      <button
        type="button"
        class="button small secondary"
        :aria-expanded="expanded"
        @click="expanded = !expanded"
      >
        {{ expanded ? "收起筛选" : "更多筛选"
        }}{{ count ? " (" + count + ")" : "" }}
      </button>
    </div>
    <div v-show="expanded" class="extra-filters">
      <DevicePicker
        label="历史设备"
        appearance="field"
        :multiple="false"
        empty-label="全部可见设备"
        :seed="devices"
        :model-value="draft.device_id ? [draft.device_id] : []"
        @update:model-value="draft.device_id = $event[0] ?? ''"
      />
      <label
        >操作人账号或 ID<input
          v-model="draft.actor_id"
          maxlength="128"
          placeholder="精确匹配账号或 ID"
      /></label>
      <label v-if="kind !== 'audit'"
        >状态<select v-model="draft.status">
          <option value="">全部状态</option>
          <option
            v-for="(label, value) in statuses"
            :key="value"
            :value="value"
          >
            {{ label }}
          </option>
        </select></label
      >
      <label v-else
        >搜索事件<input
          type="search"
          v-model="eventSearch"
          placeholder="事件名称、对象或代码"
      /></label>
      <label v-if="kind === 'audit'"
        >事件类型<select v-model="draft.action">
          <option value="">全部事件</option>
          <optgroup
            v-for="[group, actions] in eventOptions"
            :key="group"
            :label="group"
          >
            <option
              v-for="[action, label] in actions"
              :key="action"
              :value="action"
            >
              {{ label }}
            </option>
          </optgroup>
          <option
            v-if="draft.action && !auditActionLabels[draft.action]"
            :value="draft.action"
          >
            {{ draft.action }}
          </option>
        </select></label
      >
      <label
        >开始时间<input v-model="draft.from" type="datetime-local"
      /></label>
      <label>结束时间<input v-model="draft.to" type="datetime-local" /></label>
    </div>
    <div class="history-filter-actions">
      <button class="button primary small" type="submit">查询历史</button
      ><button class="button secondary small" type="button" @click="clear">
        重置条件</button
      ><span class="muted small">{{ timezone }} · 含起止时间</span>
    </div>
    <p v-if="error" class="text-danger" role="alert">{{ error }}</p>
  </form>
</template>

<style scoped>
.history-filters {
  padding: 14px 18px;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-subtle);
}
.history-filters {
  align-items: end;
}
.extra-filters {
  display: contents;
}
.history-filters .shortcuts {
  grid-column: 2/-1;
  min-height: 34px;
}
.history-filters label {
  margin: 0;
  font-size: var(--text-xs);
}
.history-filters input,
.history-filters select {
  padding-block: 7px;
  padding-left: 10px;
  font-size: var(--text-xs);
  margin-top: 4px;
}
.history-filters input {
  padding-right: 10px;
}
.history-filter-actions {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 2px;
}
.history-filters p {
  grid-column: 1 / -1;
}
@media (min-width: 1440px) {
  .history-filters {
    grid-template-columns: repeat(6, minmax(0, 1fr));
  }
}
@media (max-width: 800px) {
  .history-filters {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    padding: 12px 14px;
  }
}
@media (max-width: 560px) {
  .history-filters .shortcuts {
    grid-column: 1/-1;
  }
  .history-filters {
    grid-template-columns: 1fr;
  }
}
</style>
