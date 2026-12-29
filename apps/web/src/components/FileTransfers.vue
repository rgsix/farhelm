<script setup lang="ts">
import { computed, ref } from "vue";
import { active, jobs, cancel, phases } from "../file-queue";
import { diskBytes } from "../disk";
import type { Folder } from "../files";
const props = defineProps<{ device: string; roots: Folder[] }>();
const entries = computed(() =>
  jobs
    .filter(
      (j) =>
        j.device === props.device &&
        props.roots.some(
          (r) =>
            r.id === j.loc.root_id &&
            r.revision === j.revision &&
            r.actions.includes(j.direction),
        ),
    )
    .reverse(),
);
const running = computed(() => entries.value.filter(active).length);
const expanded = ref(true);
function clear() {
  for (const j of entries.value)
    if (!active(j)) jobs.splice(jobs.indexOf(j), 1);
}
</script>
<template>
  <section v-if="entries.length" aria-label="传输任务" class="queue">
    <header>
      <strong>传输任务 · {{ entries.length }}</strong
      ><span>{{ running ? "进行中 " + running : "队列已结束" }}</span>
      <button class="button secondary small" @click="clear">清理已结束</button
      ><button class="button small secondary" @click="expanded = !expanded">
        {{ expanded ? "收起" : "展开" }}
      </button>
    </header>
    <div v-if="expanded" class="rows">
      <div v-for="j in entries" :key="j.key" class="row">
        <div class="item">
          <bdi>{{ j.direction === "upload" ? "↑" : "↓" }} {{ j.name }}</bdi
          ><small>{{ diskBytes(j.size) }}</small>
        </div>
        <progress
          :value="j.phase === 'done' ? 1 : j.bytes / (j.size || 1)"
          max="1"
        />
        <span
          >{{ phases[j.phase] }}
          <template v-if="j.phase === 'active'"
            >{{ Math.floor((100 * j.bytes) / (j.size || 1)) }}% ·
            {{ diskBytes(j.speed) }}/s
            {{
              j.speed
                ? " · 剩余约 " + Math.ceil((j.size - j.bytes) / j.speed) + " 秒"
                : ""
            }}</template
          ></span
        >
        <button
          v-if="active(j)"
          :disabled="j.phase === 'committing' || j.stop"
          class="button secondary small"
          @click="cancel(j)"
        >
          {{ j.stop ? "正在取消" : "取消" }}
        </button>
        <details v-else-if="j.id">
          <summary>详情</summary>
          <small
            >{{ j.direction === "upload" ? "任务" : "传输" }} ID　{{ j.id
            }}<br v-if="j.digest" />{{ j.digest ? "SHA-256　" + j.digest : ""
            }}<template v-if="j.phase === 'done' && j.direction === 'download'"
              ><br />已校验并交给浏览器，请核对本地保存结果。</template
            ></small
          >
        </details>
        <p v-if="j.error" role="alert">{{ j.error }}</p>
      </div>
    </div>
    <small v-if="running"
      >可在当前标签页切换页面。刷新、退出或关闭标签页会中断传输。</small
    >
  </section>
</template>
<style scoped>
.queue {
  border-top: 1px solid var(--border);
  padding: 12px 16px;
}
header,
.row,
.item {
  display: flex;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
}
header span,
.item {
  flex: 1;
}
header span,
small {
  font-size: 12px;
  color: #627787;
}
.rows {
  max-height: 240px;
  overflow: auto;
}
.row {
  padding: 9px 0;
  border-bottom: 1px solid var(--border);
  font-size: 13px;
  overflow-wrap: anywhere;
}
progress {
  width: min(160px, 40%);
  accent-color: var(--teal);
}
summary {
  color: var(--teal);
  cursor: pointer;
}
details[open],
p {
  flex-basis: 100%;
  margin: 0;
}
p {
  color: #a13434;
}
@media (max-width: 700px) {
  .item {
    flex-basis: 100%;
  }
  header,
  .row {
    gap: 6px;
  }
  header span {
    flex-basis: 45%;
  }
}
</style>
