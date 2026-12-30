<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { api, ApiError } from "../api/client";
import { qrMatrix, qrSvgPath } from "../qrcode";
import AppIcon from "./ui/AppIcon.vue";
import AppOverlay from "./ui/AppOverlay.vue";

const props = defineProps<{ username: string; embedded?: boolean }>();
const emit = defineEmits<{
  close: [];
  changed: [enabled: boolean];
  password: [];
}>();
interface Status {
  enabled: boolean;
  enabled_at: number | null;
  recovery_remaining: number;
}
type Action = "setup" | "enable" | "disable" | "recovery-codes";
const labels: Record<Action, string> = {
  setup: "获取绑定密钥",
  enable: "确认开启",
  disable: "关闭两步验证",
  "recovery-codes": "重新生成恢复码",
};
const state = ref<Status>();
const action = ref<Action>();
const password = ref(""),
  code = ref("");
interface Setup {
  secret: string;
  otpauth_uri: string;
}
interface Recovery {
  enabled_at?: number;
  recovery_codes: string[];
}
const setup = ref<Setup>();
const codes = ref<string[]>([]);
const busy = ref(false),
  error = ref(""),
  notice = ref("");
const passwordInput = ref<HTMLInputElement>();
const codeInput = ref<HTMLInputElement>();
function focusInput() {
  (passwordInput.value ?? codeInput.value)?.focus();
}
const previous = props.embedded
  ? null
  : (document.activeElement as HTMLElement | null);
let disposed = false;
const qr = computed(() => {
  if (!setup.value) return;
  const uri = setup.value.otpauth_uri;
  const length = new TextEncoder().encode(uri).length;
  if (length > 271) return;
  const matrix = qrMatrix(uri, length <= 213 ? "M" : "L");
  return { size: matrix.length + 8, path: qrSvgPath(matrix) };
});
function select(next?: Action, focus = true) {
  action.value = next;
  password.value = code.value = notice.value = error.value = "";
  setup.value = undefined;
  if (focus) void nextTick(focusInput);
}
function acknowledgeCodes() {
  codes.value = [];
  notice.value = "";
  if (!props.embedded) emit("close");
}
async function load() {
  busy.value = true;
  error.value = "";
  try {
    const result = await api.request<Status>("/me/totp");
    if (disposed) return;
    state.value = result;
    emit("changed", result.enabled);
    select(result.enabled ? undefined : "setup", !props.embedded);
  } catch (e) {
    error.value = e instanceof Error ? e.message : "读取两步验证状态失败";
  } finally {
    busy.value = false;
  }
}
onMounted(load);
onBeforeUnmount(() => {
  disposed = true;
  select(undefined, false);
  codes.value = [];
  previous?.focus();
});
async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    notice.value = "已复制，请保存在安全的位置。";
  } catch {
    notice.value = "无法访问剪贴板，请手动复制。";
  }
}
async function save() {
  const op = action.value;
  if (!op || busy.value) return;
  busy.value = true;
  error.value = notice.value = "";
  const body = {
    v: 1,
    ...(op === "enable" ? {} : { current_password: password.value }),
    ...(op === "setup" ? {} : { code: code.value.trim() }),
  };
  password.value = code.value = "";
  try {
    const result = await api.request<Setup | Recovery | { enabled: false }>(
      "/me/totp/" + op,
      { method: "POST", body },
    );
    if (disposed) return;
    if ("secret" in result) {
      select("enable");
      setup.value = result;
    } else if (!("recovery_codes" in result)) {
      state.value = { enabled: false, enabled_at: null, recovery_remaining: 0 };
      select("setup");
      notice.value = "两步验证已关闭，原密钥和恢复码已失效。";
      emit("changed", false);
    } else {
      select();
      state.value = {
        enabled: true,
        enabled_at: result.enabled_at ?? state.value?.enabled_at ?? null,
        recovery_remaining: result.recovery_codes.length,
      };
      codes.value = result.recovery_codes;
      emit("changed", true);
    }
  } catch (e) {
    if (disposed) return;
    if (e instanceof ApiError && e.code === "TOTP_SETUP_EXPIRED")
      select("setup");
    error.value =
      e instanceof ApiError && e.status === 0
        ? "操作结果待确认，请重新打开两步验证设置核对状态。若未收到恢复码，请重新生成。"
        : e instanceof Error
          ? e.message
          : "操作失败，请重试。";
  } finally {
    busy.value = false;
    await nextTick();
    focusInput();
  }
}
</script>

