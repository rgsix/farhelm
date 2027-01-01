<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { AppTemplate } from "../docker-templates";
import type { Device, User } from "../api/types";
import { useListResource } from "../composables/useListResource";
import { useStackSubmission } from "../composables/useStackSubmission";
import {
  composeOperations,
  composeOutcome,
  stacksPath,
  type Stack,
  type ComposeOperation,
} from "../docker-stacks";
import { formatTime, hasPermission, terminalStates } from "../model";
import AppIcon from "./ui/AppIcon.vue";
import AppOverlay from "./ui/AppOverlay.vue";
import DevicePicker from "./DevicePicker.vue";
import DockerStackDrawer from "./DockerStackDrawer.vue";
import DockerTableScroll from "./DockerTableScroll.vue";
import StatusBadge from "./StatusBadge.vue";

const props = defineProps<{
  user: User;
  device?: Device;
  stacksDir?: string | null;
  deploymentIssue?: string;
  refreshVersion?: number;
}>();
const emit = defineEmits<{
  device: [id: string];
  task: [id: string];
  showStacks: [];
}>();
const templateRefresh = ref(0);
const filter = ref<string[]>([]),
  search = ref(""),
  query = ref("");
const drawer = ref<{ row?: Stack; history: boolean; template?: AppTemplate }>();
const removing = ref<Stack>(),
  removeVolumes = ref(false),
  deleteStack = ref(false);
