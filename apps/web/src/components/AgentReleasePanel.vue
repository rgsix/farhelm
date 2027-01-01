<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount } from "vue";
import { api, ApiError } from "../api/client";
import {
  type AgentRelease,
  type AgentReleases,
  syncErrorText,
  syncPollInterval,
} from "../agent-releases";
import { formatTime } from "../model";
type Manifest = Pick<AgentRelease, "version" | "arch" | "sha256" | "size"> & {
  upgrade_protocol: 1;
};
const sources: Record<AgentRelease["source"], string> = {
  upload: "手动上传",
  directory: "本地目录",
  sync: "官方同步",
};
const emit = defineEmits<{ changed: [] }>();
const catalog = ref<AgentReleases>(),
  manifest = ref<Manifest>(),
  binary = ref<File>(),
  busy = ref(false),
  loading = ref(false),
  changing = ref(""),
  loadError = ref(""),
  error = ref(""),
  message = ref("");
const releases = computed(() => catalog.value?.releases ?? []);
const sync = computed(() => catalog.value?.sync);
const syncing = computed(
  () => sync.value?.enabled && sync.value.state === "syncing",
);
let disposed = false,
  pollTimer: ReturnType<typeof setTimeout> | undefined,
  loadGeneration = 0,
  readGeneration = 0;

function checkError(e: unknown) {
  const code =
    e instanceof ApiError
      ? (e.code ?? e.message)
      : e instanceof Error
        ? e.message
        : "";
  if (code === "INTERACTIVE_LOGIN_REQUIRED")
    return "请使用管理员账号登录网页后再检查同步。";
  if (code === "RATE_LIMIT" || (e instanceof ApiError && e.status === 429))
    return "检查同步过于频繁，请稍后重试。";
  return syncErrorText(code);
}

