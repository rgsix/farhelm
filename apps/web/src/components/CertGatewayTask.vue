<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api } from "../api/client";
import type { Task, TaskStatus } from "../api/types";
import { certError } from "../cert-center";
import { statusLabels, terminalStates } from "../model";

const props = defineProps<{
  taskId: string;
  title: string;
  filesReady?: boolean;
}>();
const emit = defineEmits<{
  task: [id: string];
  finished: [status: TaskStatus];
}>();
const status = ref<TaskStatus>();
const error = ref("");
const retry = ref(0);
const finished = computed(
  () => !!status.value && terminalStates.has(status.value),
);
const tone = computed(() => {
  if (error.value || status.value === "UNKNOWN") return "warning";
  if (status.value === "SUCCEEDED") return "success";
  return finished.value ? "danger" : "";
});

watch(
  [() => props.taskId, retry],
  ([id], _, cleanup) => {
    const controller = new AbortController();
    let timer: number | undefined;
    cleanup(() => {
      controller.abort();
      window.clearTimeout(timer);
    });
    status.value = undefined;
    error.value = "";
    async function read() {
      try {
        const task = await api.request<Task>(
          "/tasks/" + encodeURIComponent(id),
          {
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) return;
        status.value = task.status;
        if (terminalStates.has(task.status)) emit("finished", task.status);
        else timer = window.setTimeout(read, 2000);
      } catch (e) {
        if (!controller.signal.aborted) error.value = certError(e);
      }
    }
    void read();
  },
  { immediate: true },
);
</script>
<template>
  <div class="notice cert-receipt" :class="tone" role="status">
    <div>
      <strong>{{ title }}</strong>
      <p v-if="error">暂时无法确认部署结果。{{ error }}</p>
      <p v-else-if="status === 'SUCCEEDED'">网关部署成功。</p>
      <p v-else-if="status === 'UNKNOWN'">
        部署结果未知，请核对设备状态与任务回执后再同步。
      </p>
      <p v-else-if="finished && status">
        网关部署失败（{{
          statusLabels[status]
        }}），请查看任务详情并核对设备状态。
      </p>
      <p v-else>
        {{ filesReady ? "证书已落盘，正在部署网关…" : "正在部署网关…" }}
        {{ status && statusLabels[status] }}
      </p>
    </div>
    <div class="cert-actions">
      <button v-if="error" type="button" class="text-button" @click="retry++">
        重新查询
      </button>
      <button type="button" class="text-button" @click="emit('task', taskId)">
        查看任务详情
      </button>
      <slot v-if="finished || error" />
    </div>
  </div>
</template>
