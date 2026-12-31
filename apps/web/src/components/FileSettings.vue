<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ApiError, api } from "../api/client";
import {
  fileBase,
  labels,
  message,
  type Folder,
  type FileAction,
} from "../files";
const props = defineProps<{ device: string; userId?: string }>();
const emit = defineEmits<{ changed: [] }>();
type Subject = { kind: "role" | "user" | "group"; id: string };
type Grant = Subject & { actions: FileAction[] };
type Policy = Folder & { grants: Grant[] };
type Settings = { subjects: (Subject & { name: string })[]; roots: Policy[] };
const names = (actions: FileAction[]) =>
  actions.map((a) => labels[a]).join("、");
const url = fileBase(props.device) + "/settings";
const data = ref<Settings>(),
  err = ref(""),
  busy = ref(false),
  draft = ref<Policy>(),
  selected = ref("");
const subjectKey = (s: Subject) => s.kind + "/" + s.id;
const role = { role: "角色", user: "用户", group: "用户组" };
const name = (g: Grant) =>
  data.value?.subjects.find((s) => subjectKey(s) === subjectKey(g))?.name ??
  "已失效";
const candidates = computed(
  () =>
    data.value?.subjects.filter(
      (s) => !draft.value?.grants.some((g) => subjectKey(s) === subjectKey(g)),
    ) ?? [],
);
async function load() {
  err.value = "";
  try {
    data.value = await api.request<Settings>(url);
  } catch (e) {
    err.value = message(e);
  }
}
function edit(row?: Policy) {
  if (row?.builtin) return;
  err.value = "";
  selected.value = "";
  draft.value = row
    ? JSON.parse(JSON.stringify(row))
    : {
        id: "",
        name: "",
        path: "",
        mount: null,
        revision: 0,
        actions: ["read"],
        grants: [],
      };
}
function add(key: string) {
  const s = candidates.value.find((s) => subjectKey(s) === key);
  if (s && draft.value)
    draft.value.grants.push({
      kind: s.kind,
      id: s.id,
      actions: [...draft.value.actions],
    });
  selected.value = "";
}
async function save(remove = false, confirmRestore = false) {
  const r = draft.value;
  if (!r || r.builtin || busy.value) return;
  if (r.path === "/") {
    err.value = "服务器根目录由系统管理，请填写自定义子目录的绝对路径。";
    return;
  }
  if (
    remove &&
    !confirmRestore &&
    !window.confirm(
      "移除「" + r.name + "」的全部授权和收藏？服务器上的原文件会保留。",
    )
  )
    return;
  busy.value = true;
  err.value = "";
  const common = {
    v: 1,
    id: r.id,
    revision: r.revision,
    ...(confirmRestore ? { confirm_restore_default: true } : {}),
  };
  const body = remove
    ? { ...common, remove: true }
    : {
        ...common,
        name: r.name,
        path: r.path,
        actions: r.actions,
        grants: r.grants.map((g) => ({
          ...g,
          actions: g.actions.filter((a) => r.actions.includes(a)),
        })),
      };
  try {
    await api.request(url, { method: "PUT", body });
    draft.value = undefined;
    emit("changed");
    await load();
  } catch (e) {
    if (
      !confirmRestore &&
      e instanceof ApiError &&
      e.code === "FILE_POLICY_RESTORES_DEFAULT"
    ) {
      if (
        window.confirm(
          "此操作将清空部分非管理员在本设备上的最后一条目录规则，使其恢复为默认访问服务器根目录（/）。如需撤销其访问权，请到权限管理中移除设备或文件权限。确认仍要保存并恢复默认访问范围吗？",
        )
      ) {
        busy.value = false;
        await save(remove, true);
        return;
      }
      err.value =
        "已取消保存。如需彻底撤销成员的文件访问权，请在权限管理中调整其设备范围或角色权限。";
      return;
    }
    err.value = message(e);
  } finally {
    busy.value = false;
  }
}
type Retention = {
  revision: number;
  config: { quota: number; days: number; versions: number; trash_days: number };
};
const retention = ref<Retention>(),
  quota = ref(0),
  policyBusy = ref(false),
  policyNote = ref("");
