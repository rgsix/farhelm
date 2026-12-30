<script setup lang="ts">
import { computed } from "vue";
import { Chunk } from "@codemirror/merge";
import { Text } from "@codemirror/state";

const props = defineProps<{ current: string; target: string }>();
const groups = computed(() => {
  const a = Text.of(props.current.split(/\r?\n/)),
    b = Text.of(props.target.split(/\r?\n/));
  const result: { kind: string; content: string }[] = [];
  function append(
    doc: Text,
    from: number,
    to: number,
    kind: string,
    marker: string,
  ) {
    if (from >= to) return;
    const lines = doc.sliceString(from, to).replace(/\n$/, "");
    result.push({ kind, content: lines.replace(/^/gm, marker + " ") });
  }
  let pos = 0;
  for (const chunk of Chunk.build(a, b, { scanLimit: 500, timeout: 300 })) {
    append(a, pos, chunk.fromA, "same", " ");
    append(a, chunk.fromA, chunk.toA, "removed", "−");
    append(b, chunk.fromB, chunk.toB, "added", "+");
    pos = chunk.toA;
  }
  append(a, pos, a.length, "same", " ");
  return result;
});
</script>
<template>
  <pre
    class="diff"
    aria-label="Compose YAML 差异"
  ><span v-for="(part,i) in groups" :key="i" :class="part.kind">{{part.content}}</span></pre>
</template>
<style scoped>
.diff {
  font: var(--text-sm)/1.65 var(--font-mono);
  font-variant-numeric: tabular-nums;
  max-height: 42vh;
  overflow: auto;
  margin: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-code);
}
span {
  display: block;
  min-width: 100%;
  width: max-content;
  padding-inline: 12px;
}
.removed {
  background: var(--danger-bg);
  color: var(--danger-fg);
}
.added {
  background: var(--ok-bg);
  color: var(--ok-fg);
}
</style>
