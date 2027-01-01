<script setup lang="ts">
import { computed, watch, onMounted, ref, shallowRef } from "vue";
import {
  deploymentIssue as checkEnvironment,
  dockerError,
  type DockerEnvironment,
} from "../docker";
import { api } from "../api/client";
import type { Device, User } from "../api/types";
import { formatTime, hasPermission, terminalStates } from "../model";
import { useListResource } from "../composables/useListResource";
import {
  analyzeComposeWarnings,
  isSensitiveEnv,
  stackError,
  stacksPath,
  type Registry,
  type Stack,
  type StackDetail,
  type StackRequest,
  type StackRevision,
} from "../docker-stacks";
import {
  canManageTemplates,
  generatePassword,
  isSecret,
  type AppTemplate,
  type TemplateDraft,
} from "../docker-templates";
import AppTemplateDrawer from "./AppTemplateDrawer.vue";
import AppIcon from "./ui/AppIcon.vue";
import AppTabs from "./ui/AppTabs.vue";
import AppOverlay from "./ui/AppOverlay.vue";
import HelpNote from "./ui/HelpNote.vue";
import DevicePicker from "./DevicePicker.vue";
import ComposeDiff from "./ComposeDiff.vue";

const props = defineProps<{
  device?: Device;
  stacksDir?: string | null;
  deploymentIssue?: string;
  initialDevice?: string;
  template?: AppTemplate;
  row?: Stack;
  user: User;
  history: boolean;
  locked: boolean;
  error: string;
  retry: boolean;
  submitting: boolean;
}>();
const emit = defineEmits<{
  submit: [request: StackRequest];
  deploy: [row: Stack];
  retry: [];
  templateSaved: [];
  close: [];
}>();
const tab = ref(props.history ? "history" : "config");
const tabs = [
  { id: "config", label: "配置与部署" },
  { id: "history", label: "历史版本" },
];
const selected = ref(props.initialDevice ? [props.initialDevice] : []);
const deviceId = computed(
  () => props.device?.id ?? props.row?.device_id ?? selected.value[0],
);
const check = ref(""),
  checking = ref(false),
  recheck = ref(0);
watch(
  [deviceId, recheck],
  async ([id], _, cleanup) => {
    check.value = "";
    checking.value = false;
    if (!id || props.device || props.row) return;
    let active = true;
    cleanup(() => {
      active = false;
    });
    checking.value = true;
    try {
      const env = await api.request<DockerEnvironment>(
        "/devices/" + encodeURIComponent(id) + "/docker/environment",
      );
      if (active) check.value = checkEnvironment(env);
    } catch (e) {
      if (active) check.value = dockerError(e);
    } finally {
      if (active) checking.value = false;
    }
  },
  { immediate: true },
);
const issue = computed(
  () =>
    props.deploymentIssue ??
    (checking.value ? "正在核对 Docker 和 Compose…" : check.value),
);
const manage = computed(() =>
  hasPermission(props.user, "docker.manage", deviceId.value),
);
const detail = shallowRef<StackDetail>();
const busy = computed(
  () => !!detail.value && !terminalStates.has(detail.value.last_status),
);
const readOnly = computed(() => !manage.value || busy.value || props.locked);
const title = computed(() =>
  props.row ? "服务栈 · " + props.row.name : "部署服务栈",
);
const name = ref(props.template?.slug ?? ""),
  description = ref(props.template?.description ?? ""),
  note = ref(""),
  yaml = ref(props.template?.compose_yaml ?? "");
