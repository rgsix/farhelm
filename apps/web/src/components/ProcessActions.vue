<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { api, ApiError } from "../api/client";
import { formatTime } from "../model";
import type { ProcessRow } from "../processes";
import { outcomeLabels, type ProcessOutcome } from "../processes";
const props = defineProps<{
  base: string;
  deviceName: string;
  row: ProcessRow;
  canForce: boolean;
  stale: boolean;
}>();
const emit = defineEmits<{
  freeze: [value: boolean];
  settled: [outcome: ProcessOutcome, id: string];
}>();
type Signal = "Term" | "Kill";
type Approval = {
  task_id: string;
  signal: Signal;
  row: ProcessRow;
  confirmation: string;
  remaining_ms: number;
};
type Receipt = {
  task_id: string;
  signal: Signal;
  result: { outcome: ProcessOutcome } | null;
};
const path = props.base + "/" + props.row.ref;
const approval = ref<Approval>(),
  receipt = ref<Receipt>(),
  reason = ref(""),
  entered = ref(""),
  pending = ref(false),
  error = ref(""),
  uncertain = ref("");
const remaining = ref(0),
  force = computed(() => approval.value?.signal === "Kill");
const canConfirm = computed(
  () =>
    !!approval.value &&
    !pending.value &&
    remaining.value > 0 &&
    !!reason.value.trim() &&
    (!force.value ||
      (props.canForce && entered.value === String(props.row.pid))),
);
const stillRunning = computed(
  () =>
    receipt.value?.signal === "Term" &&
    receipt.value?.result?.outcome === "running",
);
let clock = 0,
  disposed = false,
  poll = 0;
