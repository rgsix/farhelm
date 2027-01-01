<script setup lang="ts">
import DevicePicker from "./DevicePicker.vue";
import { computed, reactive, ref, onBeforeUnmount } from "vue";
import type { CommandResponse, Device, User } from "../api/types";
import { api } from "../api/client";
import { canExecute, CommandAttempt, parseCommand } from "../model";
const props = defineProps<{
  devices: Device[];
  user: User;
  initialDevice?: string;
}>();
const emit = defineEmits<{ created: [id: string]; close: [] }>();
const form = reactive({
  device_id: props.initialDevice ?? "",
  argv: '["/usr/bin/uptime"]',
  cwd: "/tmp",
  ttl_seconds: 300,
});
const advanced = ref(false),
  program = ref("/usr/bin/uptime"),
  lines = ref("");
const argv = computed(() =>
  advanced.value
    ? form.argv
    : JSON.stringify([
        program.value,
        ...(lines.value ? lines.value.replace(/\n$/, "").split("\n") : []),
      ]),
);
function toggleMode() {
  error.value = "";
  if (advanced.value) {
    try {
      const values = JSON.parse(form.argv);
      if (
        !Array.isArray(values) ||
        !values.length ||
        values.some((v) => typeof v !== "string" || !v || /[\r\n]/.test(v))
      )
        throw new Error();
      program.value = values[0];
      lines.value = values.slice(1).join("\n");
    } catch {
      error.value =
        "仅非空、单行的字符串参数可切回分行编辑。请检查 JSON 数组。";
      return;
    }
  } else form.argv = argv.value;
  advanced.value = !advanced.value;
}
const seconds = ref<number | "">(30),
  kib = ref<number | "">(256);