const validName = computed(() => /^[a-z0-9][a-z0-9_-]{0,62}$/.test(name.value));
const composePath = computed(() => {
  if (!props.stacksDir) return;
  const root = props.stacksDir.replace(/\/+$/, "");
  return `${root}/${validName.value ? name.value : "<服务栈名>"}/compose.yaml`;
});
const savedTemplate = ref("");
const draft = shallowRef<TemplateDraft>();
const parameters = new Map(props.template?.params.map((p) => [p.key, p]));
const registryIds = ref<string[]>([]);
const {
  items: registries,
  load: loadRegistries,
  error: registryError,
} = useListResource<Registry>("/docker/registries", "items");
type EnvRow = {
  key: string;
  value: string;
  secret: boolean;
  keep: boolean;
  revealed?: boolean;
};
const env = ref<EnvRow[]>(
  (props.template?.params ?? []).map((p) => ({
    key: p.key,
    secret: isSecret(p),
    keep: false,
    value: p.secret && p.generate ? generatePassword() : p.default_value,
  })),
);
function saveAsTemplate() {
  if (!canManageTemplates(props.user) || readOnly.value) return;
  savedTemplate.value = "";
  draft.value = {
    slug:
      name.value === props.template?.slug
        ? name.value.slice(0, 58) + "-copy"
        : name.value,
    name: name.value,
    category: props.template?.category ?? "custom",
    version: "1.0.0",
    description: description.value,
    compose_yaml: yaml.value,
    params: env.value.map((row) => {
      const p = parameters.get(row.key);
      const secret = isSecret(row) || row.keep || !!p?.secret;
      return {
        key: row.key,
        label: p?.label ?? row.key,
        description: p?.description,
        required: p?.required,
        secret,
        generate: secret && !!p?.generate,
        default_value: secret ? "" : row.value,
      };
    }),
  };
}
function templateSaved(t: AppTemplate) {
  savedTemplate.value = t.name;
  draft.value = undefined;
  emit("templateSaved");
}
// Only offer an action without a revision while the saved configuration is intact.
const unchanged = computed(() => {
  const saved = detail.value;
  return (
    saved &&
    !note.value &&
    description.value === saved.description &&
    yaml.value === saved.compose_yaml &&
    registryIds.value.length === saved.registry_ids.length &&
    registryIds.value.every((id, i) => id === saved.registry_ids[i]) &&
    env.value.length === saved.env.length &&
    env.value.every((item, i) => {
      const old = saved.env[i];
      return (
        item.key === old.key &&
        (old.secret ? item.keep : !item.secret && item.value === old.value)
      );
    })
  );
});
const problem = ref(""),
  validation = ref("");
const warnings = computed(() => [
  ...new Set([
    ...(detail.value?.compose_yaml === yaml.value ? detail.value.warnings : []),
    ...analyzeComposeWarnings(yaml.value),
  ]),
]);
async function loadStack() {
  if (!props.row) return;
  problem.value = "";
  try {
    const { stack } = await api.request<{ stack: StackDetail }>(
      stacksPath(props.row.device_id, props.row.id),
    );
    detail.value = stack;
    name.value = stack.name;
    description.value = stack.description;
    yaml.value = stack.compose_yaml;
    registryIds.value = [...stack.registry_ids];
    env.value = stack.env.map(({ key, secret, value }) => ({
      key,
      secret,
      value: secret ? "" : value,
      keep: secret,
    }));
  } catch (e) {
    problem.value = stackError(e);
  }
}
onMounted(() => {
  void loadStack();
  void loadRegistries();
});

const target = shallowRef<StackRevision>();
const targetWarnings = computed(() =>
  target.value ? analyzeComposeWarnings(target.value.compose_yaml) : [],
);
const viewing = ref<number>(),
  historyError = ref("");
