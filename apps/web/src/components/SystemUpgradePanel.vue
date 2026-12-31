<script setup lang="ts">
import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from "vue";
import { api, ApiError } from "../api/client";
import { copyText } from "../clipboard";
import { formatTime } from "../model";
import {
  isUpgradeDisconnect,
  upgradeErrors,
  upgradeMismatch,
  upgradeSteps,
  type UpgradeCheck,
  type UpgradeJob,
  type UpgradeStatus,
} from "../system-upgrade";
import AppIcon from "./ui/AppIcon.vue";

const props = defineProps<{ totpEnabled: boolean }>();
const emit = defineEmits<{ reconnecting: [waiting: boolean] }>();
const path = "/system/upgrade";
const fiveMinutes = 300_000;
const status = shallowRef<UpgradeStatus>();
const job = computed(() => status.value?.job);
// An intervening CLI upgrade can leave a historical job for another version.
const outdatedRecord = computed(
  () => status.value && upgradeMismatch(status.value),
);
const release = computed(() => status.value?.latest_release);
const updateAvailable = computed(
  () =>
    release.value?.update_available &&
    release.value.version !== status.value?.current_version,
);
const noRelease = ref(false);
const statusError = ref("");
const error = ref("");
const checking = ref(false);
const submitting = ref(false);
const confirming = ref(false);
const password = ref("");
const code = ref("");
const copyMessage = ref("");
const disconnectedAt = ref<number>();
const receivedAt = ref(0);
watch(disconnectedAt, (since) => emit("reconnecting", since !== undefined));

const steps = Object.entries(upgradeSteps);
const step = computed(
  () => steps.findIndex(([state]) => state === job.value?.state) + 1,
);
const ready = computed(
  () =>
    !statusError.value &&
    disconnectedAt.value === undefined &&
    (!step.value ||
      (job.value?.state === "queued" &&
        receivedAt.value - job.value.requested_at > fiveMinutes)),
);
const canUpgrade = computed(
  () =>
    ready.value && status.value?.web_upgrade_enabled && updateAvailable.value,
);
const valid = computed(
  () =>
    !!password.value && (!props.totpEnabled || /^[0-9]{6}$/.test(code.value)),
);
const command = computed(
  () => "sudo farhelm-upgrade --ref " + release.value?.tag,
);

function closeForm() {
  confirming.value = false;
  password.value = code.value = "";
}
// A queued request may be picked up, or the cached release may change, during confirmation.
watch(
  [canUpgrade, () => release.value?.tag, () => props.totpEnabled],
  closeForm,
);

function errorCode(e: unknown) {
  const key = e instanceof ApiError ? (e.code ?? e.message) : "";
  return Object.hasOwn(upgradeErrors, key) ? key : "";
}
function reload() {
  window.location.reload();
}

let disposed = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let reading: AbortController | undefined;

