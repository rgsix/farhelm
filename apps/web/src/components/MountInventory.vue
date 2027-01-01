<script setup lang="ts">
import type { Period } from "../resource-history";
import { computed, defineAsyncComponent, watch } from "vue";
import { formatTime } from "../model";
import { diskBytes } from "../disk";
import { useInventory, type Resource } from "../composables/useInventory";
const ResourceHistory = defineAsyncComponent(
  () => import("./ResourceHistory.vue"),
);
const mountPeriod = defineModel<Period>({ required: true });
const props = defineProps<{
  files?: boolean;
  initial?: string;
  device: string;
  checked?: number | null;
}>();
const emit = defineEmits<{
  mount: [id: string, source?: string];
  files: [path: string];
  short: [value: boolean];
}>();
type Mount = Resource & {
  source: string;
  fs: string;
  readonly: boolean | null;
  shared: boolean;
  total_bytes: number;
  used_bytes: number;
  available_bytes: number;
  used_percent: number;
  inode_total: number | null;
  inode_used: number | null;
  inode_free: number | null;
  inode_percent: number | null;
};
const { inventory, error, selected, current, historic } = useInventory<Mount>(
  props.device,
  "mounts",
  () => props.checked,
  props.initial,
);
watch(inventory, (v) => emit("short", !!v?.supports_short));
const volumes = computed(() => {
  const groups = new Map<string, Mount[]>();
  for (const item of inventory.value?.items ?? []) {
    const key = item.shared ? JSON.stringify([item.fs, item.source]) : item.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  return Array.from(groups, ([key, paths]) => ({
    key,
    paths,
    item: paths.find((p) => p.id === selected.value) ?? paths[0]!,
  }));
});
watch([selected, current], ([id, mount]) => emit("mount", id, mount?.source));
function risk(item: Mount) {
  const high = Math.max(item.inode_percent ?? 0, item.used_percent);
  return high >= 95 ? "严重" : high >= 90 ? "警告" : high >= 85 ? "注意" : "";
}
</script>
<template>
  <section class="panel volumes" aria-label="文件系统明细">
    <h3>挂载点与 inode</h3>
    <p v-if="error" class="notice warning" role="alert">{{ error }}</p>
    <template v-if="inventory">
      <p v-if="inventory.checked_at" class="muted">
        {{
          inventory.source === "agent"
            ? "Agent"
            : inventory.source === "ssh"
              ? "SSH"
              : "汇总"
        }}
        · {{ formatTime(inventory.checked_at) }}
        {{ inventory.stale ? "· 已过期" : "" }}
      </p>
      <p class="field-hint">
        按设备当前挂载命名空间统计。共享容量只计入汇总一次，普通用户可用空间已扣除保留块。
      </p>
      <p v-if="inventory.truncated" class="notice warning">
        部分挂载点受限、无法匹配或已截断。
      </p>
      <p v-if="!inventory.items.length" class="notice neutral">
        暂无挂载点明细。支持明细的 Agent 或 Linux SSH
        设备可通过「刷新磁盘」重新采集。
      </p>
      <div class="volumes-grid">
        <div v-for="{ key, item, paths } in volumes" :key="key">
          <button
            class="capacity"
            :aria-pressed="selected === item.id"
            @click="selected = item.id"
          >
            <strong
              >{{ item.name }}
              <span :class="{ severe: risk(item) === '严重' }">{{
                risk(item)
              }}</span></strong
            >
            <small
              >{{ item.source }} · {{ item.fs }} ·
              {{
                item.readonly == null
                  ? "读写未知"
                  : item.readonly
                    ? "只读"
                    : "可写"
              }}
              {{ item.shared ? "· 共享容量" : "" }}</small
            >
            <div>
              容量 {{ item.used_percent.toFixed(1) }}% ·
              {{ diskBytes(item.used_bytes) }} /
              {{ diskBytes(item.total_bytes) }}
            </div>
            <meter
              :value="item.used_percent"
              max="100"
              high="85"
              optimum="0"
              aria-label="容量使用率"
            />
            <small>普通用户可用 {{ diskBytes(item.available_bytes) }}</small>
            <div v-if="item.inode_percent != null">
              inode {{ item.inode_percent.toFixed(1) }}% ·
              {{ item.inode_used?.toLocaleString() }} /
              {{ item.inode_total?.toLocaleString() }}
              <meter
                :value="item.inode_percent"
                max="100"
                high="85"
                optimum="0"
                aria-label="inode 使用率"
              />
              <small>剩余 {{ item.inode_free?.toLocaleString() }}</small>
            </div>
            <div v-else>inode 未知</div>
          </button>
          <details v-if="paths.length > 1">
            <summary>{{ paths.length }} 个挂载点共享容量</summary>
            <button
              v-for="path in paths"
              :key="path.id"
              :aria-pressed="selected === path.id"
              @click="selected = path.id"
            >
              {{ path.name }} ·
              {{
                path.readonly == null
                  ? "读写未知"
                  : path.readonly
                    ? "只读"
                    : "可写"
              }}
            </button>
          </details>
        </div>
      </div>
      <label v-if="inventory.removed.length"
        >历史挂载点<select v-model="selected">
          <option
            v-for="item in inventory.items"
            :key="item.id"
            :value="item.id"
          >
            {{ item.name }}
          </option>
          <option
            v-for="item in inventory.removed"
            :key="item.id"
            :value="item.id"
          >
            {{ item.name }} · 上次 {{ formatTime(item.checked_at) }}
          </option>
        </select></label
      >
      <p v-if="selected">
        查看趋势 · {{ current?.name ?? historic?.name }}
        <button
          v-if="files && current"
          class="button small secondary"
          @click="emit('files', current.name)"
        >
          浏览授权目录
        </button>
        {{ historic ? "（不在当前快照中）" : "" }}
      </p>
    </template>
  </section>
  <ResourceHistory
    v-if="selected"
    :key="selected"
    kind="mounts"
    :device="device"
    :resource="selected"
    v-model="mountPeriod"
  />
</template>
<style scoped>
.volumes {
  padding: 20px;
  display: grid;
  gap: 12px;
  grid-template-columns: minmax(0, 1fr);
  overflow-wrap: anywhere;
}
.volumes-grid {
  display: grid;
  gap: 10px;
  grid-template-columns: repeat(auto-fit, minmax(min(270px, 100%), 1fr));
}
summary {
  padding: 8px;
  color: var(--accent);
  cursor: pointer;
}
.volumes-grid details button {
  padding: 6px 10px;
}
.volumes-grid button {
  width: 100%;
  overflow-wrap: anywhere;
  min-width: 0;
  display: grid;
  gap: 6px;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: white;
  color: inherit;
  text-align: left;
}
.volumes-grid button[aria-pressed="true"] {
  border-color: var(--teal);
  background: #f0faf8;
}
small,
meter {
  display: block;
  width: 100%;
  color: #586b7a;
}
span {
  color: #a45b12;
}
.severe {
  color: #ae3022;
}
</style>
