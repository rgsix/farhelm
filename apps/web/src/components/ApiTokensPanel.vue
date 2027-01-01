<script setup lang="ts">
import { vDialogFocus } from "../dialog-focus";
import PermissionGroups from "./PermissionGroups.vue";
import DevicePicker from "./DevicePicker.vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { api, ApiError } from "../api/client";
import type { Device, Permission, User } from "../api/types";
import type { ApiToken, ApiTokenList } from "../api/tokens";
import { copyText } from "../clipboard";
import { formatTime } from "../model";

const windowOrigin = window.location.origin;
const props = defineProps<{
  currentUserId: string;
  deviceScope: User["device_scope"];
  devices: Device[];
}>();
const maxDevices = 1000;
const data = ref<ApiTokenList>();
const grantablePermissions = computed(() => data.value?.permissions ?? []);
const loading = ref(false),
  busy = ref(false),
  downloading = ref(false);
const error = ref(""),
  formError = ref(""),
  notice = ref(""),
  uncertain = ref(false);
const search = ref(""),
  open = ref(false),
  editing = ref<ApiToken>();
const grantsAdjusted = ref(false);
const revoked = ref<ApiToken>();
const secret = ref(""),
  createdName = ref("");
const initial = () => ({
  name: "",
  permissions: [] as Permission[],
  all: false,
  device_ids: [] as string[],
  days: "30",
  expires: "",
});
const draft = ref(initial());
const now = ref(Date.now());
let disposed = false,
  timer: ReturnType<typeof setInterval> | undefined;
const downloads = new Set<string>();
const tokens = computed(
  () =>
    data.value?.tokens.filter((t) =>
      `${t.name} ${t.owner_username ?? ""} ${t.prefix}`
        .toLowerCase()
        .includes(search.value.toLowerCase()),
    ) ?? [],
);
const status = (t: ApiToken) =>
  t.revoked_at !== null
    ? "revoked"
    : t.expires_at <= now.value
      ? "expired"
      : t.status;
const statusLabels = {
  active: "有效",
  revoked: "已撤销",
  expired: "已到期",
  owner_disabled: "账号不可用",
};
const permissionLabel = (p: Permission) =>
  data.value?.permissions.find((v) => v.id === p)?.label ?? p;
// Mirrors the direct dependencies in apps/server/src/api-tokens.ts.
const requires: Partial<Record<Permission, Permission>> = {
  "files.read": "devices.read",
  "services.read": "devices.read",
  "processes.read": "devices.read",
  "metrics.read": "devices.read",
  "alerts.read": "devices.read",
  "network.inspect": "devices.read",
  "docker.read": "devices.read",
  "files.preview": "files.read",
  "files.download": "files.read",
  "files.upload": "files.read",
  "files.write": "files.read",
  "files.delete": "files.read",
  "files.permissions": "files.read",
  "files.backup": "files.read",
  "files.restore": "files.read",
  "files.purge": "files.read",
  "services.restart": "services.read",
  "services.manage": "services.read",
  "logs.read": "services.read",
  "processes.terminate": "processes.read",
  "processes.force_terminate": "processes.terminate",
  "alerts.handle": "alerts.read",
  "alerts.manage": "alerts.read",
  "network.peers": "network.inspect",
  "network.diagnose": "network.inspect",
  "docker.manage": "docker.read",
  "tasks.read_all": "tasks.read",
  "recordings.read_all": "recordings.read",
  "audit.read_all": "audit.read",
};
const highRisk = new Set<Permission>([
  "docker.manage",
  "tasks.execute",
  "terminal.sudo",
  "files.upload",
  "files.write",
  "files.delete",
  "files.permissions",
  "files.restore",
  "files.purge",
  "services.restart",
  "services.manage",
  "processes.terminate",
  "processes.force_terminate",
  "alerts.manage",
  "health.manage",
  "network.manage",
]);
const showRisk = computed(() =>
  draft.value.permissions.some((id) => highRisk.has(id)),
);
const scopeLabel = (t: ApiToken) =>
  t.device_scope === "*"
    ? "全部设备（含新增）"
    : t.device_scope.length
      ? `${t.device_scope.length} 台指定设备`
      : "无设备权限";
