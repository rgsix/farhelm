<script setup lang="ts">
import {
  ref,
  computed,
  defineAsyncComponent,
  onBeforeUnmount,
  nextTick,
} from "vue";
import {
  join,
  message,
  imageName,
  type Entry,
  type ChangeVerb,
  type FileAction,
} from "../files";
import { copyText } from "../clipboard";
import type { Context, Source } from "../file-changes";
const FileHistory = defineAsyncComponent(() => import("./FileHistory.vue"));
const FileOperation = defineAsyncComponent(() => import("./FileOperation.vue"));
const props = defineProps<{ c: Context; folder: string; selected: Entry[] }>();
const emit = defineEmits<{
  changed: [];
  edit: [Entry];
  inspect: [Entry];
  download: [Entry];
  open: [Entry];
  notice: [string];
}>();
const allow = (...actions: FileAction[]) =>
  actions.every((a) => props.c.root.actions.includes(a));
const canMove = allow("write", "delete"),
  canCopy = allow("write", "download");
const enabled =
  allow("write") ||
  allow("delete") ||
  allow("permissions") ||
  allow("backup") ||
  allow("restore");
const clip = ref<{ op: "copy" | "move"; items: Source[] }>(),
  history = ref<{ path: string; trash: boolean }>(),
  action = ref<{ op: ChangeVerb; items: Source[] }>();
const menu = ref<HTMLDialogElement>(),
  row = ref<Entry>(),
  point = ref({ left: "0", top: "0" });
const usable = computed(
  () => row.value && ["file", "dir"].includes(row.value.kind),
);
function sources(rows: Entry[]) {
  return rows.map((entry) => ({ entry, path: join(props.folder, entry.name) }));
}
function task(op: ChangeVerb, items: Source[]) {
  if (items.length > 100) {
    emit("notice", "一次最多 100 项");
    return;
  }
  action.value = { op, items };
}
function start(op: ChangeVerb, entries = props.selected) {
  task(
    op,
    op === "create" || op === "mkdir"
      ? [{ path: props.folder }]
      : sources(entries),
  );
}
function finish(changed: boolean) {
  if (changed) {
    if (action.value?.op === "move") clip.value = undefined;
    emit("changed");
  }
  action.value = undefined;
}
function show(trash = false, r?: Entry) {
  history.value = { trash, path: r ? join(props.folder, r.name) : "" };
}
function store(op: "copy" | "move", entries = props.selected) {
  clip.value = { op, items: sources(entries) };
}
function paste() {
  if (clip.value) task(clip.value.op, clip.value.items);
}
async function paths(entries = props.selected) {
  try {
    await copyText(
      sources(entries)
        .map((s) => join(props.c.root.path, s.path))
        .join("\n"),
    );
    emit("notice", "路径已复制");
  } catch (e) {
    emit("notice", message(e));
  }
}
function context(e: MouseEvent, entry?: Entry) {
  if (
    e.target instanceof Element &&
    e.target.closest("input,textarea,[contenteditable=true]")
  )
    return;
  e.preventDefault();
  row.value = entry;
  menu.value?.showModal();
  void nextTick(() => {
    const m = menu.value!;
    point.value = {
      left:
        Math.max(6, Math.min(e.clientX, innerWidth - m.offsetWidth - 8)) + "px",
      top:
        Math.max(6, Math.min(e.clientY, innerHeight - m.offsetHeight - 8)) +
        "px",
    };
  });
}
function key(e: KeyboardEvent, entry?: Entry) {
  if (
    e.defaultPrevented ||
    e.altKey ||
    e.isComposing ||
    e.repeat ||
    window.getSelection()?.toString() ||
    !(e.target instanceof Element) ||
    e.target.closest("input,textarea,select,[contenteditable],dialog")
  )
    return;
  const entries = props.selected.length ? props.selected : entry ? [entry] : [];
  const target = entries.length === 1 ? entries[0] : undefined;
  if (entries.some((r) => r.kind !== "file" && r.kind !== "dir")) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === "v" && clip.value) paste();
  else if (mod && e.key.toLowerCase() === "c" && canCopy && entries.length)
    store("copy", entries);
  else if (mod && e.key.toLowerCase() === "x" && canMove && entries.length)
    store("move", entries);
  else if (e.key === "F2" && canMove && target) start("rename", [target]);
  else if (e.key === "Delete" && allow("delete") && entries.length)
    start("trash", entries);
  else if (e.key === "Enter" && target && !e.target.closest("button"))
    emit("open", target);
  else return;
  e.preventDefault();
}
defineExpose({ task, start, show, key, context });
onBeforeUnmount(() => menu.value?.close());
</script>
<template>
  <div v-if="enabled" class="file-tools" :class="{ picked: selected.length }">
    <template v-if="!selected.length">
      <button v-if="allow('write')" @click="start('create')">
        ＋ 新建文件
      </button>
      <button v-if="allow('write')" @click="start('mkdir')">新建目录</button>
      <button v-if="allow('backup')" @click="show()">历史版本</button>
      <button v-if="allow('restore')" @click="show(true)">回收站</button>
    </template>
    <template v-else>
      <button v-if="canCopy" @click="store('copy')">复制</button>
      <button v-if="canMove" @click="store('move')">剪切</button>
      <button v-if="allow('permissions')" @click="start('chmod')">
        修改权限
      </button>
      <button v-if="allow('permissions')" @click="start('chgrp')">
        修改所属组
      </button>
      <button v-if="allow('backup')" @click="start('backup')">创建备份</button>
      <button @click="paths()">复制路径</button>
      <button v-if="allow('delete')" class="red" @click="start('trash')">
        移至回收站
      </button>
    </template>
    <div v-if="clip" class="clip">
      <button @click="paste">
        粘贴 {{ clip.items.length }} 项 ·
        {{ clip.op === "move" ? "移动" : "复制" }}</button
      ><button @click="clip = undefined" aria-label="清除剪贴板">×</button>
    </div>
  </div>
  <dialog
    ref="menu"
    class="file-menu"
    :style="point"
    aria-label="更多操作"
    @click="menu?.close()"
  >
    <template v-if="row">
      <strong
        ><bdi>{{ row.name }}</bdi></strong
      >
      <template v-if="usable">
        <button
          v-if="row.kind === 'file' && allow('preview', 'write')"
          :disabled="imageName(row.name) || row.size > 524288"
          title="限 512 KiB 以内 UTF-8 文本"
          @click="emit('edit', row)"
        >
          编辑文件
        </button>
        <button
          v-if="row.kind === 'file' && allow('download')"
          @click="emit('download', row)"
        >
          下载
        </button>
        <button v-if="canMove" @click="start('rename', [row])">重命名</button>
        <button v-if="canCopy" @click="start('copy', [row])">复制到…</button>
        <button v-if="canMove" @click="start('move', [row])">移动到…</button>
        <button v-if="allow('permissions')" @click="start('chmod', [row])">
          修改权限
        </button>
        <button v-if="allow('permissions')" @click="start('chgrp', [row])">
          修改所属组
        </button>
        <button v-if="allow('backup')" @click="start('backup', [row])">
          创建备份
        </button>
        <button v-if="allow('backup')" @click="show(false, row)">
          历史版本
        </button>
      </template>
      <button @click="paths([row])">复制路径</button>
      <button @click="emit('inspect', row)">属性</button>
      <button
        v-if="usable && allow('delete')"
        class="red"
        @click="start('trash', [row])"
      >
        移至回收站
      </button>
    </template>
    <template v-else>
      <button v-if="allow('write')" @click="start('create')">新建文件</button
      ><button v-if="allow('write')" @click="start('mkdir')">新建目录</button>
      <button v-if="clip" @click="paste">粘贴</button
      ><button @click="emit('changed')">刷新</button>
    </template>
  </dialog>
  <FileOperation
    v-if="action"
    :c="c"
    v-bind="action"
    :folder="folder"
    @close="finish"
  />
  <FileHistory
    v-else-if="history"
    v-bind="history"
    :c="c"
    @operate="task"
    @close="history = undefined"
  />
