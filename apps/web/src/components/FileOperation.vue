<script setup lang="ts">
import {
  computed,
  ref,
  onMounted,
  onBeforeUnmount,
  defineAsyncComponent,
} from "vue";
import { diskBytes } from "../disk";
import { formatTime } from "../model";
import {
  join,
  locate,
  parent,
  permission,
  post,
  changeLabels,
  message,
  uniqueName,
  type Entry,
  type ChangeVerb,
} from "../files";
import {
  lookup,
  scope,
  stage,
  prepare,
  commit,
  cancelChange,
  requireName,
  type Context,
  type Source,
  type Plan,
  type Policy,
  type Pin,
  type Outcome,
} from "../file-changes";
const FileDiff = defineAsyncComponent(() => import("./FileDiff.vue"));
const props = defineProps<{
  c: Context;
  op: ChangeVerb;
  items: Source[];
  folder: string;
}>();
const emit = defineEmits<{ close: [changed: boolean] }>();
const { op, c, items, folder } = props,
  first = items[0]!,
  batch = items.length > 1;
const moving = ["copy", "move", "rename"].includes(op),
  restoring = ["restore", "untrash"].includes(op),
  creating = op === "create" || op === "mkdir",
  danger = ["trash", "purge"].includes(op);
const basename = (s: string) => s.split("/").pop()!;
const abs = (path: string) => join(c.root.path, path);
const dialog = ref<HTMLDialogElement>(),
  error = ref(""),
  busy = ref(false),
  phase = ref<"form" | "review" | "result">("form");
const name = ref(creating ? "" : basename(first.path)),
  directory = ref(abs(restoring ? parent(first.path) : folder));
const strategy = ref<"rename" | "skip" | "overwrite">("rename"),
  note = ref(""),
  label = ref(""),
  locked = ref(false),
  withPermissions = ref(!!first.record?.metadata);
const groups = ref<number[]>([]),
  gid = ref(first.entry?.gid ?? 0),
  octal = ref(((first.entry?.mode ?? 384) & 511).toString(8).padStart(4, "0"));
const mode = computed(() =>
  /^0?[0-7]{3}$/.test(octal.value) ? parseInt(octal.value, 8) : -1,
);
function toggle(bit: number) {
  octal.value = ((mode.value < 0 ? 0 : mode.value) ^ bit)
    .toString(8)
    .padStart(4, "0");
}
const storage = ref<{
  groups: number[];
  used: number;
  same_mount: boolean;
  config: Policy;
}>();
type Row = {
  src: Source;
  plan?: Plan;
  pin?: Pin;
  status: string;
  failed?: boolean;
  skipped?: boolean;
  done?: boolean;
  target?: Entry;
  id?: string;
  confirm: string;
  bytes?: number;
};
const rows = ref<Row[]>(
  items.map((src) => ({ src, status: "待检查", confirm: "" })),
);
const pending = computed(() =>
  rows.value.filter((r) => r.plan && !r.done && !r.skipped && !r.failed),
);
const total = computed(() =>
  pending.value.reduce((a, r) => a + (r.pin?.size ?? r.src.file?.size ?? 0), 0),
);
const typed = ref(""),
  current = ref<Outcome>(),
  stopping = ref(false);
const batchConfirm = computed(() => pending.value.length > 1 && danger);
function required(r: Row) {
  return requireName(
    op,
    r.pin?.count ?? 1,
    r.plan?.with_permissions ? r.src.record?.mode : r.plan?.mode,
  );
}
const ready = computed(
  () =>
    pending.value.length &&
    (!batchConfirm.value || typed.value === String(pending.value.length)) &&
    pending.value.every(
      (r) => !required(r) || r.confirm === basename(r.plan!.path),
    ),
);
const diff = ref<{ before: string; after: string }>();
let alive = true,
  changed = false;
