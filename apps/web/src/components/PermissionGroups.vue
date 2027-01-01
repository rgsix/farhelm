<script setup lang="ts">
import { computed, ref } from "vue";
import type { Permission } from "../api/types";
type Option = { id: Permission; label: string; description: string };
const props = defineProps<{ options: Option[]; selected: Permission[] }>();
const names: Record<string, string> = {
  devices: "设备与指标",
  metrics: "设备与指标",
  files: "文件",
  tasks: "命令与操作台",
  scripts: "命令与操作台",
  docker: "Docker",
  services: "服务与日志",
  logs: "服务与日志",
  processes: "进程",
  terminal: "终端与连接",
  recordings: "录制和审计",
  audit: "录制和审计",
  network: "网络与健康",
  health: "网络与健康",
  alerts: "告警",
};
const text = ref("");
const only = ref(false);
const groups = computed(() => {
  const result = new Map<string, Option[]>();
  for (const item of props.options) {
    if (only.value && !props.selected.includes(item.id)) continue;
    const name = names[item.id.split(".")[0]!] ?? "其他";
    if (
      !(name + item.id + item.label + item.description)
        .toLowerCase()
        .includes(text.value.trim().toLowerCase())
    )
      continue;
    if (!result.has(name)) result.set(name, []);
    result.get(name)!.push(item);
  }
  return [...result];
});
</script>
<template>
  <div class="permission-filters">
    <input
      type="search"
      aria-label="搜索权限"
      v-model="text"
      placeholder="搜索权限、说明或代码"
    />
    <button
      class="button secondary small"
      type="button"
      :aria-pressed="only"
      @click="only = !only"
    >
      {{ only ? "显示全部" : "只看已选" }} ({{ selected.length }})
    </button>
  </div>
  <p v-if="!groups.length" class="muted">没有匹配的权限</p>
  <div class="permission-block" v-for="[name, rows] in groups" :key="name">
    <strong>{{ name }}</strong>
    <div class="permission-grid">
      <slot v-for="item in rows" :key="item.id" :item="item" />
    </div>
  </div>
</template>
<style scoped>
.permission-filters {
  display: flex;
  gap: 8px;
  align-items: center;
}
.permission-filters input {
  min-width: 0;
  margin: 0;
  flex: 1;
}
.permission-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(242px, 100%), 1fr));
  gap: 10px 14px;
  margin-top: 8px;
}
.permission-block {
  border-top: 1px solid var(--border);
  padding-top: 10px;
  font-size: var(--text-sm);
}
</style>
