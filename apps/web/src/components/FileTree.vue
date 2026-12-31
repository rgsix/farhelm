<script setup lang="ts">
import { ref, computed } from "vue";
import { join, post, type Listing, type Location } from "../files";
const props = defineProps<{
  device: string;
  loc: Location;
  selected?: Location;
  label: string;
  depth: number;
}>();
const emit = defineEmits<{ open: [loc: Location] }>();
const open = ref(false),
  status = ref(""),
  dirs = ref<string[]>([]);
const active = computed(
  () =>
    props.selected?.root_id === props.loc.root_id &&
    props.selected?.path === props.loc.path,
);
let seq = 0;
async function toggle() {
  open.value = !open.value;
  const n = ++seq;
  if (!open.value) return;
  status.value = "读取中…";
  dirs.value = [];
  try {
    const list = await post<Listing>(props.device, "list", props.loc);
    if (n !== seq) return;
    dirs.value = list.entries
      .filter((r) => r.kind === "dir")
      .map((r) => r.name);
    status.value =
      list.partial || list.total > list.entries.length
        ? "完整列表请打开目录"
        : !dirs.value.length
          ? "没有可见子目录"
          : "";
  } catch {
    if (n === seq) status.value = "目录不可访问";
  }
}
</script>
<template>
  <div
    class="node"
    :class="{ active }"
    :style="{ paddingLeft: Math.min(depth, 5) * 10 + 'px' }"
  >
    <button
      v-if="depth < 12"
      :aria-expanded="open"
      :aria-label="'展开 ' + label"
      @click="toggle"
    >
      {{ open ? "⌄" : "›" }}</button
    ><button :title="label" @click="emit('open', loc)">{{ label }}</button>
  </div>
  <template v-if="open"
    ><FileTree
      v-for="name in dirs"
      :key="name"
      :selected="selected"
      :device="device"
      :loc="{ root_id: loc.root_id, path: join(loc.path, name) }"
      :depth="depth + 1"
      :label="name"
      @open="emit('open', $event)"
    /><small v-if="status">{{ status }}</small></template
  >
</template>
<style scoped>
.node {
  display: flex;
  align-items: center;
  border-radius: 7px;
  margin: 2px 0;
  color: var(--text-secondary);
}
.node:hover {
  background: var(--surface-hover);
}
.node.active {
  background: var(--accent-soft);
  color: var(--accent-hover);
  font-weight: 600;
}
button {
  min-width: 0;
  padding: 8px 5px;
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
  border: 0;
  background: none;
  color: inherit;
  text-align: left;
  flex: 1;
}
button[aria-expanded] {
  width: 26px;
  flex: none;
  text-align: center;
  font: 20px/1 sans-serif;
}
small {
  margin-left: 22px;
  color: var(--text-muted);
}
</style>