function close() {
  if (!busy.value) emit("close", changed);
}
async function stop() {
  stopping.value = true;
  if (current.value?.can_cancel)
    try {
      await cancelChange(c, current.value.id);
    } catch (e) {
      error.value = message(e);
    }
}
const taken = new Set<string>();
async function destination(r: Row, desired: string) {
  let path = desired;
  const existing = await lookup(c, path);
  if (!existing && !taken.has(path)) {
    taken.add(path);
    return { path };
  }
  if (strategy.value === "skip") {
    r.skipped = true;
    r.status = "同名，已跳过";
    return;
  }
  if (strategy.value === "overwrite") {
    if (
      !existing ||
      existing.kind !== "file" ||
      (r.src.entry ?? r.src.record)?.kind !== "file" ||
      taken.has(path) ||
      (moving && items.some((s) => s.path === path))
    )
      throw Error("仅可替换同名普通文件，不能覆盖批次内源文件或重复目标");
    r.target = existing;
    taken.add(path);
    return { path, version: existing.version };
  }
  for (let n = 0; n < 100; n++) {
    taken.add(path);
    const dir = parent(path);
    const used = new Set(
      [...taken].filter((s) => parent(s) === dir).map(basename),
    );
    path = join(dir, uniqueName(basename(desired), used));
    if (!(await lookup(c, path))) {
      taken.add(path);
      return { path };
    }
  }
  throw Error("同名文件过多，请指定新名称");
}
function targetName() {
  if (
    !name.value ||
    /[/\\\x00-\x1f]/.test(name.value) ||
    [".", ".."].includes(name.value)
  )
    throw Error("请填写有效文件名");
  return name.value;
}
async function plan(r: Row): Promise<Plan | undefined> {
  const { path, entry, record, file } = r.src;
  if (creating) return { op, path: join(folder, targetName()) };
  if (record) {
    const p = { op, path, record: record.id, trash: record.trash };
    if (!restoring) return p;
    if (record.metadata) {
      const now = await lookup(c, path);
      if (!now) throw Error("找不到原对象，无法还原权限");
      r.target = now;
      return { ...p, version: now.version, with_permissions: true };
    }
    const dest = await destination(
      r,
      batch ? path : join(locate([c.root], directory.value).path, targetName()),
    );
    if (dest) return { ...p, ...dest, with_permissions: withPermissions.value };
    return;
  }
  const p = { op, path, version: entry!.version };
  if (moving) {
    const dir =
      op === "rename" ? parent(path) : locate([c.root], directory.value).path;
    const to = join(dir, batch ? basename(path) : targetName());
    if (op !== "copy" && to === path) throw Error("请指定不同的目标名称或目录");
    const dest = await destination(r, to);
    if (dest) return { ...p, to: dest.path, target_version: dest.version };
    return;
  }
  if (op === "backup")
    return { ...p, name: label.value, note: note.value, locked: locked.value };
  if (op === "chmod") {
    if (mode.value < 0) throw Error("请输入 0000 至 0777 的八进制权限");
    return { ...p, mode: mode.value };
  }
  if (op === "chgrp") {
    if (!groups.value.includes(gid.value)) throw Error("请选择主机支持的属组");
    return { ...p, gid: gid.value };
  }
  if (file) {
    const now = await lookup(c, path);
    if (!now || now.version !== entry!.version)
      throw Error("上传目标已变化，请重新选择文件");
    r.target = now;
  }
  return p;
}
async function inspect() {
  if (busy.value) return;
  error.value = "";
  busy.value = true;
  taken.clear();
  typed.value = "";
  stopping.value = false;
  try {
    for (const r of rows.value) {
      if (!alive || stopping.value) break;
      r.status = "检查中";
      try {
        r.plan = await plan(r);
        if (!r.plan || !alive) continue;
        if (!r.src.file) r.pin = await prepare(c, r.plan);
        r.status = "待确认";
      } catch (e) {
        r.failed = true;
        r.status = message(e);
      }
    }
    if (stopping.value) {
      back();
      return;
    }
    phase.value = "review";
  } finally {
    busy.value = false;
  }
}
async function apply() {
  if (busy.value || !ready.value) return;
  busy.value = true;
  stopping.value = false;
  error.value = "";
  diff.value = undefined;
  try {
    for (const r of pending.value) {
      if (!alive) break;
      if (stopping.value) {
        r.status = "已取消";
        r.skipped = true;
        continue;
      }
      try {
        const p = r.plan!;
        if (r.src.file) {
          r.status = "暂存中";
          const staged = await stage(
            c,
            "replace",
            r.src.file,
            () => alive && !stopping.value,
            (n) => (r.bytes = n),
          );
          r.pin = await prepare(c, { ...p, ...staged });
        }
        if (!r.pin || !alive || stopping.value) {
          r.skipped = true;
          r.status = "已取消";
          continue;
        }
        r.id = r.pin.id;
        r.status = "提交中";
        await commit(
          c,
          r.pin,
          r.confirm,
          () => alive,
          (v) => {
            current.value = v;
            r.status = v.can_cancel ? "执行中" : "正在提交";
          },
        );
        r.status = "已完成";
        r.done = true;
        changed = true;
      } catch (e) {
        r.status = message(e);
        r.failed = true;
        if (r.status.includes("待确认")) {
          changed = true;
          stopping.value = true;
        }
      } finally {
        current.value = undefined;
      }
    }
    phase.value = "result";
  } finally {
    busy.value = false;
  }
}
function back() {
  rows.value = rows.value
    .filter((r) => !r.done && !r.status.includes("待确认，请"))
    .map(({ src }) => ({ src, status: "待检查", confirm: "" }));
  phase.value = "form";
  diff.value = undefined;
  error.value = "";
}
async function compare(r: Row) {
  if (!r.target) return;
  busy.value = true;
  error.value = "";
  const preview = async (path: string, e: Entry) =>
    (
      await post<{ text: string }>(c.device, "preview", {
        root_id: c.root.id,
        path,
        version: e.version,
        mode: "full",
      })
    ).text;
  try {
    const { record, file, entry, path } = r.src;
    const before = await preview(r.plan!.to ?? r.plan!.path, r.target);
    const after = record
      ? (
          await post<{ content: string }>(
            c.device,
            "versions/" + record.id + "/preview",
            scope(c),
          )
        ).content
      : file
        ? new TextDecoder("utf-8", { fatal: true }).decode(
            await file.arrayBuffer(),
          )
        : await preview(path, entry!);
    if (after.includes("\0")) throw Error("不支持二进制比较");
    diff.value = { before, after };
  } catch (e) {
    error.value = message(e);
  } finally {
    busy.value = false;
  }
}
onMounted(async () => {
  dialog.value?.showModal();
  try {
    const data = await post<NonNullable<typeof storage.value>>(
      c.device,
      "storage",
      scope(c),
    );
    storage.value = data;
    groups.value = data.groups;
    if (!groups.value.includes(gid.value)) gid.value = data.groups[0] ?? 0;
  } catch (e) {
    if (op === "chgrp") error.value = message(e);
  }
});
onBeforeUnmount(() => {
  alive = false;
  dialog.value?.close();
});
</script>
<template>
  <dialog
    ref="dialog"
    class="file-modal"
    :class="{ comparing: diff }"
    :aria-label="changeLabels[op]"
    @cancel.prevent="close"
  >
    <header>
      <strong>{{ changeLabels[op] }} · {{ c.title }}</strong
      ><button :disabled="busy" aria-label="关闭操作" @click="close">×</button>
    </header>
    <div v-if="error" role="alert" class="pad risk">{{ error }}</div>
    <template v-if="diff"
      ><FileDiff v-bind="diff" left="现有文件" right="替换内容" />
      <footer>
        <button @click="diff = undefined">返回确认</button>
      </footer></template
    >
    <template v-else>
      <div class="scroll">
        <template v-if="phase === 'form'">
          <small
            >{{ batch ? rows.length + " 项 · " : ""
            }}<bdi>{{ abs(creating ? folder : first.path) }}</bdi></small
          >
          <fieldset :disabled="busy">
            <label
              v-if="
                op === 'copy' ||
                op === 'move' ||
                (restoring && !batch && !first.record?.metadata)
              "
              >目标目录<input v-model="directory" aria-label="目标目录"
            /></label>
            <label
              v-if="
                creating ||
                ((moving || restoring) && !batch && !first.record?.metadata)
              "
              >{{ op === "mkdir" ? "目录名称" : "文件或目录名称"
              }}<input
                v-model="name"
                aria-label="名称"
                maxlength="255"
                @keydown.enter.prevent="inspect"
            /></label>
            <small v-if="creating"
              >默认权限
              {{ op === "mkdir" ? "0700" : "0600" }}，同名时停止创建。</small
            >
            <label v-if="moving || (restoring && !first.record?.metadata)"
              >遇到同名时
              <select v-model="strategy" aria-label="冲突处理">
                <option value="rename">保留两个，自动改名</option>
                <option value="skip">跳过</option>
                <option value="overwrite">替换普通文件并备份</option>
              </select></label
            >
            <label v-if="restoring && c.root.actions.includes('permissions')"
              ><input
                type="checkbox"
                v-model="withPermissions"
                :disabled="first.record?.metadata"
              />
              同时恢复原权限和属组</label
            >
            <p v-if="restoring">
              覆盖默认保留目标权限。恢复为新文件或目录采用私有权限，目录内的子项不会递归改权。
            </p>
            <template v-if="op === 'backup'"
              ><label
                >备份名称<input
                  v-model="label"
                  maxlength="80"
                  placeholder="可选" /></label
              ><label
                >备注<input
                  v-model="note"
                  maxlength="256"
                  placeholder="可选" /></label
              ><label
                ><input type="checkbox" v-model="locked" />
                锁定版本，免于到期清理</label
              ></template
            >
            <template v-if="op === 'chmod' || op === 'chgrp'">
              <p>
                所有者 {{ first.entry?.user_name ?? first.entry?.uid }}（UID
                {{ first.entry?.uid }}） · GID {{ first.entry?.gid }} ·
                {{ permission(first.entry!.mode) }}{{ batch ? "（首项）" : "" }}
              </p>
              <template v-if="op === 'chmod'">
                <div class="buttons">
                  <label
                    >八进制
                    <input
                      class="mode"
                      aria-label="八进制权限"
                      v-model="octal"
                      maxlength="4"
                      inputmode="numeric" /></label
                  ><strong>{{ mode < 0 ? "无效" : permission(mode) }}</strong>
                </div>
                <div class="matrix">
                  <div></div>
                  <b v-for="s in ['读', '写', '执行']">{{ s }}</b>
                  <template v-for="(who, i) in ['所有者', '所属组', '其他人']"
                    ><b>{{ who }}</b
                    ><label v-for="(what, j) in ['读', '写', '执行']"
                      ><input
                        type="checkbox"
                        :aria-label="who + what"
                        :checked="mode >= 0 && !!(mode & (256 >> (i * 3 + j)))"
                        @change="toggle(256 >> (i * 3 + j))" /></label
                  ></template>
                </div>
                <div class="buttons">
                  <button
                    v-for="preset in [
                      '0600',
                      '0640',
                      '0644',
                      '0700',
                      '0750',
                      '0755',
                    ]"
                    :aria-pressed="octal === preset"
                    @click="octal = preset"
                  >
                    {{ preset }}
                  </button>
                </div>
                <div v-if="mode >= 0" class="risk">
                  <span v-if="items.some((s) => mode & 73 & ~s.entry!.mode)"
                    >将新增执行或进入权限。</span
                  >
                  <span v-if="mode & 2">其他人可写。</span>
                  <span
                    v-if="
                      items.some(
                        (s) =>
                          s.entry!.kind === 'dir' && s.entry!.mode & 73 & ~mode,
                      )
                    "
                    >移除目录进入权限可能导致无法访问。</span
                  >
                  <span v-if="!(mode & 256)"
                    >移除所有者读取权限可能导致无法恢复。</span
                  >
                </div>
              </template>
              <label v-else
                >新的所属组<select v-model="gid" aria-label="所属组">
                  <option v-for="g in groups" :value="g">GID {{ g }}</option>
                </select></label
              >
              <small
                >仅更改选中对象，不递归。仅可设置主机执行账号有权使用的普通权限和属组。</small
              >
            </template>
          </fieldset>
        </template>
        <div v-if="op === 'trash'" class="risk">
          移入同盘回收站，不会立即释放空间。{{
            storage
              ? "预计保留至 " +
                formatTime(Date.now() + storage.config.trash_days * 86400000)
              : ""
          }}
        </div>
        <div v-if="op === 'purge'" class="risk">
          彻底删除后无法通过遥舵恢复。共享内容的实际释放空间可能更少。
        </div>
        <div v-if="op === 'replace' || strategy === 'overwrite'" class="risk">
          替换前会自动备份。备份失败时保留原文件。
        </div>
        <div
          v-if="
            storage &&
            !storage.same_mount &&
            [
              'trash',
              'replace',
              'copy',
              'restore',
              'untrash',
              'create',
              'mkdir',
            ].includes(op)
          "
          class="risk"
        >
          私有备份区与目标挂载点不同，无法原子提交。
        </div>
        <div
          v-if="phase !== 'form' || batch || busy || op === 'replace'"
          v-for="r in rows"
          class="row"
        >
          <div>
            <bdi>{{
              abs(creating ? (r.plan?.path ?? folder) : r.src.path)
            }}</bdi>
            <strong :class="{ risk: r.failed }">{{ r.status }}</strong>
          </div>
          <div
            v-if="
              r.plan?.to ||
              (restoring && r.plan?.path && r.plan.path !== r.src.path)
            "
          >
            → <bdi>{{ abs(r.plan?.to ?? r.plan!.path) }}</bdi>
          </div>
          <small v-if="r.pin"
            >{{ r.pin.count }} 项 · {{ diskBytes(r.pin.size) }}
            {{ r.pin.backup ? " · 自动备份" : "" }}</small
          >
          <small v-if="r.src.file">
            {{ diskBytes(r.bytes ?? 0) }} /
            {{ diskBytes(r.src.file.size) }}</small
          >
          <small v-if="op === 'chmod'">
            {{ permission(r.src.entry!.mode) }} → {{ permission(mode) }}</small
          ><small v-if="op === 'chgrp'">
            GID {{ r.src.entry!.gid }} → {{ gid }}</small
          >
          <div v-if="r.plan?.with_permissions && r.src.record" class="risk">
            还原 {{ permission(r.src.record.mode) }} · GID
            {{ r.src.record.gid }}
          </div>
          <div v-if="r.target && !r.src.record?.metadata" class="risk">
            替换 {{ diskBytes(r.target.size) }} ·
            {{ formatTime(r.target.modified) }}
            <button
              v-if="
                phase === 'review' &&
                c.root.actions.includes('preview') &&
                (!r.src.record || c.root.actions.includes('backup')) &&
                r.target.size <= 524288 &&
                (r.src.file ?? r.src.entry ?? r.src.record)!.size <= 524288
              "
              :disabled="busy"
              @click="compare(r)"
            >
              对比差异
            </button>
          </div>
          <label v-if="phase === 'review' && r.plan && !r.failed && required(r)"
            >输入名称「{{ basename(r.plan.path) }}」确认
            <input v-model="r.confirm" :disabled="busy" aria-label="确认名称"
          /></label>
          <small v-if="r.id"> 任务 {{ r.id }}</small>
        </div>
        <label v-if="phase === 'review' && batchConfirm"
          >输入所选数量 {{ pending.length }} 确认
          <input
            v-model="typed"
            inputmode="numeric"
            :disabled="busy"
            aria-label="确认数量"
        /></label>
      </div>
      <footer>
        <small v-if="phase === 'form'">提交前逐项检查范围和权限</small>
        <small v-else-if="phase === 'review'"
          >待执行 {{ pending.length }} 项 · {{ diskBytes(total) }} ·
          逐项提交</small
        >
        <small v-else
          >完成 {{ rows.filter((r) => r.done).length }} · 失败或待确认
          {{ rows.filter((r) => r.failed).length }} · 跳过
          {{ rows.filter((r) => r.skipped).length }}</small
        >
        <div class="buttons">
          <button v-if="busy" :disabled="stopping" @click="stop">
            停止未提交项
          </button>
          <template v-else>
            <button
              v-if="
                phase === 'review' ||
                (phase === 'result' &&
                  rows.some((r) => r.failed && !r.status.includes('待确认')))
              "
              @click="back"
            >
              {{ phase === "review" ? "返回修改" : "重新检查未完成项" }}
            </button>
            <button v-if="phase === 'form'" class="go" @click="inspect">
              检查操作
            </button>
            <button
              v-else-if="phase === 'review'"
              :disabled="!ready"
              :class="danger ? 'danger' : 'go'"
              @click="apply"
            >
              确认{{ changeLabels[op] }}
            </button>
            <button v-else class="go" @click="close">完成</button>
          </template>
        </div>
      </footer>
    </template>
  </dialog>
</template>
<style scoped src="./file-modal.css"></style>
<style scoped>
.comparing {
  width: min(1040px, 96vw);
  height: 80dvh;
}
fieldset {
  display: grid;
  border: 0;
  padding: 0;
  margin: 14px 0;
  gap: 14px;
  min-width: 0;
}
fieldset p {
  margin: 0;
}
fieldset input:not([type="checkbox"], .mode),
select {
  display: block;
  width: 100%;
  margin-top: 6px;
}
.mode {
  width: 84px;
}
.matrix {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  align-items: center;
  background: #f5f9fa;
  padding: 8px;
  border-radius: 10px;
  text-align: center;
  font-size: 13px;
}
.matrix label {
  padding: 10px;
  cursor: pointer;
}
.row {
  padding: 12px 0;
  border-bottom: 1px solid var(--border);
  line-height: 1.9;
}
.row strong {
  float: right;
  margin-left: 8px;
}
.row label {
  display: block;
}
</style>
