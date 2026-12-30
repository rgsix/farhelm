<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick } from "vue";
import { api, ApiError } from "../api/client";
import { copyText } from "../clipboard";
import { formatTime } from "../model";
const props = defineProps<{ target: string; ssh: boolean }>();
type Entry = {
  id: string;
  at: number;
  priority: number;
  pid: number | null;
  text: string;
  truncated: boolean;
};
type Page = {
  entries: Entry[];
  more: boolean;
  previous: string | null;
  next: string | null;
};
const levels = ["紧急", "警报", "严重", "错误", "警告", "通知", "信息", "调试"];
const ranges = {
  "5m": "最近 5 分钟",
  "15m": "最近 15 分钟",
  "1h": "最近 1 小时",
  "6h": "最近 6 小时",
  "24h": "最近 24 小时",
  boot: "本次开机 · 最多 24 小时",
  instance: "本次启动 · 最多 24 小时",
  custom: "自定义时间",
};
const range = ref("15m"),
  from = ref(""),
  to = ref(""),
  priority = ref(7),
  exact = ref(-1),
  entries = ref<Entry[]>([]),
  previous = ref<string | null>(null),
  next = ref<string | null>(null),
  selected = ref<string[]>([]),
  keyword = ref(""),
  wrap = ref(true),
  full = ref(false),
  following = ref(false),
  busy = ref(false),
  error = ref(""),
  notice = ref(""),
  pane = ref<HTMLElement>(),
  unseen = ref(0);
const visible = computed(() =>
  entries.value.filter(
    (e) =>
      (exact.value < 0 || e.priority === exact.value) &&
      (!keyword.value ||
        e.text.toLowerCase().includes(keyword.value.toLowerCase())),
  ),
);
const parts = (s: string) => {
  const word = keyword.value;
  if (!word) return [s];
  const lower = s.toLowerCase(),
    k = word.toLowerCase(),
    out: string[] = [];
  let at = 0,
    i = 0;
  while ((i = lower.indexOf(k, at)) >= 0 && out.length < 100) {
    out.push(s.slice(at, i), s.slice(i, i + word.length));
    at = i + word.length;
  }
  out.push(s.slice(at));
  return out;
};
let generation = 0,
  timer = 0,
  until = 0,
  pinned = true,
  disposed = false;
