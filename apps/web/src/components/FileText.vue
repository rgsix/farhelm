<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  EditorView,
  lineNumbers,
  keymap,
  highlightActiveLine,
  highlightActiveLineGutter,
} from "@codemirror/view";
import { EditorState, Compartment, type Extension } from "@codemirror/state";
import { search, searchKeymap, openSearchPanel } from "@codemirror/search";
import {
  StreamLanguage,
  syntaxHighlighting,
  defaultHighlightStyle,
} from "@codemirror/language";
import { copyText } from "../clipboard";
const props = defineProps<{ name: string; text: string }>();
const el = ref<HTMLDivElement>(),
  wrapped = ref(true),
  status = ref("");
const wrap = new Compartment(),
  lang = new Compartment();
let editor: EditorView | undefined;
async function language(name: string): Promise<Extension> {
  const ext = name.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "vue":
    case "js":
    case "ts":
    case "mjs":
      return (await import("@codemirror/lang-javascript")).javascript({
        typescript: ext === "ts",
      });
    case "json":
      return (await import("@codemirror/lang-json")).json();
    case "yml":
    case "yaml":
      return (await import("@codemirror/lang-yaml")).yaml();
    case "py":
      return (await import("@codemirror/lang-python")).python();
    case "xml":
      return (await import("@codemirror/lang-xml")).xml();
    case "sql":
      return (await import("@codemirror/lang-sql")).sql();
    case "md":
      return (await import("@codemirror/lang-markdown")).markdown();
    case "sh":
    case "bash":
      return StreamLanguage.define(
        (await import("@codemirror/legacy-modes/mode/shell")).shell,
      );
    case "conf":
      return StreamLanguage.define(
        (await import("@codemirror/legacy-modes/mode/nginx")).nginx,
      );
    case "toml":
      return StreamLanguage.define(
        (await import("@codemirror/legacy-modes/mode/toml")).toml,
      );
    case "ini":
    case "properties":
      return StreamLanguage.define(
        (await import("@codemirror/legacy-modes/mode/properties")).properties,
      );
    default:
      return [];
  }
}
function openSearch() {
  if (editor) openSearchPanel(editor);
}
async function copy() {
  if (!editor) return;
  const { from, to } = editor.state.selection.main;
  if (from === to) {
    status.value = "请先选择内容";
    return;
  }
  try {
    await copyText(editor.state.sliceDoc(from, to));
    status.value = "已复制选区";
  } catch {
    status.value = "请使用系统复制";
  }
}
onMounted(async () => {
  if (!el.value) return;
  editor = new EditorView({
    parent: el.value,
    doc: props.text,
    extensions: [
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      EditorView.contentAttributes.of({
        tabindex: "0",
        "aria-label": "文件正文",
      }),
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      search({ top: true }),
      keymap.of(searchKeymap),
      EditorState.phrases.of({
        Find: "查找",
        next: "下一个",
        previous: "上一个",
        all: "全部",
        "match case": "区分大小写",
        regexp: "正则",
        "by word": "全词",
        close: "关闭",
      }),
      syntaxHighlighting(defaultHighlightStyle),
      lang.of([]),
      wrap.of(EditorView.lineWrapping),
      EditorView.theme({
        "&": { height: "100%", fontSize: "13px" },
        ".cm-scroller": { overflow: "auto", lineHeight: "1.75" },
        ".cm-gutters": { background: "#f5f8fa", color: "#748798" },
        ".cm-search input": { width: "auto" },
      }),
    ],
  });
  const ext = await language(props.name).catch(() => []);
  editor?.dispatch({ effects: lang.reconfigure(ext) });
});
watch(wrapped, (value) =>
  editor?.dispatch({
    effects: wrap.reconfigure(value ? EditorView.lineWrapping : []),
  }),
);
onBeforeUnmount(() => {
  editor?.destroy();
  editor = undefined;
});
</script>
<template>
  <div class="code-tools">
    <button class="button small secondary" @click="openSearch">搜索内容</button
    ><button class="button small secondary" @click="copy">复制选区</button
    ><label><input type="checkbox" v-model="wrapped" /> 自动换行</label
    ><small role="status">{{ status }}</small>
  </div>
  <div class="code-body" ref="el"></div>
</template>
<style scoped>
.code-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 10px 16px;
  color: #486070;
}
.code-tools input {
  width: auto;
  accent-color: var(--teal);
}
.code-body {
  min-height: 0;
  flex: 1;
  border-block: 1px solid var(--border);
  overflow: hidden;
}
</style>