async function load(action: "read" | "check" | "changed" = "read") {
  if (disposed || (loading.value && action !== "changed")) return;
  // A completed local change supersedes an earlier poll still in flight.
  const generation = ++loadGeneration;
  clearTimeout(pollTimer);
  loading.value = true;
  let changed = action === "changed";
  try {
    const next =
      action === "check"
        ? await api.request<AgentReleases>("/agent-releases/sync", {
            method: "POST",
            body: { v: 1 },
          })
        : await api.request<AgentReleases>("/agent-releases");
    if (disposed || generation !== loadGeneration) return;
    if (catalog.value && !changed) {
      const known = new Set(releases.value.map((r) => r.sha256));
      changed = next.releases.some((r) => !known.has(r.sha256));
    }
    catalog.value = next;
    loadError.value = "";
  } catch (e) {
    if (!disposed && generation === loadGeneration)
      loadError.value =
        action === "check"
          ? checkError(e)
          : syncing.value
            ? "暂时无法读取同步进度，正在重试。"
            : e instanceof Error
              ? e.message
              : "读取安装包失败";
  } finally {
    if (!disposed && generation === loadGeneration) {
      loading.value = false;
      if (syncing.value)
        pollTimer = setTimeout(() => void load(), syncPollInterval);
      if (changed) emit("changed");
    }
  }
}
async function selectManifest(event: Event) {
  const generation = ++readGeneration;
  manifest.value = undefined;
  error.value = "";
  message.value = "";
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    if (file.size > 4096)
      throw Error("请选择构建生成的 JSON 版本清单（最大 4 KB）");
    const m = JSON.parse(await file.text());
    if (disposed || generation !== readGeneration) return;
    if (
      !m ||
      Object.keys(m).sort().join(",") !==
        "arch,sha256,size,upgrade_protocol,version" ||
      typeof m.version !== "string" ||
      !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(m.version) ||
      !["aarch64", "x86_64"].includes(m.arch) ||
      typeof m.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(m.sha256) ||
      !Number.isInteger(m.size) ||
      m.size < 64 ||
      m.size > 64 * 1024 * 1024 ||
      m.upgrade_protocol !== 1
    )
      throw Error("版本清单无效，请选择构建生成的 .json 文件");
    manifest.value = m;
  } catch (e) {
    if (!disposed && generation === readGeneration)
      error.value =
        e instanceof SyntaxError
          ? "版本清单不是有效的 JSON 文件"
          : e instanceof Error
            ? e.message
            : "读取版本清单失败";
  }
}
function selectBinary(event: Event) {
  binary.value = (event.target as HTMLInputElement).files?.[0];
  error.value = "";
  message.value = "";
}
async function upload() {
  if (busy.value || !manifest.value || !binary.value) return;
  const m = { ...manifest.value },
    file = binary.value;
  if (file.size !== m.size) {
    error.value = "安装包大小与版本清单不一致";
    return;
  }
  busy.value = true;
  error.value = "";
  message.value = "";
  try {
    const result = await api.upload<{ release: AgentRelease }>(
      `/agent-releases/${m.sha256}`,
      file,
      m,
    );
    if (disposed) return;
    message.value = `${m.version} · ${m.arch} 已保存${result.release.enabled ? "，可以选择此版本升级" : "，该包目前已停用"}。`;
    await load("changed");
  } catch (e) {
    if (!disposed)
      error.value =
        e instanceof ApiError && (e.status === 0 || e.status >= 500)
          ? "上传结果未确认，可点击上传重试；同一安装包不会重复创建。"
          : e instanceof Error
            ? e.message
            : "上传失败";
  } finally {
    if (!disposed) busy.value = false;
  }
}
async function setEnabled(release: AgentRelease) {
  if (changing.value || busy.value) return;
  changing.value = release.sha256;
  error.value = "";
  message.value = "";
  try {
    await api.request(`/agent-releases/${release.sha256}`, {
      method: "POST",
      body: { v: 1, enabled: !release.enabled },
    });
    if (disposed) return;
    message.value = `${release.version} · ${release.arch} 已${release.enabled ? "停用" : "启用"}。`;
    await load("changed");
  } catch (e) {
    if (!disposed) {
      error.value = e instanceof Error ? e.message : "更新失败";
      await load("changed");
    }
  } finally {
    if (!disposed) changing.value = "";
  }
}
onMounted(load);
onBeforeUnmount(() => {
  disposed = true;
  clearTimeout(pollTimer);
  readGeneration++;
});
</script>
<template>
  <section class="release-panel" aria-labelledby="release-title">
    <div class="release-heading">
      <div>
        <h3 id="release-title">升级包管理</h3>
        <p class="muted">保留多个安装包版本，升级时选择目标版本</p>
      </div>
      <button
        type="button"
        class="button secondary small"
        :disabled="loading"
        @click="load()"
      >
        刷新安装包
      </button>
    </div>
    <div
      v-if="sync"
      class="notice release-sync"
      :class="{ warning: sync.enabled && sync.state === 'error' }"
    >
      <div role="status">
        <strong>官方自动同步</strong>
        <span v-if="!sync.enabled"
          >已关闭自动联网同步（<code>FLEET_AGENT_AUTO_SYNC=0</code>），可通过下方手动上传安装包</span
        >
        <span v-else-if="syncing">正在后台自动同步官方最新 Agent 安装包…</span>
        <template v-else-if="sync.state === 'up_to_date'">
          <span>{{
            sync.latest_remote_version
              ? `已自动同步官方正式版 v${sync.latest_remote_version}`
              : "已完成官方正式版检查"
          }}</span>
          <span class="muted"
            >上次检查 {{ formatTime(sync.last_checked_at) }}</span
          >
        </template>
        <template v-else-if="sync.state === 'error'">
          <span>{{ syncErrorText(sync.last_error) }}</span>
          <span v-if="sync.retry_after != null"
            >下次重试 {{ formatTime(sync.retry_after) }}</span
          >
          <span>已就绪的安装包与手动上传不受影响。</span>
        </template>
        <span v-else>等待首次自动检查</span>
      </div>
      <button
        v-if="sync.enabled && !syncing"
        type="button"
        class="text-button"
        :disabled="loading || busy || !!changing"
        @click="load('check')"
      >
        立即检查同步
      </button>
    </div>
    <p v-if="loadError" role="alert" class="notice warning">{{ loadError }}</p>
    <p v-if="error" role="alert" class="notice danger">{{ error }}</p>
    <p v-if="message" role="status" class="release-success">{{ message }}</p>
    <form class="release-upload" @submit.prevent="upload">
      <fieldset :disabled="busy || !!changing">
        <label
          >版本清单（JSON）<input
            type="file"
            accept=".json,application/json"
            @change="selectManifest"
        /></label>
        <label>Agent 安装包<input type="file" @change="selectBinary" /></label>
        <p class="field-hint">
          选择同一次构建的 Linux 二进制文件和同名 .json 清单；单包最大 64
          MB。版本和架构相同的安装包不能覆盖。
        </p>
        <div v-if="manifest" class="release-preview">
          <strong>v{{ manifest.version }} · {{ manifest.arch }}</strong
          ><span>{{ (manifest.size / 1048576).toFixed(1) }} MB</span
          ><code>SHA-256 {{ manifest.sha256 }}</code>
        </div>
        <button
          type="submit"
          class="button secondary"
          :disabled="!manifest || !binary"
        >
          {{ busy ? "正在上传并校验…" : "上传安装包" }}
        </button>
      </fieldset>
    </form>
    <p
      v-if="!releases.length && !loading && !syncing && !loadError"
      class="muted"
    >
      暂无安装包。
    </p>
    <div class="release-table agent-table">
      <table v-if="releases.length">
        <thead>
          <tr>
            <th>版本 / 架构</th>
            <th>大小 / 校验值</th>
            <th>入库时间 / 来源</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="release in releases" :key="release.sha256">
            <td data-label="版本 / 架构">
              <strong>{{ release.version }}</strong
              ><small>{{ release.arch }}</small>
            </td>
            <td data-label="大小 / 校验值">
              {{ (release.size / 1048576).toFixed(1) }} MB<small
                :title="release.sha256"
                >{{ release.sha256.slice(0, 12) }}</small
              >
            </td>
            <td data-label="入库时间 / 来源">
              {{ formatTime(release.created_at) }}
              <small>{{ sources[release.source] }}</small>
            </td>
            <td data-label="状态">{{ release.enabled ? "可用" : "已停用" }}</td>
            <td data-label="操作">
              <button
                type="button"
                class="button secondary small"
                :disabled="busy || !!changing"
                :aria-label="`${release.enabled ? '停用' : '启用'} ${release.version} ${release.arch}`"
                @click="setEnabled(release)"
              >
                {{
                  changing === release.sha256
                    ? "保存中…"
                    : release.enabled
                      ? "停用"
                      : "启用"
                }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="releases.length" class="field-hint">
      停用后不再用于新的升级或安装，已经下发的任务和安装命令仍使用原包。
    </p>
  </section>
</template>
<style scoped>
.release-panel {
  margin: 24px 0;
  border-block: 1px solid var(--border);
  padding: 24px 0;
  font-variant-numeric: tabular-nums;
}
.release-heading,
.release-sync,
.release-sync [role="status"] {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.release-sync [role="status"] {
  flex: 1 1 360px;
  justify-content: flex-start;
  gap: 4px 12px;
}
.release-sync strong {
  color: var(--text-primary);
}
.release-sync code,
.release-preview code {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.release-heading h3 {
  margin: 0;
}
.release-heading p {
  margin: 8px 0 0;
}
.release-upload {
  margin: 20px 0;
}
fieldset {
  border: 0;
  margin: 0;
  padding: 0;
  min-width: 0;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}
label {
  min-width: 0;
}
input[type="file"] {
  max-width: 100%;
  width: 100%;
  box-sizing: border-box;
  padding: 10px;
  font-size: var(--text-sm);
}
.field-hint,
.release-preview {
  grid-column: 1/-1;
}
.field-hint {
  margin: 0;
}
.release-preview {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  background: var(--surface-subtle);
  border-radius: var(--radius-sm);
  padding: 14px;
  font-size: var(--text-sm);
}
.release-preview code {
  display: block;
  width: 100%;
  overflow-wrap: anywhere;
}
.release-upload button {
  justify-self: start;
}
.release-table {
  max-height: 360px;
  overflow: auto;
  margin-bottom: 12px;
}
small {
  display: block;
  color: var(--text-muted);
  margin-top: 6px;
}
.release-success {
  color: var(--ok-fg);
}
@media (max-width: 600px) {
  fieldset {
    grid-template-columns: 1fr;
  }
  .release-panel {
    padding: 16px 0;
  }
}
</style>