<template>
  <component
    :is="embedded ? 'div' : AppOverlay"
    v-bind="
      embedded
        ? {}
        : {
            variant: 'modal',
            size: 'sm',
            label: '两步验证',
            dismissible: !busy && !codes.length,
            onClose: () => emit('close'),
          }
    "
  >
    <section class="panel totp-settings" :class="{ embedded }">
      <div class="panel-heading">
        <div>
          <h2>{{ embedded ? "账号安全与 2FA" : "两步验证" }}</h2>
          <p class="muted">{{ props.username }}</p>
        </div>
        <button
          v-if="embedded"
          class="button secondary small"
          aria-label="修改密码（当前账号）"
          :disabled="busy || !!codes.length"
          @click="emit('password')"
        >
          <AppIcon name="lock" :size="14" />修改密码
        </button>
        <button
          v-else-if="!codes.length"
          class="icon-button"
          :disabled="busy"
          aria-label="关闭设置"
          @click="emit('close')"
        >
          <AppIcon name="close" />
        </button>
      </div>
      <p v-if="state && !state.enabled" class="notice totp-suggestion">
        建议开启两步验证（2FA，非强制），为公网控制台账号增加动态口令保护。
      </p>
      <p v-if="error" class="notice danger" role="alert">{{ error }}</p>
      <p v-if="notice" class="notice" role="status">{{ notice }}</p>
      <template v-if="!state">
        <p v-if="busy" class="muted">正在读取验证状态…</p>
        <button v-else class="button secondary" @click="load">重新读取</button>
      </template>
      <template v-else-if="codes.length">
        <h3>保存一次性恢复码</h3>
        <p>
          恢复码仅展示一次，每个只能使用一次。请将它们保存在验证设备之外的安全位置。
        </p>
        <div class="recovery-list">
          <code v-for="value in codes" :key="value">{{ value }}</code>
        </div>
        <div class="totp-actions">
          <button class="button secondary" @click="copy(codes.join('\n'))">
            <AppIcon name="copy" :size="15" />复制全部恢复码
          </button>
          <button class="button primary" @click="acknowledgeCodes">
            我已保存
          </button>
        </div>
      </template>
      <template v-else-if="!action">
        <div class="totp-summary">
          <strong>已开启两步验证</strong>
          <p v-if="state.enabled_at">
            开启时间　{{ new Date(state.enabled_at).toLocaleString() }}
          </p>
          <p>剩余恢复码　{{ state.recovery_remaining }} 个</p>
        </div>
        <div class="totp-actions">
          <button class="button secondary" @click="select('recovery-codes')">
            重新生成恢复码
          </button>
          <button class="text-button danger-link" @click="select('disable')">
            关闭两步验证
          </button>
        </div>
      </template>
      <form
        v-else
        :class="{ 'setup-form': action === 'setup' }"
        @submit.prevent="save"
      >
        <template v-if="action === 'setup'">
          <p class="muted">
            开启后将无法仅凭密码登录平台 SSH 网关，仍可使用网页终端。
          </p>
        </template>
        <template v-else-if="action === 'enable' && setup">
          <p>
            使用验证器扫码或手动输入密钥，在 10
            分钟内完成绑定。请勿分享二维码或密钥。
          </p>
          <svg
            v-if="qr"
            class="totp-qr"
            role="img"
            aria-label="两步验证绑定二维码"
            :viewBox="`-4 -4 ${qr.size} ${qr.size}`"
            shape-rendering="crispEdges"
          >
            <rect
              x="-4"
              y="-4"
              :width="qr.size"
              :height="qr.size"
              fill="white"
            />
            <path :d="qr.path" fill="black" />
          </svg>
          <p v-else class="muted">账号过长，请使用下方密钥手动添加。</p>
          <div class="manual-key">
            <code>{{ setup.secret }}</code
            ><button
              class="text-button"
              type="button"
              @click="copy(setup.secret)"
            >
              <AppIcon name="copy" :size="14" />复制密钥
            </button>
          </div>
        </template>
        <p v-else-if="action === 'disable'">
          关闭后，登录将只需要密码，原密钥和所有恢复码立即失效。
        </p>
        <p v-else>
          生成新恢复码后，所有旧恢复码立即失效。请输入新的 6 位动态码。
        </p>
        <label v-if="action !== 'enable'"
          >当前密码<input
            ref="passwordInput"
            v-model="password"
            name="current_password"
            type="password"
            required
            maxlength="1024"
            autocomplete="current-password"
            :disabled="busy"
        /></label>
        <label v-if="action !== 'setup'"
          >{{ action === "disable" ? "动态码或恢复码" : "6 位动态码" }}
          <input
            ref="codeInput"
            v-model="code"
            name="code"
            required
            autocomplete="one-time-code"
            :inputmode="action === 'disable' ? 'text' : 'numeric'"
            :maxlength="action === 'disable' ? 9 : 6"
            :pattern="action === 'disable' ? undefined : '[0-9]{6}'"
            :disabled="busy"
          />
        </label>
        <div class="totp-actions">
          <button
            v-if="action !== 'setup'"
            type="button"
            class="button secondary"
            :disabled="busy"
            @click="select(state.enabled ? undefined : 'setup')"
          >
            返回
          </button>
          <button
            type="submit"
            class="button"
            :class="action === 'disable' ? 'danger-outline' : 'primary'"
            :disabled="busy"
          >
            {{ busy ? "正在验证…" : labels[action] }}
          </button>
        </div>
      </form>
    </section>
  </component>
</template>

<style scoped>
.totp-settings,
.totp-settings form,
.totp-summary {
  display: grid;
  gap: 16px;
  font-size: var(--text-base);
  line-height: 1.6;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
}
.totp-settings {
  padding: 22px;
}
.totp-settings .panel-heading > div {
  min-width: 0;
}
.totp-settings .panel-heading button {
  flex: none;
}
.totp-suggestion {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-active);
  font-size: var(--text-sm);
}
.embedded form,
.embedded .totp-actions,
.embedded .recovery-list {
  width: min(100%, 560px);
}
@media (min-width: 640px) {
  .embedded .setup-form {
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: end;
  }
  .embedded .setup-form p {
    grid-column: 1 / -1;
  }
}
.totp-settings p,
.totp-settings label,
.totp-settings .panel-heading {
  margin: 0;
  overflow-wrap: anywhere;
}
.totp-summary,
.recovery-list,
.manual-key {
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 14px;
  gap: 8px;
}
.totp-summary strong {
  color: var(--ok-fg);
}
.totp-actions,
.manual-key {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 10px;
}
.manual-key code {
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
  user-select: all;
}
.recovery-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  text-align: center;
}
.recovery-list code,
.manual-key code {
  font-family: var(--font-mono);
  color: var(--text-primary);
}
.totp-qr {
  width: min(100%, 244px);
  height: auto;
  justify-self: center;
}
.danger-link {
  color: var(--danger-fg);
}
</style>