let generation = 0;
async function compare(revision: number) {
  if (!detail.value) return;
  const current = ++generation;
  viewing.value = revision;
  target.value = undefined;
  historyError.value = "";
  try {
    const data = await api.request<{ revision: StackRevision }>(
      stacksPath(detail.value.device_id, detail.value.id) +
        "/revisions/" +
        revision,
    );
    if (generation === current) target.value = data.revision;
  } catch (e) {
    if (generation === current) historyError.value = stackError(e);
  }
}
function rollback() {
  const stack = detail.value,
    version = target.value?.revision;
  if (
    !stack ||
    !version ||
    version === stack.current_revision ||
    readOnly.value
  )
    return;
  emit("submit", {
    deviceId: stack.device_id,
    title: "回滚到 v" + version + " · " + stack.name,
    path: stacksPath(stack.device_id, stack.id) + "/rollback",
    method: "POST",
    body: { v: 1, target_revision: version },
  });
}
function deploy() {
  const id = deviceId.value;
  if (!id || issue.value || readOnly.value || (props.row && !detail.value))
    return;
  validation.value = "";
  if (!validName.value) {
    validation.value =
      "请以小写字母或数字开头，仅使用小写字母、数字、下划线和短横线。";
    return;
  }
  if (
    !yaml.value.trim() ||
    new TextEncoder().encode(yaml.value).length > 256 * 1024
  ) {
    validation.value = "请填写 Compose YAML，最多 256 KiB。";
    return;
  }
  if (
    env.value.some((row) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.key)) ||
    new Set(env.value.map((row) => row.key)).size !== env.value.length
  ) {
    validation.value =
      "变量名只能包含字母、数字和下划线，不能以数字开头或重复。";
    return;
  }
  const missing = env.value.find(
    (row) => parameters.get(row.key)?.required && !row.value && !row.keep,
  );
  if (missing) {
    validation.value = "请填写" + parameters.get(missing.key)?.label + "。";
    return;
  }
  emit("submit", {
    deviceId: id,
    title: "部署服务栈 · " + name.value,
    path: stacksPath(id, detail.value?.id),
    method: detail.value ? "PUT" : "POST",
    body: {
      v: 1,
      ...(detail.value
        ? { revision: detail.value.revision }
        : { name: name.value }),
      ...(!detail.value &&
        props.template && {
          template_id: props.template.id,
          template_version: props.template.version,
        }),
      description: description.value,
      note: note.value,
      compose_yaml: yaml.value,
      env: env.value.map(({ key, value, secret, keep }) =>
        keep
          ? { key, keep: true }
          : { key, value, secret: secret || isSensitiveEnv(key, value) },
      ),
      registry_ids: [...registryIds.value],
    },
  });
}
const gutter = ref<HTMLElement>();
const numbers = computed(() =>
  yaml.value
    .split("\n")
    .map((_, i) => i + 1)
    .join("\n"),
);
function scroll(event: Event) {
  if (gutter.value)
    gutter.value.scrollTop = (event.target as HTMLTextAreaElement).scrollTop;
}
function indent(event: KeyboardEvent) {
  if (readOnly.value || event.shiftKey || event.isComposing) return;
  const area = event.target as HTMLTextAreaElement;
  let text = "  ";
  if (event.key === "Tab" && area.selectionStart !== area.selectionEnd) {
    const start = area.value.lastIndexOf("\n", area.selectionStart - 1) + 1;
    const selection = area.value.slice(start, area.selectionEnd);
    const indented = selection.replace(/^(?!$)/gm, text);
    event.preventDefault();
    area.setRangeText(indented, start, area.selectionEnd, "select");
    yaml.value = area.value;
    return;
  }
  if (event.key === "Enter") {
    const line =
      area.value.slice(0, area.selectionStart).split("\n").pop() ?? "";
    text =
      "\n" + line.match(/^ */)![0] + (line.trimEnd().endsWith(":") ? "  " : "");
  }
  event.preventDefault();
  area.setRangeText(text, area.selectionStart, area.selectionEnd, "end");
  yaml.value = area.value;
}
</script>
<template>
  <AppOverlay
    variant="drawer"
    size="lg"
    :label="title"
    :dismissible="!submitting && !draft"
    @close="emit('close')"
  >
    <div class="management-form drawer">
      <header class="row-actions">
        <h2>{{ title }}</h2>
        <span v-if="template"
          >{{ template.name }} · v{{ template.version }}</span
        >
        <span v-if="row || device">{{ device?.name ?? row?.device_name }}</span>
        <button
          class="icon-button spacer"
          aria-label="关闭"
          :disabled="submitting"
          @click="emit('close')"
        >
          <AppIcon name="close" />
        </button>
      </header>
      <p v-if="problem" role="alert" class="notice-bar error">
        {{ problem }}
        <button class="text-button" @click="loadStack">重试</button>
      </p>
      <p v-else-if="row && !detail" role="status">正在读取服务栈…</p>
      <template v-else>
        <AppTabs v-if="detail" v-model="tab" label="服务栈详情" :items="tabs" />
        <p v-if="busy" class="notice-bar">
          服务栈任务正在执行，请等待回执后重新打开。
        </p>
        <form
          v-if="tab === 'config'"
          id="stack-config"
          @submit.prevent="deploy"
        >
          <DevicePicker
            v-if="!row && !device"
            v-model="selected"
            appearance="field"
            label="目标设备"
            :multiple="false"
            empty-label="请选择设备"
            :disabled="locked"
          />
          <p v-if="!deviceId" class="field-hint">
            请先选择在线的 Agent 设备，部署需要可用的 Docker Engine 与 Compose。
          </p>
          <p v-else-if="issue" class="notice warning" role="status">
            暂不可部署 · {{ issue }}
            <button
              type="button"
              v-if="!device && !row && !checking"
              class="text-button"
              @click="recheck++"
            >
              重新检测
            </button>
          </p>
          <p v-else-if="!device && !row" role="status">
            已检测到 Docker，可继续填写部署配置。
          </p>
          <div class="fields">
            <label
              >服务栈名<input
                v-model.trim="name"
                required
                maxlength="63"
                placeholder="例如 demo-web"
                :disabled="!!row || readOnly"
            /></label>
            <label
              >简介<input
                v-model="description"
                maxlength="2048"
                placeholder="选填"
                :readonly="readOnly"
            /></label>
          </div>
          <p v-if="composePath" class="meta">
            落盘路径：<span class="mono">{{ composePath }}</span>
          </p>
          <p v-else class="meta">
            位于目标设备 Agent 的
            <span class="mono">FLEET_STACKS_DIR</span>（默认
            <span class="mono"
              >&lt;FLEET_STATE_DIR&gt;/stacks/&lt;服务栈名&gt;/compose.yaml</span
            >）
          </p>
          <section>
            <div class="row-actions">
              <label for="compose-yaml">Compose YAML</label
              ><span class="spacer meta">Tab 缩进 2 格 · 最多 256 KiB</span>
              <button
                v-if="canManageTemplates(user)"
                type="button"
                class="text-button"
                :disabled="readOnly || !yaml.trim()"
                @click="saveAsTemplate"
              >
                存为模板
              </button>
            </div>
            <p v-if="savedTemplate" role="status" class="meta">
              已存为模板 · {{ savedTemplate }}
            </p>
            <div class="editor">
              <pre ref="gutter" aria-hidden="true">{{ numbers }}</pre>
              <textarea
                id="compose-yaml"
                v-model="yaml"
                wrap="off"
                required
                spellcheck="false"
                autocapitalize="off"
                autocomplete="off"
                :readonly="readOnly"
                placeholder="services:&#10;  web:&#10;    image: nginx:alpine"
                @scroll="scroll"
                @keydown.tab="indent"
                @keydown.enter="indent"
              />
            </div>
          </section>
          <div v-if="warnings.length" role="status" class="notice-bar warn">
            {{ warnings.join(" ") }}
          </div>
          <HelpNote summary="如何安全地配置密钥？"
            >YAML
            和变更备注会随版本保存，可被有查看权限的用户读取。请用环境变量引用密钥，在下方勾选「敏感密钥」。密码、令牌等常见敏感变量会自动加密。</HelpNote
          >
          <section class="options">
            <div class="row-actions">
              <h3>环境变量</h3>
              <button
                v-if="manage"
                type="button"
                class="text-button spacer"
                :disabled="readOnly || env.length >= 256"
                @click="
                  env.push({ key: '', value: '', secret: false, keep: false })
                "
              >
                添加变量
              </button>
            </div>
            <p v-if="!env.length" class="meta">未配置环境变量</p>
            <div v-for="(item, index) in env" :key="index" class="variable">
              <div
                v-if="parameters.has(item.key)"
                class="param-heading row-actions"
              >
                <strong
                  >{{ parameters.get(item.key)?.label
                  }}{{ parameters.get(item.key)?.required ? " *" : "" }}</strong
                >
                <span class="meta">{{
                  parameters.get(item.key)?.description
                }}</span>
                <template
                  v-if="parameters.get(item.key)?.generate && isSecret(item)"
                >
                  <button
                    class="text-button spacer"
                    type="button"
                    :disabled="readOnly"
                    @click="
                      item.value = generatePassword();
                      item.revealed = false;
                    "
                  >
                    生成强密码
                  </button>
                  <button
                    class="text-button"
                    type="button"
                    @click="item.revealed = !item.revealed"
                  >
                    {{ item.revealed ? "隐藏密码" : "显示密码" }}
                  </button>
                </template>
              </div>
              <input
                v-model.trim="item.key"
                :aria-label="'变量名 ' + (index + 1)"
                maxlength="128"
                placeholder="变量名"
                :readonly="readOnly || item.keep"
                autocomplete="off"
              />
              <div v-if="item.keep" class="row-actions">
                <span>保留原密钥</span
                ><button
                  v-if="manage"
                  type="button"
                  class="text-button"
                  :disabled="readOnly"
                  @click="item.keep = false"
                >
                  修改
                </button>
              </div>
              <input
                v-else
                v-model="item.value"
                :aria-label="'变量值 ' + (index + 1)"
                :type="isSecret(item) && !item.revealed ? 'password' : 'text'"
                autocomplete="new-password"
                placeholder="变量值"
                :readonly="readOnly"
                maxlength="65536"
              />
              <label class="check"
                ><input
                  type="checkbox"
                  :checked="item.secret || isSensitiveEnv(item.key, item.value)"
                  :disabled="
                    readOnly ||
                    item.keep ||
                    isSensitiveEnv(item.key, item.value)
                  "
                  @change="
                    item.secret = ($event.target as HTMLInputElement).checked
                  "
                />敏感密钥</label
              >
              <button
                v-if="manage"
                type="button"
                class="text-button danger"
                :disabled="readOnly"
                @click="env.splice(index, 1)"
              >
                移除
              </button>
            </div>
          </section>
          <section class="options">
            <h3>关联私有镜像仓库</h3>
            <p v-if="registryError" role="alert">
              {{ registryError }}
              <button type="button" class="text-button" @click="loadRegistries">
                重试
              </button>
            </p>
            <p v-else-if="!registries.length" class="meta">
              暂无仓库，可在「容器与部署」中添加。
            </p>
            <label
              v-for="registry in registries"
              :key="registry.id"
              class="check"
              ><input
                type="checkbox"
                v-model="registryIds"
                :value="registry.id"
                :disabled="
                  readOnly ||
                  (registryIds.length >= 16 &&
                    !registryIds.includes(registry.id))
                "
              />{{ registry.name }} · {{ registry.username }}@{{
                registry.server_address
              }}</label
            >
          </section>
          <label v-if="manage"
            >变更备注<input
              v-model="note"
              maxlength="1024"
              placeholder="选填，记录此次部署的原因"
              :readonly="readOnly"
          /></label>
        </form>
        <template v-else-if="detail">
          <div class="versions">
            <button
              type="button"
              v-for="r in detail.revisions"
              :key="r.revision"
              :aria-pressed="viewing === r.revision"
              :disabled="locked"
              @click="compare(r.revision)"
            >
              <strong
                >v{{ r.revision
                }}{{
                  r.revision === detail.current_revision ? " · 当前" : ""
                }}</strong
              >
              <span>{{ r.note || "无备注" }}</span
              ><span>{{ formatTime(r.created_at) }}</span>
            </button>
          </div>
          <p v-if="historyError" class="notice-bar error" role="alert">
            {{ historyError }}
          </p>
          <template v-else-if="target">
            <h3>
              当前 v{{ detail.current_revision }} → v{{ target.revision }}
            </h3>
            <ComposeDiff
              v-if="detail.compose_yaml !== target.compose_yaml"
              :current="detail.compose_yaml"
              :target="target.compose_yaml"
            />
            <p v-else>Compose YAML 无差异</p>
            <p v-if="targetWarnings.length" class="notice-bar warn">
              {{ targetWarnings.join(" ") }}
            </p>
            <p class="meta">
              回滚将使用此版本的 YAML、环境变量与仓库关联，生成新版本并部署。
            </p>
          </template>
          <p v-else class="meta">
            {{
              viewing
                ? "正在读取版本…"
                : "选择版本，查看与当前配置的 YAML 差异。"
            }}
          </p>
        </template>
        <footer v-if="manage">
          <p v-if="retry" class="notice-bar warn" role="alert">
            提交结果未确认，请按原请求重试。
          </p>
          <p
            v-else-if="error || (tab === 'config' && validation)"
            class="notice-bar error"
            role="alert"
          >
            {{ error || validation }}
          </p>
          <div class="form-actions">
            <button
              type="button"
              class="button secondary"
              :disabled="submitting"
              @click="emit('close')"
            >
              取消
            </button>
            <button
              v-if="tab === 'config' && detail && unchanged && !retry"
              type="button"
              class="button secondary"
              :disabled="readOnly || !!issue"
              @click="emit('deploy', detail)"
            >
              部署当前版本
            </button>
            <button
              v-if="retry"
              class="button primary"
              :disabled="submitting"
              @click="emit('retry')"
            >
              按原请求重试
            </button>
            <button
              v-else-if="tab === 'config'"
              class="button primary"
              form="stack-config"
              type="submit"
              :disabled="readOnly || !deviceId || !!issue"
            >
              {{ submitting ? "提交中…" : row ? "保存并部署" : "部署服务栈" }}
            </button>
            <button
              v-else-if="target && target.revision !== detail?.current_revision"
              class="button primary"
              :disabled="readOnly"
              @click="rollback"
            >
              回滚到此版本
            </button>
          </div>
        </footer>
      </template>
    </div>
  </AppOverlay>
  <AppTemplateDrawer
    v-if="draft && canManageTemplates(user)"
    :initial="draft"
    @close="draft = undefined"
    @saved="templateSaved"
  />
