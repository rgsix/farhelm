<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from "vue";
import { api, ApiError } from "../api/client";
import { formatTime, hasPermission } from "../model";
import type { Device, User } from "../api/types";
import {
  actionLabels,
  serviceResults,
  type Action,
  type Operation,
  type ServiceDetail,
} from "../services";
import { elapsed } from "../processes";
const props = defineProps<{
  target: string;
  device: Device;
  user: User;
  detail: ServiceDetail;
  tab: string;
}>();
const emit = defineEmits<{
  refresh: [];
  task: [id: string];
  audit: [id: string];
}>();
type Approval = {
  operation: Action;
  unit: string;
  remaining_ms: number;
  confirmation: string;
  task_id: string;
  stale: boolean;
  checks: { name: string; kind: string }[];
  before: {
    active: string;
    sub: string;
    pid: number | null;
    started_at: number | null;
  };
};
const labels: Record<string, string> = {
  waiting: "等待回执",
  checking: "正在复检",
  unverified: "业务未验证",
  stopped: "已按预期停止，跳过业务探测",
  passed: "业务探测通过",
  unhealthy: "业务探测异常",
  service_failed: "服务状态异常或实例已变化",
};
const reasons: Record<string, string> = {
  no_checks: "未关联检查或 Agent 不支持复检",
  no_business: "无有效的 HTTP / TCP 结果",
  configuration: "关联或检查配置已变化",
  connection: "原连接或授权已失效",
  interrupted: "探测超时或中断",
};
const pending = ref(false),
  error = ref(""),
  reason = ref(""),
  entered = ref(""),
  remaining = ref(0),
  pin = ref<Approval>(),
  receipt = ref<Operation>(),
  history = ref<Operation[]>([]),
  uncertain = ref("");
let clock = 0,
  timer = 0,
  disposed = false;