function cancel() {
  window.clearInterval(clock);
  approval.value = undefined;
  reason.value = "";
  entered.value = "";
  emit("freeze", false);
}
function message(e: unknown) {
  return e instanceof Error ? e.message : "无法核验进程，请刷新后重试。";
}
async function prepare(signal: Signal) {
  if (
    props.stale ||
    pending.value ||
    approval.value ||
    uncertain.value ||
    (signal === "Kill" && (!props.canForce || !stillRunning.value))
  )
    return;
  pending.value = true;
  error.value = "";
  emit("freeze", true);
  const before = performance.now();
  try {
    const pin = await api.request<Approval>(path + "/prepare", {
      method: "POST",
      body: {
        v: 1,
        signal,
        ...(signal === "Kill" ? { previous: receipt.value?.task_id } : {}),
      },
    });
    if (disposed) return;
    if (
      pin.signal !== signal ||
      pin.row.ref !== props.row.ref ||
      pin.row.pid !== props.row.pid ||
      pin.row.blocked ||
      (signal === "Kill" && !props.canForce)
    )
      throw new Error("实例或权限已变化，请重新核验。");
    approval.value = pin;
    const tick = () => {
      remaining.value = Math.max(
        0,
        Math.ceil((pin.remaining_ms - (performance.now() - before)) / 1000),
      );
      if (!remaining.value) {
        error.value = "确认已过期，请重新核验。";
        cancel();
      }
    };
    clock = window.setInterval(tick, 250);
    tick();
  } catch (e) {
    if (!disposed) {
      error.value = message(e);
      cancel();
    }
  } finally {
    pending.value = false;
  }
}
function apply(value: Receipt) {
  if (disposed) return;
  if (!value.result) return;
  pending.value = false;
  receipt.value = value;
  uncertain.value = "";
  if (value.result.outcome === "unknown") uncertain.value = value.task_id;
  emit("freeze", false);
  emit("settled", value.result.outcome, value.task_id);
}
async function read(id: string, attempt = 0) {
  if (disposed) return;
  try {
    const value = await api.request<Receipt>(path + "/operations/" + id);
    if (disposed) return;
    if (!value.result && attempt < 30) {
      poll = window.setTimeout(() => read(id, attempt + 1), 900);
      return;
    }
    if (value.result) {
      apply(value);
      return;
    }
  } catch (e) {
    if (!disposed) error.value = message(e);
  }
  if (!disposed) {
    uncertain.value = id;
    pending.value = false;
    emit("freeze", false);
  }
}
async function confirm() {
  const pin = approval.value;
  if (!pin || !canConfirm.value) return;
  pending.value = true;
  window.clearInterval(clock);
  const body = {
    v: 1,
    signal: pin.signal,
    confirmation: pin.confirmation,
    reason: reason.value.trim(),
    ...(force.value ? { confirm_pid: Number(entered.value) } : {}),
  };
  approval.value = undefined;
  entered.value = "";
  reason.value = "";
  error.value = "";
  try {
    const value = await api.request<Receipt>(path + "/terminate", {
      method: "POST",
      body,
      idempotencyKey: pin.task_id,
    });
    if (disposed) return;
    if (value.result) apply(value);
    else void read(pin.task_id);
  } catch (e) {
    if (disposed) return;
    if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
      pending.value = false;
      error.value = message(e);
      emit("freeze", false);
    } else void read(pin.task_id);
  }
}
watch(
  () => props.canForce,
  () => {
    if (force.value && !props.canForce) cancel();
  },
);
onBeforeUnmount(() => {
  disposed = true;
  window.clearInterval(clock);
  window.clearTimeout(poll);
});
</script>
<template>
  <section class="signal" aria-label="单进程操作">
    <p v-if="error" role="alert" class="notice warning">{{ error }}</p>
    <div v-if="approval" class="review">
      <strong>{{ force ? "强制结束 · SIGKILL" : "请求结束 · SIGTERM" }}</strong>
      <p>
        {{ deviceName }} / {{ approval.row.name }} · PID {{ row.pid }}<br />{{
          approval.row.user
        }}
        · {{ formatTime(approval.row.started_at) }} 启动<br />关联服务 ·
        {{ approval.row.service || "未识别" }}
      </p>
      <p :class="force ? 'notice warning' : 'muted'">
        {{
          force
            ? "进程无法自行清理，未保存的数据可能丢失。"
            : "只向选中的进程发送请求，不会自动强制结束。"
        }}
      </p>
      <label
        >操作原因<input
          v-model="reason"
          maxlength="240"
          autocomplete="off"
          placeholder="请勿填写口令或密钥"
      /></label>
      <label v-if="force"
        >输入 PID {{ row.pid }} 确认<input
          v-model="entered"
          inputmode="numeric"
          autocomplete="off"
      /></label>
      <small>{{ remaining }} 秒内有效</small>
      <div class="actions">
        <button class="button secondary small" @click="cancel">取消</button
        ><button
          class="button small"
          :class="{ danger: force }"
          :disabled="!canConfirm"
          @click="confirm"
        >
          {{ force ? "确认强制结束" : "确认发送" }}
        </button>
      </div>
    </div>
    <p v-else-if="pending" role="status">正在核验进程和操作结果…</p>
    <template v-else-if="uncertain">
      <p class="notice warning">
        结果不确定，请勿重复操作。任务 {{ uncertain }}
      </p>
      <button
        class="text-button"
        @click="
          error = '';
          pending = true;
          read(uncertain);
        "
      >
        查询原任务结果
      </button>
    </template>
    <template v-else>
      <p v-if="receipt?.result" role="status">
        {{ outcomeLabels[receipt.result.outcome] }}
      </p>
      <p v-if="stale" class="muted">快照已过期，请先刷新。</p>
      <template v-else-if="stillRunning">
        <p class="muted">
          可以继续等待并刷新进程状态。{{
            canForce ? "强制结束需要再次确认。" : "当前账号没有强制结束权限。"
          }}
        </p>
        <button
          v-if="canForce"
          class="button danger-outline small"
          @click="prepare('Kill')"
        >
          强制结束
        </button>
      </template>
      <button
        v-else-if="!receipt || receipt.result?.outcome === 'not_sent'"
        class="button danger-outline small"
        @click="prepare('Term')"
      >
        请求结束
      </button>
    </template>
  </section>
</template>
<style scoped>
.signal,
.review {
  display: grid;
  gap: 9px;
  min-width: 0;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.review input {
  width: 100%;
  min-width: 0;
}
.danger {
  background: #b42e39;
  color: #fff;
}
</style>