const target = computed(
  () =>
    props.devices.find((d) => d.id === form.device_id)?.name ?? form.device_id,
);
const attempt = ref<CommandAttempt | null>(null);
const busy = ref(false);
const error = ref("");
async function submit() {
  if (busy.value || attempt.value?.state === "confirmed") return;
  error.value = "";
  try {
    if (!attempt.value) {
      const request = parseCommand({
        ...form,
        argv: argv.value,
        timeout_ms:
          seconds.value === "" ? NaN : Math.round(seconds.value * 1000),
        max_output_bytes: kib.value === "" ? NaN : Math.round(kib.value * 1024),
      });
      if (!canExecute(props.user, request.device_id))
        throw new Error("当前账号无权在此设备执行命令");
      attempt.value = new CommandAttempt(request);
    }
    busy.value = true;
    attempt.value.state = "pending";
    const result = await api.request<CommandResponse>("/commands", {
      method: "POST",
      body: attempt.value.request,
      idempotencyKey: attempt.value.key,
    });
    attempt.value.state = "confirmed";
    attempt.value.taskId = result.task_id;
    emit("created", result.task_id);
  } catch (e) {
    error.value = e instanceof Error ? e.message : "提交失败";
    if (attempt.value) attempt.value.state = "uncertain";
  } finally {
    busy.value = false;
  }
}
function reset() {
  if (
    attempt.value?.state === "uncertain" &&
    !window.confirm(
      "上一次请求可能已经创建任务。请先核对任务中心；继续新建会使用新的幂等键，并可能再次执行相同命令。确定新建？",
    )
  )
    return;
  attempt.value = null;
  error.value = "";
}
function close() {
  if (
    attempt.value?.state === "uncertain" &&
    !window.confirm(
      "上次提交结果尚未确认。关闭后将失去本次重试键，请先在任务中心核对。仍然关闭？",
    )
  )
    return;
  emit("close");
}
function warnUnload(event: BeforeUnloadEvent) {
  if (attempt.value?.state === "uncertain" || busy.value) {
    event.preventDefault();
    event.returnValue = "";
  }
}
window.addEventListener("beforeunload", warnUnload);
onBeforeUnmount(() => window.removeEventListener("beforeunload", warnUnload));
</script>
<template>
  <section class="panel exec-panel" aria-labelledby="exec-title">
    <div class="panel-heading">
      <div>
        <div class="eyebrow">AUTHORIZED EXEC</div>
        <h2 id="exec-title">执行单条命令</h2>
      </div>
      <button
        class="icon-button"
        :disabled="busy"
        aria-label="关闭命令表单"
        @click="close"
      >
        ×
      </button>
    </div>
    <div class="notice neutral">
      单账号执行；命令与 Agent 共享主机权限，平台记录不等于端点强隔离
    </div>
    <form @submit.prevent="submit">
      <fieldset :disabled="busy || !!attempt">
        <DevicePicker
          label="目标设备"
          appearance="field"
          purpose="exec"
          :multiple="false"
          :seed="devices"
          :disabled="busy || !!attempt"
          :model-value="form.device_id ? [form.device_id] : []"
          @update:model-value="form.device_id = $event[0] ?? ''"
        />
        <button type="button" class="text-button" @click="toggleMode">
          {{ advanced ? "分行编辑" : "高级模式 · JSON" }}
        </button>
        <template v-if="!advanced">
          <label
            >程序<input
              v-model="program"
              class="mono"
              required
              spellcheck="false"
              placeholder="/usr/bin/uptime"
          /></label>
          <label
            >参数（每行一个）<textarea
              v-model="lines"
              rows="3"
              class="mono"
              spellcheck="false"
              placeholder="无需引号，参数中的空格将保留"
            ></textarea>
          </label>
        </template>
        <label v-else
          >程序与参数 · JSON 数组<textarea
            v-model="form.argv"
            class="mono"
            rows="3"
            spellcheck="false"
            required
            aria-describedby="argv-hint"
          ></textarea>
        </label>
        <p id="argv-hint" class="field-hint">
          每个参数独立传入，不自动拼接 Shell。管道、重定向和变量不会被展开
        </p>
        <label
          >工作目录<input
            v-model="form.cwd"
            class="mono"
            required
            maxlength="4096"
            placeholder="/tmp"
        /></label>
        <div class="form-grid">
          <label
            >执行超时（秒）<input
              v-model.number="seconds"
              type="number"
              min="0.1"
              max="3600"
              step="0.001"
              required /></label
          ><label
            >排队有效期（秒）<input
              v-model.number="form.ttl_seconds"
              type="number"
              min="1"
              max="86400"
              step="1"
              required
          /></label>
        </div>
        <label
          >输出上限（KiB）<input
            v-model.number="kib"
            type="number"
            min="0"
            max="1024"
            step="0.0009765625"
            required
        /></label>
        <p class="field-hint">
          离线设备将在有效期内等待。输出超限需中止并标记审计状态，不会静默忽略
        </p>
        <div class="notice neutral" style="overflow-wrap: anywhere">
          <strong>执行预览 · {{ target || "请选择设备" }}</strong>
          <div class="mono">{{ form.cwd }} · {{ argv }}</div>
          超时 {{ seconds }} 秒 · 排队
          {{
            form.ttl_seconds && form.ttl_seconds % 60 === 0
              ? form.ttl_seconds / 60 + " 分钟"
              : form.ttl_seconds + " 秒"
          }}
          · 输出 {{ kib }} KiB
        </div>
      </fieldset>
      <div v-if="error" class="notice danger" role="alert">{{ error }}</div>
      <div v-if="attempt?.state === 'uncertain'" class="notice warning">
        提交结果尚未确认。重试会沿用相同幂等键与原始参数，避免重复创建任务；请勿通过刷新页面重试
      </div>
      <div v-if="attempt?.state === 'confirmed'" class="notice success">
        任务已创建：<span class="mono">{{ attempt.taskId }}</span
        >。已锁定本次提交，可在任务中心查看
      </div>
      <div v-if="attempt" class="field-hint mono">幂等键 {{ attempt.key }}</div>
      <div class="form-actions">
        <button
          v-if="attempt && !busy"
          type="button"
          class="button secondary"
          @click="reset"
        >
          新建另一条任务</button
        ><button
          class="button primary"
          type="submit"
          :disabled="
            busy ||
            attempt?.state === 'confirmed' ||
            !form.device_id ||
            !canExecute(user, form.device_id)
          "
        >
          {{
            busy
              ? "正在提交…"
              : attempt?.state === "uncertain"
                ? "使用原请求重试"
                : attempt?.state === "confirmed"
                  ? "已提交"
                  : "确认创建并执行"
          }}
        </button>
      </div>
    </form>
  </section>
</template>