function pause() {
  following.value = false;
  window.clearTimeout(timer);
}
function reset() {
  generation++;
  pause();
  entries.value = [];
  selected.value = [];
  unseen.value = 0;
  next.value = previous.value = null;
  error.value = notice.value = "";
  busy.value = false;
  pinned = true;
}
function bottom() {
  const el = pane.value;
  if (el) el.scrollTop = el.scrollHeight;
  pinned = true;
  unseen.value = 0;
}
function scroll() {
  const el = pane.value;
  if (el) {
    pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (pinned) unseen.value = 0;
  }
}
function schedule() {
  if (following.value && !disposed && !document.hidden) {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => load("follow"), 2000);
  }
}
function toggle() {
  if (following.value) {
    pause();
    return;
  }
  until = Date.now() + 900000;
  following.value = true;
  notice.value = "";
  void load("follow");
}
async function load(mode: "initial" | "older" | "follow" = "initial") {
  if (busy.value || disposed) return;
  if (mode === "initial") reset();
  if (mode === "follow" && Date.now() >= until) {
    pause();
    notice.value = "已跟踪 15 分钟，请确认是否继续。";
    return;
  }
  const rev = generation;
  const params = new URLSearchParams();
  if (mode === "initial") {
    params.set("range", range.value);
    params.set("priority", String(priority.value));
    if (range.value === "custom") {
      const a = Date.parse(from.value),
        b = Date.parse(to.value);
      if (!a || !b || a >= b || b - a > 86400000 || b > Date.now()) {
        error.value = "请选择不超过 24 小时的历史区间。";
        return;
      }
      params.set("from", String(a));
      params.set("to", String(b));
    }
  } else {
    const cursor = mode === "older" ? previous.value : next.value;
    if (!cursor) return;
    params.set("cursor", cursor);
  }
  busy.value = true;
  error.value = "";
  try {
    const page = await api.request<Page>(props.target + "/logs?" + params, {
      timeoutMs: 20000,
    });
    if (rev !== generation) return;
    const before = pane.value?.scrollHeight ?? 0,
      seen = new Set(entries.value.map((e) => e.id));
    const delta = page.entries.filter((e) => !seen.has(e.id));
    let list =
      mode === "older"
        ? [...delta, ...entries.value]
        : [...entries.value, ...delta];
    const encoder = new TextEncoder();
    let size = list.reduce((n, e) => n + encoder.encode(e.text).length, 0);
    const trimmed = size > 4 * 1024 * 1024 || list.length > 2000;
    while (size > 4 * 1024 * 1024 || list.length > 2000) {
      const removed = mode === "older" ? list.pop() : list.shift();
      if (!removed) break;
      size -= encoder.encode(removed.text).length;
    }
    if (trimmed) {
      notice.value = "已达浏览器缓存上限，部分日志已移出，请按时间重新查询。";
      if (mode === "older") {
        pause();
        next.value = null;
      } else previous.value = null;
    }
    if (mode !== "follow") previous.value = page.previous;
    if (mode !== "older") next.value = page.next;
    if (props.ssh && page.more)
      notice.value = "仅显示 SSH 采集的最近部分日志。";
    entries.value = list;
    selected.value = selected.value.filter((id) =>
      list.some((e) => e.id === id),
    );
    if (mode === "follow" && !pinned) unseen.value += delta.length;
    await nextTick();
    if (mode === "older" && pane.value)
      pane.value.scrollTop += pane.value.scrollHeight - before;
    else if (pinned) bottom();
  } catch (e) {
    if (rev !== generation) return;
    pause();
    if (e instanceof ApiError && [401, 403, 409].includes(e.status)) reset();
    error.value = (e as Error).message;
  } finally {
    if (rev === generation) {
      busy.value = false;
      schedule();
    }
  }
}
async function copy(rows: Entry[]) {
  try {
    await copyText(
      rows
        .map(
          (e) => formatTime(e.at) + " [" + levels[e.priority] + "] " + e.text,
        )
        .join("\n"),
    );
    notice.value = "已复制 " + rows.length + " 条日志";
  } catch {
    error.value = "复制失败，请手动选择正文。";
  }
}
function visibility() {
  if (document.hidden) window.clearTimeout(timer);
  else schedule();
}
function escape(e: KeyboardEvent) {
  if (e.key === "Escape") full.value = false;
}
onMounted(() => {
  document.addEventListener("visibilitychange", visibility);
  document.addEventListener("keydown", escape);
  void load();
});
onBeforeUnmount(() => {
  disposed = true;
  reset();
  document.removeEventListener("visibilitychange", visibility);
  document.removeEventListener("keydown", escape);
});
</script>
<template>
  <Teleport to="body" :disabled="!full">
    <section class="journal" :class="{ full }" aria-label="服务日志">
      <div class="controls">
        <select
          aria-label="日志时间范围"
          v-model="range"
          :disabled="ssh"
          @change="reset"
        >
          <option v-for="(label, key) in ranges" :key="key" :value="key">
            {{ label }}
          </option>
        </select>
        <select
          aria-label="日志最高优先级范围"
          v-model="priority"
          @change="reset"
        >
          <option :value="7">所有级别</option>
          <option :value="4">警告及以上</option>
          <option :value="3">错误及以上</option>
        </select>
        <template v-if="range === 'custom'"
          ><input
            aria-label="日志开始时间"
            type="datetime-local"
            v-model="from"
            @change="reset" /><input
            aria-label="日志结束时间"
            type="datetime-local"
            v-model="to"
            @change="reset"
        /></template>
        <button class="button secondary small" :disabled="busy" @click="load()">
          查询日志
        </button>
        <button
          class="text-button"
          v-if="!ssh && range !== 'custom'"
          :disabled="!next || (busy && !following)"
          @click="toggle"
        >
          {{ following ? "暂停跟踪" : "实时跟踪" }}
        </button>
        <button class="text-button" @click="full = !full">
          {{ full ? "退出全屏" : "全屏" }}
        </button>
      </div>
      <div class="controls">
        <input
          type="search"
          maxlength="128"
          aria-label="搜索已加载日志"
          placeholder="搜索已加载日志"
          v-model="keyword"
        />
        <select v-model="exact" aria-label="精确日志级别">
          <option :value="-1">不限级别</option>
          <option v-for="(level, i) in levels" :key="i" :value="i">
            {{ i }} · {{ level }}
          </option>
        </select>
        <label><input type="checkbox" v-model="wrap" />换行</label>
        <button
          class="text-button"
          :disabled="!selected.length"
          @click="copy(entries.filter((e) => selected.includes(e.id)))"
        >
          复制选中 ({{ selected.length }})
        </button>
      </div>
      <p class="muted">
        已显示 {{ visible.length }} / {{ entries.length }} 条 ·
        自动脱敏可能遗漏敏感内容
      </p>
      <p v-if="error" class="notice warning" role="alert">{{ error }}</p>
      <p v-if="notice" role="status">{{ notice }}</p>
      <button
        v-if="previous"
        :disabled="busy"
        class="text-button"
        @click="load('older')"
      >
        加载更早日志
      </button>
      <div ref="pane" class="logbody" :class="{ wrap }" @scroll="scroll">
        <p v-if="!visible.length">
          {{ busy ? "正在查询…" : "暂无匹配的日志" }}
        </p>
        <div class="record" v-for="e in visible" :key="e.id">
          <div
            class="info"
            :class="{ high: e.priority <= 3, warn: e.priority === 4 }"
          >
            <input
              type="checkbox"
              :aria-label="'选择 ' + formatTime(e.at)"
              v-model="selected"
              :value="e.id"
            />{{ formatTime(e.at) }} · {{ levels[e.priority] }} · PID
            {{ e.pid ?? "—" }} <button @click="copy([e])">复制</button>
          </div>
          <pre><template v-for="(part,i) in parts(e.text)" :key="i"><mark v-if="i%2">{{part}}</mark><template v-else>{{part}}</template></template><small v-if="e.truncated"> [已截断或隐藏]</small></pre>
        </div>
      </div>
      <button v-if="unseen" class="text-button" @click="bottom">
        新增 {{ unseen }} 条 · 回到底部
      </button>
    </section>
  </Teleport>
