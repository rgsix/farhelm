<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, watch } from "vue";
import { EditorView, lineNumbers } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { Chunk, MergeView, unifiedMergeView } from "@codemirror/merge";
const props = defineProps<{
  before: string;
  after: string;
  left: string;
  right: string;
}>();
const host = ref<HTMLElement>(),
  minus = ref(0),
  plus = ref(0);
let view: MergeView | EditorView | undefined;
let media: MediaQueryList;
function show() {
  if (!host.value) return;
  view?.destroy();
  const extensions = [
    EditorView.lineWrapping,
    EditorView.editable.of(false),
    EditorState.readOnly.of(true),
    lineNumbers(),
  ];
  const a = EditorState.create({ doc: props.before, extensions }),
    b = EditorState.create({ doc: props.after, extensions });
  const diffConfig = { scanLimit: 500, timeout: 300 };
  const options = { parent: host.value, diffConfig };
  let chunks: readonly Chunk[];
  if (media.matches) {
    chunks = Chunk.build(a.doc, b.doc, diffConfig);
    view = new EditorView({
      ...options,
      doc: b.doc,
      extensions: [
        ...extensions,
        unifiedMergeView({ original: a.doc, mergeControls: false, diffConfig }),
      ],
    });
  } else {
    view = new MergeView({
      ...options,
      a: { doc: a.doc, extensions },
      b: { doc: b.doc, extensions },
    });
    chunks = view.chunks;
  }
  minus.value = plus.value = 0;
  function count(s: EditorState, start: number, end: number) {
    return end <= start
      ? 0
      : s.doc.lineAt(Math.min(end - 1, s.doc.length)).number -
          s.doc.lineAt(start).number +
          1;
  }
  for (const chunk of chunks) {
    minus.value += count(a, chunk.fromA, chunk.toA);
    plus.value += count(b, chunk.fromB, chunk.toB);
  }
}
onMounted(() => {
  media = matchMedia("(max-width: 720px)");
  media.addEventListener("change", show);
  show();
});
watch(() => [props.before, props.after], show);
onBeforeUnmount(() => {
  media.removeEventListener("change", show);
  view?.destroy();
});
</script>
<template>
  <div class="diff-head">
    <span>−{{ minus }} 行 · {{ left }}</span
    ><span>+{{ plus }} 行 · {{ right }}</span>
  </div>
  <div ref="host" class="diff-view"></div>
</template>
<style scoped>
.diff-head {
  display: grid;
  grid-template-columns: 1fr 1fr;
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.diff-head span {
  color: #933929;
  background: #fff3ef;
  padding: 8px 14px;
}
.diff-head span + span {
  color: #06675f;
  background: #e5f6ee;
}
.diff-view {
  overflow: auto;
  flex: 1;
  min-height: 144px;
  background: #fff;
}
.diff-view :deep(.cm-mergeViewEditor:first-child) {
  border-right: 1px solid var(--border);
}
.diff-view :deep(.cm-content) {
  font-family: ui-monospace, monospace;
}
</style>