const localDate = (timestamp: number) => {
  const d = new Date(timestamp);
  return new Date(timestamp - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
};
async function load() {
  if (loading.value) return;
  loading.value = true;
  error.value = "";
  try {
    const result = await api.request<ApiTokenList>("/api-tokens");
    if (!disposed) {
      data.value = result;
      now.value = Date.now();
    }
  } catch (e) {
    if (!disposed)
      error.value = e instanceof Error ? e.message : "读取令牌失败";
  } finally {
    if (!disposed) loading.value = false;
  }
}
function show(item?: ApiToken) {
  if (busy.value || !grantablePermissions.value.length) return;
  editing.value = item;
  draft.value = initial();
  formError.value = "";
  uncertain.value = false;
  notice.value = "";
  grantsAdjusted.value = false;
  const permissions: Permission[] = item?.permissions ?? ["devices.read"];
  draft.value.permissions = permissions.filter((id) =>
    grantablePermissions.value.some((p) => p.id === id),
  );
  if (item) {
    const ownerScope = props.deviceScope;
    const storedScope = item.device_scope;
    const scope =
      storedScope === "*"
        ? ownerScope
        : storedScope.filter(
            (id) => ownerScope === "*" || ownerScope.includes(id),
          );
    const all = scope === "*";
    const device_ids =
      scope !== "*" && scope.length <= maxDevices ? [...scope] : [];
    grantsAdjusted.value =
      draft.value.permissions.length !== permissions.length ||
      (storedScope === "*" ? !all : device_ids.length !== storedScope.length);
    Object.assign(draft.value, {
      name: item.name,
      all,
      device_ids,
      days: "custom",
      expires: localDate(item.expires_at),
    });
  }
  open.value = true;
}
async function save() {
  if (busy.value || uncertain.value) return;
  formError.value = "";
  const expires_at =
    draft.value.days === "custom"
      ? new Date(draft.value.expires).getTime()
      : Date.now() + Number(draft.value.days) * 86400000;
  if (
    !Number.isFinite(expires_at) ||
    expires_at <= Date.now() + 1000 ||
    expires_at > Date.now() + 366 * 86400000
  ) {
    formError.value = "请选择未来一年内的到期时间";
    return;
  }
  if (!draft.value.permissions.length) {
    formError.value = "至少选择一项权限";
    return;
  }
  for (const permission of draft.value.permissions) {
    const parent = requires[permission];
    if (parent && !draft.value.permissions.includes(parent)) {
      formError.value = `「${permissionLabel(permission)}」需同时勾选「${permissionLabel(parent)}」`;
      return;
    }
  }
  busy.value = true;
  try {
    const result = await api.request<{
      v: 1;
      token: ApiToken;
      secret?: string;
    }>(
      editing.value
        ? `/api-tokens/${encodeURIComponent(editing.value.id)}`
        : "/api-tokens",
      {
        method: editing.value ? "PUT" : "POST",
        body: {
          v: 1,
          name: draft.value.name.trim(),
          permissions: draft.value.permissions,
          device_scope: draft.value.all ? "*" : draft.value.device_ids,
          expires_at,
          ...(editing.value ? { revision: editing.value.revision } : {}),
        },
      },
    );
    if (disposed) return;
    open.value = false;
    draft.value = initial();
    if (result.secret) {
      secret.value = result.secret;
      createdName.value = result.token.name;
    } else notice.value = "令牌授权已更新";
    await load();
  } catch (e) {
    if (disposed) return;
    formError.value = e instanceof Error ? e.message : "保存失败";
    if (!(e instanceof ApiError) || !e.status || e.status >= 500) {
      uncertain.value = true;
      formError.value =
        "请求结果未确认。请关闭表单并刷新列表核实；若创建已成功但未收到密钥，撤销该令牌后重新创建。";
    } else if (e.status === 409) {
      uncertain.value = true;
      formError.value += "，请刷新列表后重新操作";
    }
  } finally {
    if (!disposed) busy.value = false;
  }
}
async function revoke() {
  if (!revoked.value || busy.value) return;
  busy.value = true;
  formError.value = "";
  try {
    await api.request(
      `/api-tokens/${encodeURIComponent(revoked.value.id)}/revoke`,
      { method: "POST", body: { v: 1 } },
    );
    if (disposed) return;
    revoked.value = undefined;
    notice.value = "令牌已撤销";
    await load();
  } catch (e) {
    if (!disposed)
      formError.value =
        e instanceof Error ? e.message : "撤销失败，可刷新后核实";
  } finally {
    if (!disposed) busy.value = false;
  }
}
async function copy() {
  try {
    await copyText(secret.value);
    if (!disposed) notice.value = "Token 已复制";
  } catch {
    if (!disposed) notice.value = "复制失败，请选中密钥框手动复制";
  }
}
async function download(kind: "skill" | "openapi") {
  if (downloading.value) return;
  downloading.value = true;
  error.value = "";
  try {
    const content =
      kind === "skill"
        ? await api.output("/api-skill", 2 * 1024 * 1024)
        : JSON.stringify(await api.request("/openapi.json"), null, 2);
    if (disposed) return;
    const url = URL.createObjectURL(
      new Blob([content], {
        type: kind === "skill" ? "application/gzip" : "application/json",
      }),
    );
    downloads.add(url);
    const link = document.createElement("a");
    link.href = url;
    link.download =
      kind === "skill" ? "farhelm-api-skill.tar.gz" : "farhelm-openapi.json";
    link.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      downloads.delete(url);
    }, 1000);
  } catch (e) {
    if (!disposed) error.value = e instanceof Error ? e.message : "下载失败";
  } finally {
    if (!disposed) downloading.value = false;
  }
}
onMounted(() => {
  void load();
  timer = setInterval(() => {
    now.value = Date.now();
  }, 10000);
});
onBeforeUnmount(() => {
  disposed = true;
  secret.value = "";
  clearInterval(timer);
  for (const url of downloads) URL.revokeObjectURL(url);
});
</script>