function pausePolling() {
  clearTimeout(timer);
  reading?.abort();
  reading = undefined;
}
function schedulePoll() {
  if (!disposed && !submitting.value && step.value && !statusError.value)
    timer = setTimeout(load, 2000);
}
async function load() {
  const controller = new AbortController();
  reading = controller;
  const expected = step.value ? job.value : null;
  statusError.value = "";
  try {
    const result = await api.request<UpgradeStatus>(path, {
      signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    disconnectedAt.value = undefined;
    receivedAt.value = Date.now();
    if (expected) {
      statusError.value = upgradeMismatch(result, expected);
      if (result.job?.state !== expected.state) error.value = "";
    }
    status.value = result;
    if (result.latest_release) noRelease.value = false;
  } catch (e) {
    if (controller.signal.aborted) return;
    if (expected && isUpgradeDisconnect(e)) {
      disconnectedAt.value ??= Date.now();
      if (Date.now() - disconnectedAt.value < fiveMinutes) return;
      statusError.value =
        "等待恢复连接已超过 5 分钟，请手动刷新页面核对升级状态。";
    } else {
      statusError.value =
        upgradeErrors[errorCode(e)] ??
        "读取版本与更新状态失败，请检查连接后重试。";
    }
    disconnectedAt.value = undefined;
  } finally {
    if (!controller.signal.aborted) {
      reading = undefined;
      schedulePoll();
    }
  }
}
onMounted(load);
onBeforeUnmount(() => {
  disposed = true;
  pausePolling();
  closeForm();
  if (disconnectedAt.value !== undefined) emit("reconnecting", false);
});

async function check() {
  if (!status.value || !ready.value || confirming.value || checking.value)
    return;
  pausePolling();
  checking.value = true;
  error.value = copyMessage.value = "";
  try {
    const result = await api.request<UpgradeCheck>(path + "/check", {
      method: "POST",
      body: { v: 1 },
    });
    if (disposed) return;
    const { current_version, latest_release, no_release } = result;
    status.value = { ...status.value, current_version, latest_release };
    noRelease.value = no_release;
  } catch (e) {
    error.value =
      upgradeErrors[errorCode(e)] ?? "检查更新失败，请检查网络连接后重试。";
  } finally {
    checking.value = false;
    schedulePoll();
  }
}

async function submit() {
  if (
    !confirming.value ||
    !valid.value ||
    !canUpgrade.value ||
    !status.value ||
    !release.value ||
    submitting.value
  )
    return;
  // Do not let a delayed poll of an expired queue replace the new request.
  pausePolling();
  submitting.value = true;
  error.value = "";
  const body = {
    v: 1,
    target_tag: release.value.tag,
    password: password.value,
    ...(props.totpEnabled ? { totp_code: code.value } : {}),
  };
  password.value = code.value = "";
  try {
    const result = await api.request<{ v: 1; job: UpgradeJob }>(path, {
      method: "POST",
      body,
    });
    if (disposed) return;
    closeForm();
    status.value = { ...status.value, job: result.job, watcher_stale: false };
    receivedAt.value = Date.now();
  } catch (e) {
    if (disposed) return;
    const reason = errorCode(e);
    if (!reason) {
      closeForm();
      statusError.value =
        "无法确认升级请求是否已提交，请刷新页面核对任务状态。";
      return;
    }
    error.value = upgradeErrors[reason];
    if (
      reason === "UPGRADE_ALREADY_IN_PROGRESS" ||
      reason === "WEB_UPGRADE_DISABLED"
    ) {
      closeForm();
      await load();
    } else if (
      [
        "UPGRADE_TARGET_MISMATCH",
        "INVALID_UPGRADE_TARGET",
        "UPGRADE_NOT_NEWER",
      ].includes(reason)
    ) {
      status.value = { ...status.value, latest_release: null };
    }
  } finally {
    submitting.value = false;
    schedulePoll();
  }
}
async function copyCommand() {
  try {
    await copyText(command.value);
    copyMessage.value = "更新命令已复制。";
  } catch {
    copyMessage.value = "复制失败，请手动复制更新命令。";
  }
}
</script>

<template>
  <section class="panel system-upgrade" aria-label="版本与更新">
    <div class="panel-heading">
      <h2>版本与更新</h2>
      <button
        v-if="status && !statusError"
        type="button"
        class="button secondary small"
        :disabled="!ready || checking || confirming || submitting"
        @click="check"
      >
        <AppIcon name="refresh" :size="14" />
        {{ checking ? "正在检查…" : "检查更新" }}
      </button>
    </div>
    <div v-if="status" class="row">
      <span
        >当前版本
        <strong class="mono">v{{ status.current_version }}</strong></span
      >
      <template v-if="status.web_upgrade_enabled">
        <span class="status succeeded">网页一键更新已启用</span>
        <span class="muted">仅支持官方最新正式版</span>
      </template>
      <template v-else-if="status.deployment_mode === 'native-systemd'">
        <span class="status">网页一键更新已禁用</span>
        <span class="muted">可检查新版本，通过命令行更新。</span>
      </template>
      <template v-else>
        <span class="status">非原生 systemd 部署</span>
        <span class="muted">支持检查新版本</span>
      </template>
    </div>
    <div v-if="statusError" class="notice warning row" role="alert">
      {{ statusError }}
      <button v-if="status" type="button" class="text-button" @click="reload">
        刷新页面
      </button>
      <button v-else type="button" class="text-button" @click="load">
        重新读取
      </button>
    </div>
    <p v-else-if="!status" class="muted" role="status">正在读取版本信息…</p>
    <template v-else>
      <p v-if="outdatedRecord" class="notice warning" role="status">
        上次升级记录与当前运行版本不一致，请以当前版本为准。
      </p>
      <div v-else-if="job" class="job" role="status">
        <template v-if="step">
          <div class="row">
            <strong>{{ steps[step - 1][1] }}</strong>
            <span class="muted">第 {{ step }} / {{ steps.length }} 步</span>
            <span class="mono">{{ job.target_tag }}</span>
          </div>
          <progress aria-label="升级进度" :value="step" :max="steps.length" />
          <p v-if="status.watcher_stale" class="notice warning">
            请求排队超时，请在宿主机检查
            <code>systemctl status farhelm-upgrade.path</code>。
          </p>
          <p v-if="disconnectedAt !== undefined" class="reconnecting">
            控制台正在备份并重启切换到新版本，正在等待恢复连接…
          </p>
        </template>
        <div v-else-if="job.state === 'succeeded'" class="notice success row">
          <strong
            >升级完成，已升级到
            <span class="mono">v{{ job.to_version }}</span></strong
          >
          <button type="button" class="button secondary small" @click="reload">
            刷新页面加载新版界面
          </button>
        </div>
        <div v-else-if="job.state === 'rolled_back'" class="notice warning">
          <strong>新版启动或健康检查失败，已自动回滚到原版本与数据。</strong>
          <p>{{ job.error }}</p>
        </div>
        <div v-else class="notice danger">
          <strong>升级失败，升级已中止，原服务保持运行。</strong>
          <p>{{ job.error }}</p>
        </div>
        <div class="row muted small">
          <span>状态更新于 {{ formatTime(job.updated_at) }}</span>
          <span v-if="job.backup_dir"
            >备份目录 <code>{{ job.backup_dir }}</code></span
          >
        </div>
      </div>

      <p v-if="noRelease" role="status">官方仓库暂未发布正式版 Release。</p>
      <template v-else-if="release">
        <p v-if="!updateAvailable" class="row" role="status">
          当前已是最新正式版
          <span class="muted">检查于 {{ formatTime(release.checked_at) }}</span>
        </p>
        <div v-else class="release">
          <div class="row" role="status">
            <span class="status running">发现新正式版</span>
            <strong class="mono">{{ release.tag }}</strong>
            <h3 v-if="release.name && release.name !== release.tag">
              {{ release.name }}
            </h3>
          </div>
          <div class="row muted small">
            <span>发布于 {{ formatTime(release.published_at) }}</span>
            <span>检查于 {{ formatTime(release.checked_at) }}</span>
            <a
              v-if="
                release.html_url ===
                'https://github.com/chenrgSix/farhelm/releases/tag/' +
                  release.tag
              "
              :href="release.html_url"
              target="_blank"
              rel="noopener noreferrer"
              >GitHub Release ↗</a
            >
          </div>
          <div
            v-if="release.notes"
            class="notes"
            tabindex="0"
            aria-label="更新说明"
          >
            {{ release.notes }}
          </div>
          <template v-if="!status.web_upgrade_enabled">
            <p v-if="status.deployment_mode === 'other'">
              容器部署请拉取新镜像并重建容器。原生安装可在宿主机执行以下命令。
            </p>
            <div class="row command">
              <code>{{ command }}</code>
              <button
                type="button"
                class="button secondary small"
                @click="copyCommand"
              >
                <AppIcon name="copy" :size="14" />复制命令
              </button>
              <span v-if="copyMessage" role="status">{{ copyMessage }}</span>
            </div>
          </template>
          <button
            v-else-if="canUpgrade && !confirming"
            type="button"
            class="button primary"
            :disabled="checking || submitting"
            @click="
              confirming = true;
              error = '';
            "
          >
            <AppIcon name="upgrades" :size="16" />更新到 {{ release.tag }}
          </button>
          <form v-else-if="canUpgrade && confirming" @submit.prevent="submit">
            <h3>
              确认更新到 <span class="mono">{{ release.tag }}</span>
            </h3>
            <ol>
              <li>后台使用非 root 账号构建新版控制台。</li>
              <li>短暂停服约 5–15 秒，离线备份 SQLite 数据库并切换版本。</li>
              <li>若新版启动或健康检查失败，将自动回滚到原版本与数据。</li>
            </ol>
            <div class="row credentials">
              <label
                >当前管理员密码
                <input
                  v-model="password"
                  type="password"
                  name="password"
                  required
                  maxlength="1024"
                  autocomplete="current-password"
                  :disabled="submitting"
                />
              </label>
              <label v-if="totpEnabled"
                >两步验证码
                <input
                  v-model="code"
                  name="totp_code"
                  required
                  inputmode="numeric"
                  maxlength="6"
                  pattern="[0-9]{6}"
                  autocomplete="one-time-code"
                  :disabled="submitting"
                  aria-describedby="upgrade-totp-hint"
                />
              </label>
            </div>
            <p v-if="totpEnabled" id="upgrade-totp-hint" class="muted">
              请输入身份验证器的 6 位动态码，不支持恢复码。
            </p>
            <div class="row">
              <button
                type="submit"
                class="button primary"
                :disabled="!valid || submitting"
              >
                {{ submitting ? "正在验证…" : "确认更新" }}
              </button>
              <button
                type="button"
                class="button secondary"
                :disabled="submitting"
                @click="
                  closeForm();
                  error = '';
                "
              >
                取消
              </button>
            </div>
          </form>
        </div>
      </template>
      <p v-if="error" class="notice danger" role="alert">{{ error }}</p>
    </template>
  </section>
</template>

<style scoped>
.system-upgrade,
.release,
.job,
form {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
}
.system-upgrade {
  padding: 22px;
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.panel-heading,
.notice,
label,
ol {
  margin: 0;
}
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}
code {
  font-family: var(--font-mono);
  user-select: all;
}
.job,
.release {
  padding-top: 14px;
  border-top: 1px solid var(--border);
}
.job {
  gap: 8px;
}
progress {
  width: 100%;
  height: 8px;
  accent-color: var(--accent);
}
.reconnecting,
a {
  color: var(--accent);
}
.notes,
.command,
form {
  padding: 14px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.notes {
  white-space: pre-wrap;
  max-height: 220px;
  overflow-y: auto;
  line-height: 1.7;
}
.release > button {
  justify-self: start;
  white-space: normal;
  max-width: 100%;
}
ol {
  padding-left: 20px;
  line-height: 1.8;
}
.credentials label {
  width: min(100%, 280px);
}
@media (max-width: 600px) {
  .system-upgrade {
    padding: 16px;
  }
}
</style>
