<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { api } from "../api/client";
import type {
  AuditEntry,
  HistoryPage,
  Task,
  TerminalSession,
  User,
} from "../api/types";
import {
  auditActionLabels,
  auditOutcome,
  deviceAuditActionLabels,
} from "../audit";
import { deviceActivityTabs, type ActivityTab } from "../device-navigation";
import { formatTime, statusLabels } from "../model";
import { taskTitle } from "../task-summary";
import ActorIdentity from "./ActorIdentity.vue";
import AuditActor from "./AuditActor.vue";
import AuditDetails from "./AuditDetails.vue";
import DeviceCommandHistory from "./DeviceCommandHistory.vue";
import StatusBadge from "./StatusBadge.vue";
import AppTabs from "./ui/AppTabs.vue";

const props = defineProps<{
  deviceId: string;
  deviceName: string;
  user: User;
  jumpKey?: number;
  initialTab?: ActivityTab;
  initialAuditQuery?: string;
}>();
const emit = defineEmits<{
  task: [id: string];
  replay: [session: TerminalSession, seq: number];
}>();
const tabs = computed(() => deviceActivityTabs(props.user));
const active = ref<ActivityTab>();
const query = ref("");
const filter = ref("");
const audit = shallowRef<AuditEntry[]>([]);
const tasks = shallowRef<Task[]>([]);
const busy = ref(false);
const error = ref("");
const next = ref<string | null>(null);
let applied = new URLSearchParams();
let pending: AbortController | undefined;
onBeforeUnmount(() => pending?.abort());

function select(id?: string, initialQuery = "") {
  const tab = tabs.value.find((tab) => tab.id === id) ?? tabs.value[0];
  active.value = tab?.id;
  query.value = tab?.id === "audit" ? initialQuery : "";
  filter.value = "";
  search();
}
watch(
  [
    () => props.deviceId,
    () => tabs.value.map((tab) => tab.id).join(),
    () => props.jumpKey,
    () => props.initialTab,
    () => props.initialAuditQuery,
  ],
  () =>
    select(
      props.jumpKey
        ? "commands"
        : (props.initialTab ?? (props.initialAuditQuery ? "audit" : undefined)),
      props.initialAuditQuery,
    ),
  { immediate: true },
);

function search() {
  pending?.abort();
  busy.value = false;
  error.value = "";
  next.value = null;
  audit.value = [];
  tasks.value = [];
  applied = new URLSearchParams({ device_id: props.deviceId, limit: "30" });
  if (query.value.trim()) applied.set("q", query.value.trim());
  if (filter.value)
    applied.set(active.value === "audit" ? "action" : "status", filter.value);
  void load();
}

async function load() {
  const tab = active.value;
  if (!tab || tab === "commands" || busy.value) return;
  const params = new URLSearchParams(applied);
  if (next.value) params.set("cursor", next.value);
  pending = new AbortController();
  const { signal } = pending;
  busy.value = true;
  error.value = "";
  try {
    const data = await api.request<
      { page: HistoryPage } & ({ audit: AuditEntry[] } | { tasks: Task[] })
    >(`/${tab}?${params}`, { signal });
    if (signal.aborted) return;
    if ("audit" in data)
      audit.value = [...audit.value, ...data.audit.map(redactEntry)];
    else tasks.value = [...tasks.value, ...data.tasks];
    next.value = data.page?.next_cursor ?? null;
  } catch (e) {
    if (!signal.aborted)
      error.value = e instanceof Error ? e.message : "读取记录失败";
  } finally {
    if (!signal.aborted) busy.value = false;
  }
}

// Mask sensitive structured fields before rendering either summaries or details.
function redactEntry(entry: AuditEntry): AuditEntry {
  if (!entry.detail) return entry;
  const detail = JSON.stringify(entry.detail, (key, value) =>
    /password|passwd|secret|token|private[_-]?key|api[_-]?key|credential|authorization|cookie|^env$|^argv$/i.test(
      key,
    )
      ? "******"
      : value,
  );
  return { ...entry, detail: JSON.parse(detail) };
}
</script>