<template>
  <section class="panel tokens-panel">
    <div class="token-toolbar">
      <div>
        <h2>API Token</h2>
        <p class="muted">
          为脚本和 AI 创建独立凭据。有效权限始终受所属账号当前授权限制。
        </p>
      </div>
      <div class="token-actions">
        <button
          class="button secondary"
          :disabled="loading || busy"
          @click="load"
        >
          刷新
        </button>
        <button
          class="button primary"
          :disabled="!grantablePermissions.length || busy"
          @click="show()"
        >
          创建 Token
        </button>
      </div>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="notice && !secret" class="notice" role="status">{{ notice }}</p>
    <p v-if="data && !grantablePermissions.length" class="notice" role="status">
      当前账号没有可授予的 API 权限。
      <slot name="permission-help" />
    </p>
    <div class="integration-help">
      <p>
        API 地址：<code>{{ windowOrigin }}/api/v1</code>
      </p>
      <p class="muted">
        配套 Skill 支持服务器巡检、Docker/Compose
        部署和按授权执行文件、服务、进程、告警与网络运维。 解压到 AI
        客户端的技能目录，单独配置网页地址和 Token，无需 MCP。
        账号、系统设置和令牌管理仅限网页端。
      </p>
      <div class="token-actions">
        <button
          class="button secondary small"
          :disabled="downloading"
          @click="download('skill')"
        >
          下载配套 Skill</button
        ><button
          class="button secondary small"
          :disabled="downloading"
          @click="download('openapi')"
        >
          下载 OpenAPI 文档
        </button>
      </div>
    </div>
    <label class="token-search"
      >搜索令牌<input
        v-model="search"
        placeholder="名称、所属账号或前缀"
        type="search"
    /></label>
    <p v-if="loading && !data" class="muted">正在加载…</p>
    <div v-else class="table-wrap token-table">
      <table>
        <thead>
          <tr>
            <th>令牌 / 所属账号</th>
            <th>授权</th>
            <th>状态 / 到期时间</th>
            <th>最近使用</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in tokens" :key="item.id">
            <td data-label="令牌 / 所属账号">
              <strong>{{ item.name }}</strong
              ><small>{{ item.owner_username ?? item.owner_id }}</small
              ><code>{{ item.prefix }}…</code>
            </td>
            <td data-label="授权">
              <p>{{ item.permissions.map(permissionLabel).join("、") }}</p>
              <small>{{ scopeLabel(item) }}</small>
            </td>
            <td data-label="状态 / 到期时间">
              <span>{{ statusLabels[status(item)] }}</span
              ><small>{{ formatTime(item.expires_at) }}</small>
            </td>
            <td data-label="最近使用">
              {{ item.last_used_at ? formatTime(item.last_used_at) : "尚未使用"
              }}<small v-if="item.last_used_address">{{
                item.last_used_address
              }}</small>
            </td>
            <td data-label="操作">
              <div class="token-actions">
                <button
                  v-if="
                    item.owner_id === currentUserId && status(item) === 'active'
                  "
                  class="text-button"
                  :disabled="busy || !grantablePermissions.length"
                  @click="show(item)"
                >
                  编辑</button
                ><button
                  v-if="item.revoked_at === null"
                  class="text-button danger"
                  :disabled="busy"
                  @click="
                    revoked = item;
                    formError = '';
                  "
                >
                  撤销
                </button>
              </div>
            </td>
          </tr>
          <tr v-if="!tokens.length">
            <td colspan="5" class="muted">暂无匹配的 API Token</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
  <Teleport to="body">
    <div
      v-if="open"
      class="modal-backdrop"
      @keydown.esc="!busy && (open = false)"
    >
      <section
        class="panel token-dialog"
        v-dialog-focus
        role="dialog"
        aria-modal="true"
        aria-labelledby="api-token-title"
      >
        <h2 id="api-token-title">
          {{ editing ? "编辑 Token" : "创建 Token" }}
        </h2>
        <form aria-labelledby="api-token-title" @submit.prevent="save">
          <p v-if="grantsAdjusted" class="muted">
            账号授权已变化，请核对当前选中的权限和设备再保存。
          </p>
          <label
            >用途名称<input
              v-model="draft.name"
              required
              maxlength="64"
              autocomplete="off"
              :disabled="busy"
              placeholder="例如：每日巡检"
          /></label>
          <fieldset :disabled="busy">
            <legend>权限</legend>
            <PermissionGroups
              :options="
                grantablePermissions.filter(
                  (p) =>
                    p.id !== 'terminal.sudo' ||
                    editing?.permissions.includes(p.id),
                )
              "
              :selected="draft.permissions"
              v-slot="{ item: p }"
            >
              <label :key="p.id" class="token-check"
                ><input
                  v-model="draft.permissions"
                  type="checkbox"
                  :value="p.id"
                  :aria-label="p.label"
                /><span
                  >{{ p.label }}<small>{{ p.description }}</small></span
                ></label
              >
            </PermissionGroups>
            <p v-if="showRisk" class="risk-hint" role="status">
              已选高风险运维权限。请仅保留必要权限，建议限定单台目标设备，并按需设置有效期。
            </p>
          </fieldset>
          <fieldset
            :disabled="busy"
            :aria-describedby="draft.all ? undefined : 'api-token-scope-help'"
          >
            <legend>设备范围</legend>
            <label v-if="deviceScope === '*'" class="token-check"
              ><input
                v-model="draft.all"
                type="checkbox"
              />全部设备（包含将来新增的设备）</label
            >
            <template v-if="!draft.all"
              ><p id="api-token-scope-help" class="muted">
                已选
                {{ draft.device_ids.length }}
                台。未选设备时无设备访问权限。可按设备组筛选，保存后不会随标签变化。
              </p>
              <DevicePicker
                v-model="draft.device_ids"
                label="授权设备"
                :seed="devices"
                :disabled="busy"
                :max="maxDevices"
              />
            </template>
          </fieldset>
          <label
            >有效期<select v-model="draft.days" :disabled="busy">
              <option value="7">7 天</option>
              <option value="30">30 天</option>
              <option value="90">90 天</option>
              <option value="365">365 天</option>
              <option value="custom">指定到期时间</option>
            </select></label
          >
          <label v-if="draft.days === 'custom'"
            >到期时间（本地时间）<input
              v-model="draft.expires"
              type="datetime-local"
              required
              :min="localDate(Date.now() + 60000)"
              :max="localDate(Date.now() + 366 * 86400000)"
              :disabled="busy"
          /></label>
          <p v-if="formError" class="error" role="alert">{{ formError }}</p>
          <details class="grant-preview">
            <summary>核对已选权限和设备</summary>
            <p>
              {{
                draft.permissions.map(permissionLabel).join("、") ||
                "尚未选择权限"
              }}
            </p>
            <p>
              {{
                draft.all
                  ? "全部设备（含未来新增）"
                  : draft.device_ids
                      .map((id) => devices.find((d) => d.id === id)?.name ?? id)
                      .join("、") || "未选择设备"
              }}
            </p>
          </details>
          <div class="token-actions grant-actions">
            <span class="small"
              >{{ draft.permissions.length }} 项权限 ·
              {{ draft.all ? "全部设备" : draft.device_ids.length + " 台设备" }}
              ·
              {{
                draft.days === "custom"
                  ? draft.expires.replace("T", " ")
                  : draft.days + " 天"
              }}</span
            >
            <button
              class="button secondary"
              type="button"
              :disabled="busy"
              @click="open = false"
            >
              取消</button
            ><button class="button primary" :disabled="busy || uncertain">
              {{ busy ? "保存中…" : editing ? "保存授权" : "创建" }}
            </button>
          </div>
        </form>
      </section>
    </div>
    <div v-if="secret" class="modal-backdrop">
      <section
        class="panel token-dialog secret-dialog"
        v-dialog-focus
        role="dialog"
        aria-modal="true"
        aria-labelledby="api-token-secret-title"
      >
        <h2 id="api-token-secret-title">Token 已创建：{{ createdName }}</h2>
        <p>完整密钥仅在此显示一次。关闭后无法再次读取，请妥善保存。</p>
        <label
          >API Token<input
            type="password"
            :value="secret"
            readonly
            autocomplete="off"
            aria-label="新建 API Token"
        /></label>
        <p v-if="notice" role="status">{{ notice }}</p>
        <div class="token-actions">
          <button class="button primary" @click="copy">复制 Token</button
          ><button
            class="button secondary"
            @click="
              secret = '';
              notice = '';
            "
          >
            已保存，关闭
          </button>
        </div>
      </section>
    </div>
    <div v-if="revoked" class="modal-backdrop">
      <section
        class="panel token-dialog secret-dialog"
        v-dialog-focus
        role="dialog"
        aria-modal="true"
        aria-labelledby="api-token-revoke-title"
      >
        <h2 id="api-token-revoke-title">撤销 {{ revoked.name }}？</h2>
        <p>
          此密钥将立即失效，通过它建立的终端连接会关闭。已提交的命令任务保留原状态，可在任务中心单独取消。
        </p>
        <p v-if="formError" class="error" role="alert">{{ formError }}</p>
        <div class="token-actions">
          <button
            class="button secondary"
            :disabled="busy"
            @click="revoked = undefined"
          >
            取消</button
          ><button
            class="button danger-outline"
            :disabled="busy"
            @click="revoke"
          >
            {{ busy ? "撤销中…" : "确认撤销" }}
          </button>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 120;
  background: #13222e88;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.tokens-panel {
  padding: 24px;
}
h2 {
  margin: 0 0 12px;
}
.token-toolbar,
.token-actions {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  align-items: center;
}
.token-toolbar {
  justify-content: space-between;
  margin-bottom: 20px;
}
.integration-help {
  background: var(--bg, #f5f8fa);
  padding: 16px;
  border-radius: 8px;
  margin-bottom: 20px;
  overflow-wrap: anywhere;
}
.integration-help p {
  margin-top: 0;
}
.token-search input {
  margin-top: 0;
}
.token-search {
  display: grid;
  gap: 8px;
  max-width: 360px;
  margin-bottom: 20px;
}
.token-table {
  overflow-x: auto;
}
.token-table table {
  min-width: 840px;
  width: 100%;
  white-space: normal;
}
.token-table td {
  max-width: 340px;
  overflow-wrap: anywhere;
  vertical-align: top;
}
.token-table td p {
  margin: 0 0 6px;
}
small {
  display: block;
  color: var(--muted);
  margin-top: 6px;
  font-size: 12px;
}
.token-actions button {
  white-space: nowrap;
}
.token-dialog {
  padding: 24px;
  width: min(680px, calc(100vw - 32px));
  max-height: calc(100dvh - 40px);
  overflow-y: auto;
}
.token-dialog form,
.token-dialog label {
  display: grid;
  gap: 8px;
}
.token-dialog form {
  gap: 20px;
}
.token-dialog label {
  margin: 0;
}
.token-dialog label > input:not([type="checkbox"]):not([type="radio"]),
.token-dialog label > select {
  margin-top: 0;
}
.tokens-panel,
.token-dialog {
  font-variant-numeric: tabular-nums;
}
.risk-hint {
  margin: 0;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--warn-bg);
  color: var(--warn-fg);
  font-size: var(--text-sm);
}
.token-dialog .field-hint {
  margin: 0;
}
.grant-preview {
  overflow-wrap: anywhere;
}
.grant-actions {
  position: sticky;
  bottom: -16px;
  z-index: 2;
  padding: 12px 0;
  background: var(--surface);
  border-top: 1px solid var(--border);
}
.grant-actions span {
  margin-right: auto;
}
.token-dialog .token-actions {
  justify-content: flex-end;
}
.token-dialog fieldset {
  border: 1px solid var(--line, #dce4e8);
  border-radius: 8px;
  padding: 16px;
  display: grid;
  gap: 12px;
}
.token-dialog .token-check {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-weight: normal;
}
.token-check input {
  flex: 0 0 auto;
  width: 16px;
  margin: 3px 0 0;
}
.device-picks {
  max-height: 200px;
  overflow-y: auto;
  display: grid;
  gap: 10px;
}
.group-picks {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  padding-bottom: 12px;
}
.secret-dialog {
  width: min(580px, calc(100vw - 32px));
}
.secret-dialog .token-actions {
  margin-top: 20px;
}
@media (max-width: 600px) {
  .tokens-panel,
  .token-dialog {
    padding: 16px;
  }
}
@media (max-width: 900px) {
  .token-table table,
  .token-table tbody {
    display: block;
    width: 100%;
    min-width: 0;
  }
  .token-table thead {
    display: none;
  }
  .token-table tr {
    display: block;
    padding: 10px 0;
    border-bottom: 1px solid var(--border);
  }
  .token-table td[data-label] {
    display: grid;
    grid-template-columns: 6.5em minmax(0, 1fr);
    gap: 3px 8px;
    max-width: none;
    min-width: 0;
    width: 100%;
    padding: 5px;
    border: 0;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .token-table td[data-label]::before {
    content: attr(data-label);
    color: var(--text-muted);
    font-size: 12px;
    grid-row: 1/5;
  }
  .token-table td[data-label] > * {
    grid-column: 2;
    min-width: 0;
  }
}
</style>