const path = computed(() => {
  const params = new URLSearchParams();
  if (!props.device && filter.value[0])
    params.set("device_id", filter.value[0]);
  if (query.value) params.set("q", query.value);
  return (
    (props.device ? stacksPath(props.device.id) : "/docker/stacks") +
    (params.size ? "?" + params : "")
  );
});
const { items, loading, error, load, reset } = useListResource<Stack>(
  () => path.value,
  "items",
);
const {
  run,
  submitting,
  retry,
  locked,
  resubmit,
  error: problem,
  receipt,
  canRead,
  readFailed,
  readReceipt,
} = useStackSubmission(
  () => props.user,
  () => {
    if (drawer.value?.template) {
      search.value = query.value = "";
      filter.value = [];
      emit("showStacks");
    }
    close();
  },
  load,
);
watch(search, (value, _, cleanup) => {
  const timer = setTimeout(() => (query.value = value.trim()), 250);
  cleanup(() => clearTimeout(timer));
});
watch(
  path,
  () => {
    reset();
    void load();
  },
  { immediate: true },
);
watch(
  () => props.refreshVersion,
  () => void load(),
);
function busy(row: Stack) {
  return !terminalStates.has(row.last_status);
}
// Follow existing tasks and scoped operators without access to task history.
watch(items, (rows, _, cleanup) => {
  const latest = rows.find(
    (row) => row.last_task_id === receipt.value?.task_id,
  );
  if (latest && receipt.value && !canRead.value)
    receipt.value.status = latest.last_status;
  if (
    rows.some(
      (row) =>
        busy(row) &&
        (!canRead.value ||
          readFailed.value ||
          row.last_task_id !== receipt.value?.task_id),
    )
  ) {
    const timer = setTimeout(load, 4000);
    cleanup(() => clearTimeout(timer));
  }
});
function manage(deviceId?: string) {
  return hasPermission(props.user, "docker.manage", deviceId);
}
function open(row?: Stack, history = false) {
  problem.value = "";
  drawer.value = { row, history };
}
function fromTemplate(template: AppTemplate) {
  if (locked.value) return;
  problem.value = "";
  drawer.value = { template, history: false };
}
function close() {
  if (drawer.value?.template && retry.value) emit("showStacks");
  drawer.value = removing.value = undefined;
  problem.value = "";
}
function action(row: Stack, operation: ComposeOperation) {
  if (busy(row) || locked.value) return;
  run({
    deviceId: row.device_id,
    title: composeOperations[operation] + " · " + row.name,
    method: "POST",
    path: stacksPath(row.device_id, row.id) + "/actions",
    body: {
      v: 1,
      operation,
      ...(operation === "down" && {
        remove_volumes: removeVolumes.value,
        delete_stack: deleteStack.value,
      }),
    },
  });
}
</script>
<template>
  <slot
    v-if="$slots.catalog"
    name="catalog"
    :deploy="fromTemplate"
    :locked="locked"
    :refresh="templateRefresh"
  />
  <section v-else class="management" aria-label="托管服务栈">
    <div class="toolbar">
      <input
        v-model="search"
        type="search"
        maxlength="256"
        aria-label="搜索服务栈"
        :placeholder="device ? '搜索名称或简介' : '搜索名称、简介或设备'"
        @keydown.enter="query = search.trim()"
      />
      <DevicePicker
        v-if="!device"
        v-model="filter"
        label="设备"
        :multiple="false"
        empty-label="全部设备"
      />
      <div class="row-actions spacer">
        <button
          v-if="!device"
          class="button secondary small"
          :disabled="loading"
          @click="load"
        >
          <AppIcon name="refresh" :size="14" />刷新
        </button>
        <button
          v-if="manage(device?.id)"
          class="button primary"
          :disabled="locked"
          @click="open()"
        >
          <AppIcon name="plus" :size="16" />部署服务栈
        </button>
      </div>
    </div>
    <p v-if="error" class="notice-bar error" role="alert">{{ error }}</p>
    <template v-if="!drawer && !removing">
      <div v-if="retry" role="alert" class="notice-bar warn">
        {{ retry.title }} 的提交结果未确认。
        <button class="text-button" :disabled="submitting" @click="resubmit">
          按原请求重试
        </button>
      </div>
      <p v-else-if="problem" role="alert" class="notice-bar error">
        {{ problem }}
      </p>
      <div
        v-else-if="receipt"
        class="notice-bar"
        :class="{
          warn: receipt.status === 'UNKNOWN' || readFailed,
          error: receipt.status === 'FAILED',
        }"
        role="status"
      >
        <strong>{{ receipt.title }}</strong
        >{{ composeOutcome(receipt.status) }}
        <button
          v-if="canRead"
          class="text-button"
          @click="emit('task', receipt.task_id)"
        >
          查看任务
        </button>
        <span v-else-if="!terminalStates.has(receipt.status)"
          >无权读取任务回执，请核对服务栈状态。</span
        >
        <template v-if="readFailed && canRead"
          >未能读取任务回执。<button class="text-button" @click="readReceipt">
            重新读取回执
          </button></template
        >
      </div>
      <p
        v-if="!retry && !problem && receipt?.warnings?.length"
        class="notice-bar warn"
      >
        {{ receipt.warnings.join(" ") }}
      </p>
    </template>
    <DockerTableScroll v-if="items.length">
      <table aria-label="服务栈列表">
        <thead>
          <tr>
            <th>服务栈</th>
            <th v-if="!device">所属设备</th>
            <th>当前版本</th>
            <th>最近操作</th>
            <th>更新时间</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in items" :key="row.id">
            <td>
              <strong>{{ row.name }}</strong>
              <button
                v-if="row.warnings.length"
                :title="row.warnings.join(' ')"
                class="risk nowrap"
                :disabled="locked"
                @click="open(row)"
              >
                {{ row.warnings.length }} 项提醒
              </button>
              <span v-if="row.template_id" class="meta"
                >来自
                {{
                  row.template_id.startsWith("builtin:")
                    ? row.template_id.slice(8)
                    : "自定义模板"
                }}
                · v{{ row.template_version }}</span
              >
              <span v-if="row.description" class="meta">{{
                row.description
              }}</span>
            </td>
            <td v-if="!device">
              <button
                class="text-button"
                @click="emit('device', row.device_id)"
              >
                {{ row.device_name || row.device_id }}
              </button>
            </td>
            <td>v{{ row.current_revision }}</td>
            <td>
              <button
                v-if="
                  row.last_task_id &&
                  hasPermission(user, 'tasks.read', row.device_id)
                "
                class="text-button"
                title="查看任务"
                @click="emit('task', row.last_task_id)"
              >
                {{ composeOperations[row.last_operation] }}
              </button>
              <template v-else>{{
                composeOperations[row.last_operation]
              }}</template>
              <div class="meta"><StatusBadge :status="row.last_status" /></div>
            </td>
            <td class="nowrap">{{ formatTime(row.updated_at) }}</td>
            <td class="actions-cell">
              <div class="row-actions">
                <button
                  class="text-button"
                  :disabled="locked"
                  @click="open(row)"
                >
                  {{ manage(row.device_id) ? "编辑 / 部署" : "查看配置" }}
                </button>
                <template v-if="manage(row.device_id)">
                  <button
                    v-for="op in ['pull_up', 'restart', 'stop'] as const"
                    :key="op"
                    class="text-button"
                    :disabled="locked || busy(row)"
                    @click="action(row, op)"
                  >
                    {{ composeOperations[op].replace("服务栈", "") }}
                  </button>
                </template>
                <button
                  class="text-button"
                  :disabled="locked"
                  @click="open(row, true)"
                >
                  {{ manage(row.device_id) ? "历史与回滚" : "历史版本" }}
                </button>
                <button
                  v-if="manage(row.device_id)"
                  class="text-button danger"
                  :disabled="locked || busy(row)"
                  @click="
                    removing = row;
                    removeVolumes = deleteStack = false;
                    problem = '';
                  "
                >
                  卸载
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </DockerTableScroll>
    <p v-else-if="!error" role="status" class="empty">
      {{
        loading
          ? "正在读取服务栈…"
          : query || filter.length
            ? "没有匹配的服务栈"
            : "暂无托管服务栈"
      }}
    </p>
    <AppOverlay
      v-if="removing && manage(removing.device_id)"
      variant="modal"
      size="sm"
      label="卸载服务栈"
      :dismissible="!submitting"
      @close="close"
    >
      <form class="management-form" @submit.prevent="action(removing, 'down')">
        <h2>卸载服务栈 · {{ removing.name }}</h2>
        <p>
          将停止并移除
          {{ removing.device_name }} 上此服务栈的容器和网络，默认保留数据卷。
        </p>
        <label class="check"
          ><input
            type="checkbox"
            v-model="removeVolumes"
            :disabled="locked"
          />同时删除命名卷（-v）</label
        >
        <label class="check"
          ><input
            type="checkbox"
            v-model="deleteStack"
            :disabled="locked"
          />卸载成功后移除托管记录</label
        >
        <p v-if="removeVolumes || deleteStack" class="notice-bar warn">
          {{ removeVolumes ? "卷内数据将被删除，无法撤销。" : ""
          }}{{ deleteStack ? "配置文件和历史版本也将被移除。" : "" }}
        </p>
        <p v-if="problem" role="alert" class="notice-bar error">
          {{ problem }}
        </p>
        <p v-if="retry" role="alert" class="notice-bar warn">
          提交结果未确认，请按原请求重试。
        </p>
        <div class="form-actions">
          <button
            type="button"
            class="button secondary"
            :disabled="submitting"
            @click="close"
          >
            取消
          </button>
          <button
            v-if="retry"
            class="button secondary"
            type="button"
            :disabled="submitting"
            @click="resubmit"
          >
            按原请求重试
          </button>
          <button
            v-else
            class="button danger-outline"
            :disabled="locked"
            type="submit"
          >
            确认卸载
          </button>
        </div>
      </form>
    </AppOverlay>
  </section>
  <DockerStackDrawer
    v-if="drawer"
    :row="drawer.row"
    :template="drawer.template"
    @template-saved="templateRefresh++"
    :history="drawer.history"
    :device="device"
    :initial-device="filter[0]"
    :stacks-dir="stacksDir"
    :deployment-issue="deploymentIssue"
    :user="user"
    :locked="locked"
    :error="problem"
    :retry="!!retry"
    :submitting="submitting"
    @submit="run"
    @deploy="action($event, 'deploy')"
    @retry="resubmit"
    @close="close"
  />
</template>
<style scoped src="../styles/docker-management.css"></style>
<style scoped>
.toolbar input {
  flex: 1 1 200px;
  max-width: 360px;
  margin: 0;
}
.toolbar .device-picker {
  width: auto;
  max-width: 100%;
}
.toolbar :deep(.picker-check small) {
  font-size: var(--text-xs);
}
.risk {
  font-size: var(--text-xs);
  border-radius: var(--radius-pill);
  padding: 2px 8px;
  margin-left: 6px;
}
</style>