function clear() {
  window.clearInterval(clock);
  pin.value = undefined;
  entered.value = reason.value = "";
}
async function list() {
  try {
    history.value = (
      await api.request<{ items: Operation[] }>(props.target + "/operations")
    ).items;
  } catch (e) {
    history.value = [];
    error.value = (e as Error).message;
  }
}
watch(
  () => props.tab,
  (tab) => {
    clear();
    error.value = "";
    if (tab === "history") void list();
  },
);
watch(
  () => [props.detail.revision, props.detail.actions.join("/")].join(":"),
  () => {
    if (pin.value) {
      clear();
      error.value = "服务状态或操作权限已变化，请重新确认。";
    }
  },
);
async function prepare(operation: Action) {
  pending.value = true;
  error.value = "";
  receipt.value = undefined;
  const start = performance.now(),
    revision = props.detail.revision;
  try {
    const value = await api.request<Approval>(props.target + "/prepare", {
      method: "POST",
      body: { v: 1, operation, revision },
    });
    if (disposed || props.tab !== "overview") return;
    if (
      value.unit !== props.detail.unit ||
      value.operation !== operation ||
      revision !== props.detail.revision ||
      !props.detail.actions.includes(operation)
    )
      throw Error("服务已变化，请重新确认。");
    pin.value = value;
    function tick() {
      remaining.value = Math.ceil(
        (value.remaining_ms - (performance.now() - start)) / 1000,
      );
      if (remaining.value <= 0) {
        clear();
        error.value = "确认已过期，请重新核验。";
      }
    }
    clock = window.setInterval(tick, 250);
    tick();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    pending.value = false;
  }
}
function update(r: Operation) {
  if (disposed) return;
  const prior = receipt.value;
  receipt.value = r;
  uncertain.value = "";
  error.value = "";
  if (r.result && !prior?.result) emit("refresh");
  if (["waiting", "checking"].includes(r.verification.status)) {
    timer = window.setTimeout(() => read(r.task_id), 1200);
  } else {
    pending.value = false;
    if (r.status === "UNKNOWN") uncertain.value = r.task_id;
    if (props.tab === "history") void list();
    emit("refresh");
  }
}
async function read(id: string) {
  if (disposed) return;
  pending.value = true;
  try {
    update(await api.request<Operation>(props.target + "/verifications/" + id));
  } catch (e) {
    error.value = "未能确认结果，请勿重复操作。" + (e as Error).message;
    uncertain.value = id;
    pending.value = false;
  }
}
async function confirm() {
  const p = pin.value;
  if (
    !p ||
    pending.value ||
    remaining.value <= 0 ||
    !reason.value.trim() ||
    (p.operation === "stop" && entered.value !== p.unit)
  )
    return;
  pending.value = true;
  const body = {
    v: 1,
    confirmation: p.confirmation,
    operation: p.operation,
    reason: reason.value.trim(),
    ...(p.operation === "stop" ? { confirm_unit: entered.value } : {}),
  };
  clear();
  try {
    update(
      await api.request<Operation>(props.target + "/control", {
        method: "POST",
        idempotencyKey: p.task_id,
        body,
      }),
    );
  } catch (e) {
    pending.value = false;
    if (e instanceof ApiError && e.status >= 400 && e.status < 500)
      error.value = e.message;
    else {
      uncertain.value = p.task_id;
      error.value = "提交结果不确定，请先核对回执，勿重复操作。";
    }
  }
}
onBeforeUnmount(() => {
  disposed = true;
  clear();
  window.clearTimeout(timer);
});
</script>
<template>
  <section v-if="tab === 'overview' || tab === 'history'" aria-label="服务操作">
    <div v-if="tab === 'overview'">
      <div v-if="!pin && detail.actions.length" class="line">
        <button
          v-for="op in detail.actions"
          :key="op"
          :disabled="pending || !!uncertain"
          :class="['button', 'secondary', 'small', { stop: op === 'stop' }]"
          @click="prepare(op)"
        >
          {{ actionLabels[op] }}
        </button>
      </div>
      <form v-if="pin" class="confirm" @submit.prevent="confirm">
        <strong>{{ actionLabels[pin.operation] }} {{ pin.unit }}</strong>
        <div>
          {{ device.name }} ·
          {{ device.ip_addresses?.join(" / ") || device.id }}
        </div>
        <div>
          {{ pin.before.active }} / {{ pin.before.sub }} · PID
          {{ pin.before.pid ?? "—" }} ·
          {{
            pin.before.started_at
              ? elapsed(pin.before.started_at, detail.checked_at)
              : "—"
          }}
        </div>
        <div>
          关联检查 ·
          {{
            pin.stale
              ? "配置已变化，无法复检"
              : pin.checks
                  .map((c) => c.name + " (" + c.kind + ")")
                  .join("、") || "无"
          }}
        </div>
        <p class="notice warning">
          可能影响连接及依赖此服务的应用。{{
            pin.operation === "stop"
              ? "停止后不会自动恢复。"
              : pin.operation === "reload"
                ? "若重载失败，不会自动重启。"
                : "请确认当前允许变更。"
          }}
        </p>
        <label
          >操作原因<input
            v-model="reason"
            required
            maxlength="240"
            placeholder="请勿输入密码或令牌"
        /></label>
        <label v-if="pin.operation === 'stop'"
          >输入完整服务名确认停止<input
            v-model="entered"
            :placeholder="pin.unit"
            required
            autocomplete="off"
        /></label>
        <div class="line">
          <button
            class="button small"
            :disabled="
              pending ||
              !reason.trim() ||
              (pin.operation === 'stop' && entered !== pin.unit)
            "
          >
            确认{{ actionLabels[pin.operation] }} · {{ remaining }} 秒
          </button>
          <button type="button" class="text-button" @click="clear">取消</button>
        </div>
      </form>
      <p v-if="pending && !receipt" role="status">正在核验服务和操作回执…</p>
      <button
        v-if="uncertain"
        class="text-button"
        :disabled="pending"
        @click="read(uncertain)"
      >
        重新读取原操作回执
      </button>
    </div>
    <div class="line" v-if="tab === 'history'">
      最近 50 次可见操作<button class="text-button" @click="list">
        刷新记录
      </button>
    </div>
    <p v-if="tab === 'history' && !history.length" class="muted">
      暂无操作记录
    </p>
    <p v-if="error" role="alert" class="notice warning">{{ error }}</p>
    <article
      v-for="r in tab === 'history' ? history : receipt ? [receipt] : []"
      :key="r.task_id"
    >
      <strong>{{ actionLabels[r.operation] }} · {{ r.actor }}</strong>
      {{ formatTime(r.created_at) }}
      <p>{{ r.reason }}</p>
      <div>
        操作 ·
        {{
          r.result ? serviceResults[r.result.service_result] : "等待 Agent 回执"
        }}
        <span v-if="r.result?.started_at"
          >{{ r.result.finished_at - r.result.started_at }} ms</span
        >
      </div>
      <div>
        服务 · {{ r.before.active }} / {{ r.before.sub }} →
        {{ r.result?.active ?? "—" }} / {{ r.result?.sub ?? "—" }}
        {{ r.result?.verified === false ? "（未达预期）" : "" }}
      </div>
      <div v-if="r.verification.observed">
        复查 · {{ r.verification.observed.active }} /
        {{ r.verification.observed.sub }}
      </div>
      <div
        :class="{
          stop: ['service_failed', 'unhealthy'].includes(r.verification.status),
        }"
      >
        业务 · {{ labels[r.verification.status] }}
        {{ reasons[r.verification.reason ?? ""] }}
      </div>
      <div
        v-for="(attempt, i) in r.verification.attempts"
        :key="attempt.run_id"
      >
        <small>第 {{ i + 1 }} 次 · {{ formatTime(attempt.at) }}</small>
        <div v-for="result in attempt.results" :key="result.name">
          {{ result.name }} · {{ result.kind }} ·
          {{
            result.healthy === null ? "未知" : result.healthy ? "通过" : "异常"
          }}
          · {{ result.reason }} · {{ result.duration_ms }} ms
        </div>
      </div>
      <div class="line">
        <button
          v-if="hasPermission(user, 'tasks.read', device.id)"
          class="text-button"
          @click="emit('task', r.task_id)"
        >
          查看任务
        </button>
        <button
          v-if="hasPermission(user, 'audit.read', device.id)"
          class="text-button"
          @click="emit('audit', r.task_id)"
        >
          查看审计
        </button>
      </div>
    </article>
  </section>
</template>
<style scoped>
.line {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.stop {
  color: #b83932;
}
.confirm,
article {
  display: grid;
  gap: 8px;
  line-height: 1.45;
  background: #f6f9fb;
  border-radius: 8px;
  margin: 10px 0;
  padding: 12px;
  overflow-wrap: anywhere;
}
.confirm p,
article p {
  margin: 0;
}
input {
  display: block;
  width: 100%;
  margin-top: 5px;
}
</style>
