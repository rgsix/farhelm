<script setup lang="ts">
import {
  computed,
  ref,
  watch,
  onMounted,
  onBeforeUnmount,
  nextTick,
} from "vue";
import {
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { EditorState, Compartment } from "@codemirror/state";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  undo,
  redo,
} from "@codemirror/commands";
import {
  search,
  searchKeymap,
  openSearchPanel,
  gotoLine,
} from "@codemirror/search";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentUnit,
  indentOnInput,
  syntaxHighlighting,
  defaultHighlightStyle,
} from "@codemirror/language";
import { api } from "../api/client";
import { diskBytes } from "../disk";
import { enqueue } from "../file-queue";
import { language } from "../file-language";
import {
  fileBase,
  join,
  parent,
  message,
  permission,
  type Entry,
} from "../files";
import {
  stage,
  commit,
  prepare,
  decodeText,
  encodeText,
  openText,
  lookup,
  scope,
  type Context,
  type TextBase,
} from "../file-changes";
import FileDiff from "./FileDiff.vue";
const props = defineProps<{
  c: Context;
  path: string;
  entry: Entry;
  admin: boolean;
  online: boolean;
  active: boolean;
}>();
const emit = defineEmits<{
  close: [];
  minimize: [];
  dirty: [boolean];
  saved: [];
  service: [unit: string];
}>();
type Version = TextBase & {
  entry: Entry;
  format: ReturnType<typeof decodeText>;
};
const dialog = ref<HTMLDialogElement>(),
  host = ref<HTMLElement>(),
  base = ref<Version>(),
  conflict = ref<Version>();
const draft = ref(""),
  busy = ref(false),
  review = ref(false),
  original = ref(false),
  full = ref(false),
  wrap = ref(true),
  font = ref(14),
  indent = ref("  "),
  pos = ref(""),
  error = ref(""),
  note = ref(""),
  saved = ref(""),
  newName = ref(""),
  binding = ref(""),
  extra = ref<"bind" | "saveAs">();
const name = props.entry.name,
  isJson = /\.json$/i.test(name),
  yaml = /\.ya?ml$/i.test(name),
  absolute = join(props.c.root.path, props.path);
const dirty = computed(
  () => !!base.value && base.value.format.text !== draft.value,
);
watch(dirty, (v) => emit("dirty", v));
const size = computed(() => {
  try {
    return encodeText(
      draft.value,
      base.value?.format ?? { bom: false, crlf: false },
    ).size;
  } catch {
    return -1;
  }
});
const comparing = computed(() =>
  conflict.value && !original.value ? conflict.value : base.value,
);
let alive = true,
  editor: EditorView | undefined;
const wrapping = new Compartment(),
  tabs = new Compartment(),
  lock = new Compartment();