</template>
<style scoped>
.file-tools,
.clip {
  display: flex;
  gap: 4px;
  align-items: center;
  flex-wrap: wrap;
}
.file-tools {
  border-bottom: 1px solid var(--border);
  padding: 7px 14px;
}
.file-tools button,
.file-menu button {
  min-height: 30px;
  border: 0;
  background: none;
  color: #146658;
  text-align: left;
  font-size: 13px;
  padding: 5px 9px;
  border-radius: 6px;
  white-space: nowrap;
}
button:not(:disabled):hover,
.clip {
  background: #e6f4f2;
  border-radius: 6px;
}
button.red {
  color: #ac4129;
}
.file-menu {
  margin: 0;
  padding: 6px;
  border-radius: 11px;
  border: 1px solid var(--border);
  color: var(--navy);
  width: 190px;
  max-height: calc(100dvh - 16px);
  box-shadow: 0 8px 30px #23374c29;
}
.file-menu::backdrop {
  background: transparent;
}
.file-menu strong {
  display: block;
  font-size: 12px;
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
  padding: 8px 9px;
  border-bottom: 1px solid var(--border);
}
.file-menu button {
  display: block;
  color: var(--navy);
  width: 100%;
}
.file-menu button.red {
  color: #ac4129;
}
@media (max-width: 720px) {
  .file-tools {
    padding: 6px;
  }
  .file-tools button,
  .file-menu button {
    min-height: 38px;
  }
  .file-tools.picked {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    z-index: 12;
    background: white;
    box-shadow: 0 -4px 18px #182c431a;
    padding-bottom: max(8px, env(safe-area-inset-bottom));
  }
}
</style>