async function policy(save = false) {
  if (policyBusy.value) return;
  policyBusy.value = true;
  policyNote.value = "";
  try {
    const cur = retention.value;
    if (
      save &&
      cur &&
      !confirm(
        "更新此设备全部目录的保留策略？缩短期限或份数可能在下次操作时清理已有版本。",
      )
    )
      return;
    const data = await api.request<Retention>(
      fileBase(props.device) + "/backup-policy",
      save && cur
        ? {
            method: "PUT",
            body: {
              v: 1,
              revision: cur.revision,
              config: { ...cur.config, quota: quota.value * 1048576 },
            },
          }
        : {},
    );
    retention.value = data;
    quota.value = data.config.quota / 1048576;
    policyNote.value = save ? "策略已更新" : "";
  } catch (e) {
    policyNote.value = message(e);
  } finally {
    policyBusy.value = false;
  }
}
onMounted(load);
</script>
<template>
  <section class="file-settings" aria-label="文件访问设置">
    <header>
      <h3>授权目录</h3>
      <button
        v-if="data && !draft"
        class="button primary small"
        @click="edit()"
      >
        添加目录
      </button>
    </header>
    <p class="field-hint">
      管理员默认可访问已开放目录。具备设备与文件角色权限的成员默认可访问服务器根目录（受安全黑名单与
      Linux
      账号权限约束）。如需将特定成员限制在某子目录内，可在此添加自定义目录规则。
    </p>
    <p v-if="err" role="alert" class="notice danger">{{ err }}</p>
    <template v-if="data && !draft">
      <p v-if="!data.roots.length" class="notice neutral">
        暂无已登记目录。新版 Agent
        在线时，首次浏览文件会自动开放服务器根目录，也可手动添加已有目录。
      </p>
      <div v-for="r in data.roots" :key="r.id" class="rule">
        <div>
          <strong>{{ r.name }}</strong> · <bdi class="mono">{{ r.path }}</bdi>
          <small
            >{{ names(r.actions)
            }}<template v-if="!r.builtin">
              · {{ r.grants.length }} 条授权</template
            ></small
          >
        </div>
        <span v-if="r.builtin" class="builtin">系统默认根目录</span>
        <button v-else class="button secondary small" @click="edit(r)">
          调整授权
        </button>
      </div>
      <details
        @toggle="
          ($event.target as HTMLDetailsElement).open && !retention && policy()
        "
      >
        <summary>设备备份与回收站策略</summary>
        <p class="field-hint">
          锁定版本不自动清理。缩短保留期后，后续文件操作会清理到期版本。本机备份不能替代异地备份。
        </p>
        <form v-if="retention" @submit.prevent="policy(true)">
          <fieldset :disabled="policyBusy">
            <label
              >设备配额 MiB<input
                type="number"
                required
                min="64"
                max="1048576"
                v-model.number="quota"
            /></label>
            <label
              >每文件自动版本数<input
                type="number"
                required
                min="1"
                max="100"
                v-model.number="retention.config.versions"
            /></label>
            <label
              >备份保留天数<input
                type="number"
                required
                min="1"
                max="365"
                v-model.number="retention.config.days"
            /></label>
            <label
              >回收站保留天数<input
                type="number"
                required
                min="1"
                max="90"
                v-model.number="retention.config.trash_days"
            /></label>
            <button class="button small primary">保存保留策略</button>
          </fieldset>
        </form>
        <p role="status">{{ policyNote }}</p>
      </details>
    </template>
    <form v-if="draft" @submit.prevent="save()">
      <fieldset :disabled="busy">
        <label
          >目录名称<input
            v-model.trim="draft.name"
            required
            maxlength="80"
            placeholder="订单服务日志"
        /></label>
        <label
          >主机绝对路径<input
            v-model="draft.path"
            required
            maxlength="2048"
            :disabled="!!draft.id"
            placeholder="/data/orders/logs"
            spellcheck="false"
        /></label>
        <strong>目录允许的最大范围</strong>
        <div class="choices">
          <label v-for="(text, key) in labels" :key="key"
            ><input
              type="checkbox"
              v-model="draft.actions"
              :value="key"
              :disabled="key === 'read'"
            />{{ text }}</label
          >
        </div>
        <strong>人员授权</strong>
        <div class="choices">
          <select v-model="selected" aria-label="选择授权对象">
            <option value="">选择用户、组或角色</option>
            <option
              v-for="s in candidates"
              :key="subjectKey(s)"
              :value="subjectKey(s)"
            >
              {{ role[s.kind] }} · {{ s.name
              }}{{ s.kind === "user" && s.id === userId ? "（当前账号）" : "" }}
            </option>
          </select>
          <button
            type="button"
            class="button secondary small"
            :disabled="!selected"
            @click="add(selected)"
          >
            添加授权
          </button>
        </div>
        <p v-if="!draft.grants.length" class="field-hint">
          管理员无需单独授权。按需添加成员规则以限制访问范围。
        </p>
        <div v-for="(g, i) in draft.grants" :key="subjectKey(g)" class="rule">
          <div>
            <strong>{{ role[g.kind] }} · {{ name(g) }}</strong>
            <div class="choices">
              <label v-for="key in draft.actions" :key="key"
                ><input
                  type="checkbox"
                  v-model="g.actions"
                  :value="key"
                  :disabled="key === 'read'"
                />{{ labels[key] }}</label
              >
            </div>
          </div>
          <button
            type="button"
            class="button secondary small"
            @click="draft.grants.splice(i, 1)"
          >
            移除
          </button>
        </div>
        <p class="field-hint">
          匹配规则后，成员只能访问本设备上明确授权的目录，仍需具备对应角色权限。移除最后一条匹配规则会恢复默认访问范围。授予修改权后可覆盖配置，请避开自动执行目录。
        </p>
        <div class="choices">
          <button class="button primary">
            {{ busy ? "正在检查…" : "检查并保存" }}</button
          ><button
            class="button secondary"
            type="button"
            @click="
              draft = undefined;
              err = '';
            "
          >
            取消</button
          ><button
            v-if="draft.id"
            class="button danger-outline"
            type="button"
            @click="save(true)"
          >
            移除目录授权
          </button>
        </div>
      </fieldset>
    </form>
  </section>
</template>
<style scoped>
details {
  padding: 16px 0;
}
summary {
  cursor: pointer;
  font-weight: 600;
}
.file-settings,
fieldset {
  display: grid;
  gap: 14px;
  min-width: 0;
  font-variant-numeric: tabular-nums;
}
fieldset {
  border: 0;
  padding: 0;
  margin: 0;
}
h3,
p {
  margin: 0;
}
.rule,
header,
.choices,
.choices label {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
header,
.rule {
  justify-content: space-between;
}
.rule {
  border-top: 1px solid var(--border);
  padding-top: 12px;
  overflow-wrap: anywhere;
}
small {
  display: block;
  color: var(--text-muted);
}
.builtin {
  padding: 2px 8px;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: var(--accent-hover);
  font-size: var(--text-xs);
  font-weight: 500;
}
input:not([type="checkbox"]),
select {
  border: 1px solid var(--border-strong);
  background-color: var(--surface);
  border-radius: var(--radius-sm);
  padding: 8px;
  min-width: 0;
  max-width: 100%;
}
input:not([type="checkbox"]) {
  display: block;
  width: 100%;
}
input[type="checkbox"] {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
  margin: 0;
}
</style>