function changeReadOnly() {
  editor?.dispatch({
    effects: lock.reconfigure(
      EditorState.readOnly.of(busy.value || review.value),
    ),
  });
}
watch([busy, review], changeReadOnly);
watch(wrap, (v) =>
  editor?.dispatch({
    effects: wrapping.reconfigure(v ? EditorView.lineWrapping : []),
  }),
);
watch(indent, (v) =>
  editor?.dispatch({ effects: tabs.reconfigure(indentUnit.of(v)) }),
);
async function mount(text: string) {
  const syntax = await language(name);
  if (!alive || !host.value) return;
  editor?.destroy();
  draft.value = text;
  pos.value = "1 行 1 列";
  editor = new EditorView({
    parent: host.value,
    doc: text,
    extensions: [
      lineNumbers(),
      highlightActiveLine(),
      foldGutter(),
      bracketMatching(),
      history(),
      search({ top: true }),
      syntaxHighlighting(defaultHighlightStyle),
      syntax,
      indentOnInput(),
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            void check();
            return true;
          },
        },
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        indentWithTab,
      ]),
      wrapping.of(wrap.value ? EditorView.lineWrapping : []),
      tabs.of(indentUnit.of(indent.value)),
      lock.of(EditorState.readOnly.of(busy.value)),
      EditorView.contentAttributes.of({
        "aria-label": "编辑内容",
        spellcheck: "false",
      }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          draft.value = u.state.doc.toString();
          error.value = "";
          note.value = "";
          saved.value = "";
        }
        if (u.selectionSet || u.docChanged) {
          const at = u.state.selection.main.head,
            line = u.state.doc.lineAt(at);
          pos.value = `${line.number} 行 ${at - line.from + 1} 列`;
        }
      }),
    ],
  });
  if (props.active) editor.focus();
}
function run(cmd: (e: EditorView) => unknown) {
  if (editor) {
    editor.focus();
    cmd(editor);
  }
}
async function fetchBase(entry?: Entry): Promise<Version> {
  const e = entry ?? (await lookup(props.c, props.path));
  if (!e || e.kind !== "file")
    throw Error("文件已移动或删除，可将草稿另存为新文件");
  if (e.size > 524288) throw Error("超过 512 KiB，只支持预览");
  const result = await openText(props.c, props.path, e.version);
  return { ...result, entry: e, format: decodeText(result.content) };
}
async function reset(next: Version, keep = false) {
  base.value = next;
  binding.value = next.unit ?? "";
  conflict.value = undefined;
  review.value = false;
  original.value = false;
  extra.value = undefined;
  if (!keep) await mount(next.format.text);
  else {
    note.value = "已采用服务器最新版本作为基线，请手动合并并再次检查差异";
    editor?.focus();
  }
}
async function job(fn: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  note.value = "";
  try {
    await fn();
  } catch (e) {
    error.value = message(e);
  } finally {
    busy.value = false;
  }
}
function reload(first = false) {
  if (
    !first &&
    dirty.value &&
    !window.confirm("放弃当前草稿，重新读取服务器文件？")
  )
    return;
  void job(async () => {
    const next = await fetchBase(first ? props.entry : undefined);
    if (alive) await reset(next);
  });
}
function format() {
  try {
    const text =
      JSON.stringify(JSON.parse(draft.value), null, indent.value) +
      (draft.value.endsWith("\n") ? "\n" : "");
    if (
      !window.confirm(
        "格式化会重新序列化 JSON，可能改变大整数或重复键。请在保存前检查差异。",
      )
    )
      return;
    editor?.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: text },
    });
  } catch {
    error.value = "JSON 语法错误，无法格式化";
  }
}
async function validate() {
  if (isJson) {
    try {
      JSON.parse(draft.value);
    } catch {
      throw Error("JSON 语法错误，请检查后再保存");
    }
  }
  if (yaml) {
    const { parseAllDocuments } = await import("yaml");
    const err = parseAllDocuments(draft.value, { prettyErrors: true }).flatMap(
      (d) => d.errors,
    )[0];
    if (err)
      throw Error(
        "YAML 语法错误，位置 " + (err.linePos?.[0]?.line ?? "未知") + " 行",
      );
  }
}
function check() {
  if (!base.value || !dirty.value || !props.online || review.value) return;
  return job(async () => {
    encodeText(draft.value, base.value!.format);
    await validate();
    const latest = await fetchBase();
    if (!alive) return;
    conflict.value =
      latest.version !== base.value!.version ||
      latest.sha256 !== base.value!.sha256
        ? latest
        : undefined;
    original.value = false;
    extra.value = undefined;
    review.value = true;
  });
}
function save() {
  if (!base.value || conflict.value || !review.value || !props.online) return;
  const prev = base.value;
  void job(async () => {
    const blob = encodeText(draft.value, prev.format);
    const staged = await stage(
      props.c,
      "edit",
      blob,
      () => alive && props.online,
    );
    if (!alive) return;
    try {
      const pin = await prepare(props.c, {
        op: "edit",
        path: props.path,
        version: prev.version,
        original: prev.sha256,
        ...staged,
      });
      const task = await commit(props.c, pin, "", () => alive);
      if (!alive) return;
      saved.value = task.id;
      emit("saved");
      review.value = false;
      const next = await fetchBase();
      if (next.sha256 !== staged.digest) {
        conflict.value = next;
        review.value = true;
        throw Error("保存后主机文件又有变化，请检查差异");
      }
      if (alive) await reset(next, true);
      note.value = "已保存并备份原版本";
    } catch (e) {
      review.value = !!conflict.value;
      throw e;
    }
  });
}
function saveAs() {
  void job(async () => {
    const dest = newName.value;
    if (!dest || /[\/\\\0]/.test(dest) || dest === "." || dest === "..")
      throw Error("请输入同目录内的新文件名");
    const dir = parent(props.path);
    const file = new File([encodeText(draft.value, base.value!.format)], dest);
    if (await lookup(props.c, join(dir, dest)))
      throw Error("文件已存在，请更换名称");
    if (!alive) return;
    enqueue([
      {
        device: props.c.device,
        revision: props.c.root.revision,
        loc: { root_id: props.c.root.id, path: dir },
        name: dest,
        source: file,
        size: file.size,
      },
    ]);
    extra.value = undefined;
    note.value = "已加入传输队列。原稿继续保留，请核对上传结果。";
  });
}
function bind() {
  void job(async () => {
    const { unit } = await api.request<{ unit: string | null }>(
      fileBase(props.c.device) + "/binding",
      {
        method: "PUT",
        body: {
          v: 1,
          ...scope(props.c),
          path: props.path,
          unit: binding.value.trim() || null,
        },
      },
    );
    base.value!.unit = unit;
    extra.value = undefined;
    note.value = unit ? "已关联服务" : "已取消关联";
  });
}
function close() {
  if (!busy.value && (!dirty.value || confirm("放弃此文件未保存的修改？")))
    emit("close");
}
function visible() {
  if (!props.active) dialog.value?.close();
  else {
    dialog.value?.showModal();
    void nextTick(() => {
      editor?.requestMeasure();
      editor?.focus();
    });
  }
}
watch(() => props.active, visible);
onMounted(() => {
  visible();
  reload(true);
});
onBeforeUnmount(() => {
  alive = false;
  editor?.destroy();
  dialog.value?.close();
});
</script>
<template>
  <dialog
    class="file-modal editor"
    :class="{ full }"
    ref="dialog"
    @cancel.prevent="close"
    aria-label="文件编辑"
  >
    <header>
      <div>
        <strong>{{ c.title }}</strong> · <bdi>{{ absolute }}</bdi>
        <strong v-if="dirty" class="risk">未保存</strong>
      </div>
      <div class="buttons">
        <button class="desktop" @click="full = !full">
          {{ full ? "退出全屏" : "全屏" }}</button
        ><button @click="emit('minimize')">收起</button
        ><button :disabled="busy" aria-label="关闭编辑器" @click="close">
          ×
        </button>
      </div>
    </header>
    <div v-if="base && !review" class="bar buttons">
      <button @click="run(undo)" :disabled="busy">撤销</button
      ><button @click="run(redo)" :disabled="busy">重做</button>
      <button @click="run(openSearchPanel)">查找替换</button
      ><button @click="run(gotoLine)">跳行</button>
      <button :aria-pressed="wrap" @click="wrap = !wrap">自动换行</button>
      <select aria-label="字体大小" v-model="font">
        <option v-for="n in [12, 14, 16, 18, 20]" :value="n">{{ n }} px</option>
      </select>
      <select aria-label="缩进" v-model="indent">
        <option value="  ">2 空格</option>
        <option value="    ">4 空格</option>
        <option :value="'\t'">Tab</option>
      </select>
      <button v-if="isJson" :disabled="busy" @click="format">
        格式化 JSON
      </button>
      <button
        v-if="admin"
        :disabled="busy"
        @click="extra = extra === 'bind' ? undefined : 'bind'"
      >
        关联服务
      </button>
    </div>
    <div v-if="error || !online" class="risk pad" role="alert">
      {{ error || "设备离线，仅在当前页面保留草稿。重连后请重新检查。" }}
    </div>
    <div v-if="note || saved" class="ok pad" role="status">
      {{ note }} <small v-if="saved">任务 {{ saved }}</small>
      <button v-if="saved && base?.unit" @click="emit('service', base.unit)">
        管理 {{ base.unit }} 服务
      </button>
    </div>
    <div
      class="content"
      ref="host"
      v-show="!review"
      :style="{ fontSize: font + 'px' }"
    ></div>
    <template v-if="review && base && comparing">
      <div class="pad" v-if="!conflict">
        确认保存前请检查差异。原版本将自动备份，保留
        {{ permission(base.entry.mode) }}。不会自动重载服务。
      </div>
      <div v-else class="pad risk" role="alert">
        检测到服务器文件已变化，草稿已保留。
        <button @click="original = !original">
          {{ original ? "对比服务器最新版本" : "对比打开时的版本" }}
        </button>
      </div>
      <FileDiff
        :before="comparing.format.text"
        :after="draft"
        :left="
          (conflict && !original ? '服务器' : '原文件') +
          ' · ' +
          diskBytes(comparing.entry.size)
        "
        :right="'草稿 · ' + diskBytes(size)"
      />
    </template>
    <form class="buttons pad" v-if="extra === 'bind'" @submit.prevent="bind">
      <label
        >systemd 服务
        <input
          v-model="binding"
          placeholder="示例 nginx.service，留空解绑" /></label
      ><button :disabled="busy || !online">更新关联</button>
    </form>
    <form
      class="buttons pad"
      v-if="extra === 'saveAs'"
      @submit.prevent="saveAs"
    >
      <label>新文件名 <input v-model="newName" required /></label
      ><button :disabled="busy || !online">另存到当前目录</button>
    </form>
    <footer>
      <small v-if="base"
        >UTF-8{{ base.format.bom ? " BOM" : "" }} ·
        {{ base.format.crlf ? "CRLF" : "LF" }} · {{ pos }} ·
        {{ size < 0 ? "内容超限或包含无效字符" : size + " B" }}</small
      >
      <div class="buttons">
        <span v-if="busy">处理中…</span>
        <button
          v-if="base && c.root.actions.includes('upload')"
          :disabled="busy || !online"
          @click="extra = extra === 'saveAs' ? undefined : 'saveAs'"
        >
          另存为
        </button>
        <button
          v-if="!review || conflict"
          :disabled="busy || !online"
          @click="reload()"
        >
          重新加载
        </button>
        <button
          v-if="review"
          :disabled="busy"
          @click="
            review = false;
            conflict = undefined;
          "
        >
          返回编辑
        </button>
        <button
          v-if="review && conflict"
          class="go"
          @click="reset(conflict, true)"
        >
          保留草稿并手动合并
        </button>
        <button
          v-else-if="review"
          class="go"
          :disabled="busy || !online"
          @click="save"
        >
          确认保存
        </button>
        <button
          v-else
          class="go"
          title="Ctrl / ⌘ + S"
          :disabled="!online || busy || !dirty || size < 0"
          @click="check"
        >
          保存
        </button>
      </div>
    </footer>
  </dialog>
</template>
<style scoped src="./file-modal.css"></style>
<style scoped>
dialog.editor {
  width: min(1160px, 96vw);
  height: 90dvh;
}
dialog.full {
  border-radius: 0;
  width: 100vw;
  height: 100dvh;
}
.content {
  flex: 1;
  min-height: 100px;
  overflow: hidden;
}
.content :deep(.cm-editor) {
  height: 100%;
}
.content :deep(.cm-scroller) {
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  line-height: 1.65;
}
.content :deep(.cm-focused) {
  outline: none;
}
.bar {
  padding: 8px 16px;
  border-bottom: 1px solid var(--border);
  background: #f8fafb;
}
@media (max-width: 720px) {
  dialog.editor {
    height: 100dvh;
    width: 100vw;
    border-radius: 0;
  }
  .desktop {
    display: none;
  }
  .bar.buttons {
    flex-wrap: nowrap;
    overflow: auto;
    flex-shrink: 0;
  }
  .bar > * {
    flex: none;
  }
}
</style>