</template>
<style scoped src="../styles/docker-management.css"></style>
<style scoped>
.drawer {
  flex: 1 0 auto;
  padding-bottom: 0;
}
form,
.options,
footer,
.versions {
  display: grid;
  gap: 10px;
  grid-template-columns: minmax(0, 1fr);
}
form {
  gap: 18px;
}
h3 {
  font-size: var(--text-base);
  margin: 0;
  color: var(--text-primary);
}
.fields,
.variable {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
  align-items: center;
}
.variable {
  grid-template-columns: 1fr 1.3fr auto auto;
}
.param-heading {
  grid-column: 1/-1;
  font-size: var(--text-xs);
}
.param-heading .meta {
  margin: 0;
}
.variable input {
  margin: 0;
}
.editor {
  display: grid;
  grid-template-columns: auto 1fr;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  overflow: hidden;
  margin-top: 6px;
}
.editor:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--focus-ring);
}
.editor pre,
.editor textarea {
  height: 248px;
  margin: 0;
  padding: 12px;
  font: var(--text-sm)/1.6 var(--font-mono);
  font-variant-numeric: tabular-nums;
  border: 0;
  border-radius: 0;
}
.editor pre {
  overflow: hidden;
  text-align: right;
  color: var(--text-muted);
  background: var(--surface-hover);
  user-select: none;
}
.editor textarea {
  resize: none;
  box-shadow: none;
  outline: none;
  white-space: pre;
  overflow: auto;
  background: var(--surface-code);
}
.versions {
  max-height: 220px;
  overflow: auto;
  gap: 4px;
}
.versions button {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 12px;
  font-size: var(--text-sm);
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  text-align: left;
}
.versions button:hover,
.versions button[aria-pressed="true"] {
  border-color: var(--accent-border);
  color: var(--accent);
  background: var(--accent-soft);
}
.versions span:last-child {
  margin-left: auto;
  font-size: var(--text-xs);
}
.drawer :deep(.picker-check small) {
  font-size: var(--text-xs);
}
.form-actions {
  flex-wrap: wrap;
}
footer {
  position: sticky;
  bottom: 0;
  border-top: 1px solid var(--border);
  background: var(--surface);
  padding: 14px 0;
}
@media (max-width: 600px) {
  .fields {
    grid-template-columns: 1fr;
  }
  .variable {
    grid-template-columns: 1fr 1fr;
  }
}
</style>