</template>
<style scoped>
.journal {
  display: grid;
  gap: 10px;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
  font-size: 13px;
}
.full {
  position: fixed;
  inset: 0;
  z-index: var(--z-terminal, 110);
  padding: 18px;
  background: var(--surface);
  align-content: start;
  overflow: auto;
}
.controls,
.info,
label {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.controls input,
.controls select,
.info input {
  width: auto;
  margin: 0;
  font-size: 13px;
  max-width: 100%;
}
.controls input[type="search"] {
  flex: 1;
  min-width: 120px;
}
.logbody {
  background: var(--surface-terminal);
  border-radius: var(--radius-sm);
  padding: 0 12px;
  overflow: auto;
  max-height: 54vh;
  min-height: 120px;
  color: #e2e8f0;
  overscroll-behavior: contain;
}
.full .logbody {
  max-height: calc(100dvh - 215px);
}
.record {
  padding: 10px 0;
  border-top: 1px solid #334558;
}
.info {
  color: #97cbdc;
  font-size: 12px;
}
.info button {
  color: inherit;
  background: none;
  border: none;
  margin-left: auto;
  cursor: pointer;
}
.high {
  color: #ff988e;
}
.warn {
  color: #f7cb81;
}
pre {
  font:
    12px/1.6 ui-monospace,
    monospace;
  margin: 6px 0 0;
}
.wrap pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
p {
  margin: 5px 0;
}
</style>