<template>
  <section v-if="active" class="device-activity" aria-label="活动与审计">
    <AppTabs
      label="活动与审计"
      :items="tabs"
      :model-value="active"
      @update:model-value="select($event)"
    />
    <DeviceCommandHistory
      v-if="active === 'commands'"
      :key="deviceId"
      :device-id="deviceId"
      :device-name="deviceName"
      :jump-key="jumpKey"
      @replay="(session, seq) => emit('replay', session, seq)"
    />
    <div v-else class="panel activity-list">
      <form class="activity-filters" @submit.prevent="search">
        <input
          v-model="query"
          type="search"
          maxlength="256"
          :aria-label="active === 'audit' ? '搜索本机审计' : '搜索本机任务'"
          :placeholder="
            active === 'audit'
              ? '搜索事件、操作人或任务 ID'
              : '搜索任务 ID、提交人或命令'
          "
        />
        <select
          v-model="filter"
          :aria-label="active === 'audit' ? '事件类型' : '任务状态'"
          @change="search"
        >
          <option value="">
            {{ active === "audit" ? "全部事件" : "全部状态" }}
          </option>
          <option
            v-for="(label, value) in active === 'audit'
              ? deviceAuditActionLabels
              : statusLabels"
            :key="value"
            :value="value"
          >
            {{ label }}
          </option>
        </select>
        <button class="button primary" type="submit">查询</button>
        <button type="button" class="button secondary" @click="select(active)">
          重置
        </button>
      </form>
      <template v-if="active === 'audit'">
        <article v-for="entry in audit" :key="entry.id" class="activity-row">
          <div>
            <strong>{{
              auditActionLabels[entry.action] ?? entry.action
            }}</strong>
            <time>{{ formatTime(entry.at) }}</time>
          </div>
          <div><AuditActor :entry="entry" /></div>
          <span>{{ auditOutcome(entry) }}</span>
          <AuditDetails :entry="entry" :show-raw="false" />
        </article>
      </template>
      <template v-else>
        <button
          v-for="task in tasks"
          :key="task.task_id"
          type="button"
          class="activity-row task-row"
          @click="emit('task', task.task_id)"
        >
          <span>
            <strong>{{ taskTitle(task) }}</strong>
            <small class="muted block mono">{{ task.task_id }}</small>
          </span>
          <span
            >提交人 ·
            <ActorIdentity :id="task.actor_id" :username="task.actor_username"
          /></span>
          <StatusBadge :status="task.status" />
          <time>{{ formatTime(task.created_at) }}</time>
        </button>
      </template>
      <div class="activity-footer">
        <p v-if="busy" role="status">正在读取…</p>
        <template v-else-if="error">
          <p role="alert" class="text-danger">{{ error }}</p>
          <button class="button secondary small" @click="load">重试</button>
        </template>
        <p v-else-if="!audit.length && !tasks.length" role="status">
          暂无匹配的{{ active === "audit" ? "审计记录" : "任务" }}
        </p>
        <button
          v-else-if="next"
          type="button"
          class="button secondary small"
          @click="load"
        >
          加载更多
        </button>
        <span v-else>已显示全部 {{ audit.length + tasks.length }} 条记录</span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.device-activity {
  min-width: 0;
  font-variant-numeric: tabular-nums;
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.activity-list {
  margin-top: 16px;
}
.activity-filters,
.activity-footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 16px;
}
.activity-filters input,
.activity-filters select {
  width: auto;
  margin: 0;
  min-width: 0;
  font-size: var(--text-sm);
}
.activity-filters input {
  flex: 1 1 240px;
}
.activity-filters select {
  flex: 0 1 200px;
}
.activity-row {
  display: grid;
  grid-template-columns:
    minmax(0, 1.4fr) minmax(0, 1fr) minmax(100px, 0.7fr)
    minmax(0, 1fr);
  gap: 10px 16px;
  align-items: start;
  justify-items: start;
  padding: 14px 16px;
  border: 0;
  border-top: 1px solid var(--border);
}
.activity-row :deep(.audit-details) {
  min-width: 0;
  max-width: 100%;
}
.activity-row :deep(.audit-details[open]) {
  grid-column: 1 / -1;
  width: 100%;
}
.task-row {
  width: 100%;
  text-align: left;
  color: var(--text-primary);
  background: transparent;
}
.task-row:hover {
  background: var(--surface-hover);
}
time {
  display: block;
  color: var(--text-muted);
  font-size: var(--text-xs);
}
.activity-footer {
  justify-content: center;
  border-top: 1px solid var(--border);
  color: var(--text-muted);
}
@media (max-width: 800px) {
  .activity-row {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .activity-row > :nth-child(3) {
    grid-column: 2;
    grid-row: 1;
  }
  .activity-filters select {
    flex: 1 1 120px;
  }
}
</style>
