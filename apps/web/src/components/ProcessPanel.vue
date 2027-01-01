<script setup lang="ts">
import {
  computed,
  ref,
  watch,
  onMounted,
  onBeforeUnmount,
  nextTick,
} from "vue";
import type { Device, User } from "../api/types";
import ProcessActions from "./ProcessActions.vue";
import type { ProcessOutcome } from "../processes";
import { api, ApiError } from "../api/client";
import { diskBytes, diskPercent } from "../disk";
import { formatTime, hasPermission } from "../model";
import { copyText } from "../clipboard";
import {
  states,
  stateName,
  blocked,
  elapsed,
  historyPath,
  type ProcessRow,
  type ProcessPage,
  type Point,
} from "../processes";
const props = defineProps<{
  device: Device;
  user: User;
  initialOwner?: { pid: number; ref: string };
  initialService?: string;
  initialSort: "cpu" | "rss";
}>();
const emit = defineEmits<{ performance: []; service: [unit: string] }>();
const ssh = computed(() => props.device.connection_kind === "ssh");
const online = computed(() => ssh.value || props.device.control_online);
const allowed = computed(
  () =>
    hasPermission(props.user, "processes.terminate", props.device.id) &&
    !ssh.value,
);
const performance = computed(() =>
  hasPermission(props.user, "metrics.read", props.device.id),
);
const metrics = computed(() =>
  performance.value && props.device.host?.status === "current"
    ? props.device.host.metrics
    : null,
);
const base = computed(
  () => "/devices/" + encodeURIComponent(props.device.id) + "/processes",
);
const page = ref<ProcessPage>(),
  detail = ref<ProcessPage>(),
  selected = ref(props.initialOwner?.ref ?? ""),
  panel = ref<HTMLElement>();
const current = computed(() => detail.value?.items[0]);
const filters = ref({
  q: "",
  user: "",
  state: "",
  service: props.initialService ?? "",
  operable: false,
});
const seconds = ref(5),
  limit = ref(50),
  offset = ref(0),
  sort = ref<string>(props.initialSort),
  desc = ref(true);
const busy = ref(false),
  error = ref(""),
  note = ref(""),
  frozen = ref(false),
  trend = ref<Point[]>([]);
const pinOrder = ref(false);
const pinnedRefs = ref<string[]>([]);
watch(
  [pinOrder, sort, desc, offset, limit, filters],
  ([pinned], [was]) => {
    if (pinned && !was)
      pinnedRefs.value = page.value?.items.map((item) => item.ref) ?? [];
    else {
      pinOrder.value = false;
      pinnedRefs.value = [];
    }
  },
  { deep: true },
);
const displayedRows = computed(() => {
  const items = page.value?.items ?? [];
  if (!pinOrder.value) return items;
  const rank = new Map(pinnedRefs.value.map((key, i) => [key, i]));
  return [...items].sort(
    (a, b) => (rank.get(a.ref) ?? Infinity) - (rank.get(b.ref) ?? Infinity),
  );
});
const columns = [
  ["pid", "PID"],
  ["cpu", "CPU"],
  ["rss", "内存 RSS"],
  ["uptime", "运行时长"],
] as const;
const stamp = ref(Date.now()),
  received = ref(0);
const stale = computed(
  () =>
    !online.value ||
    !!error.value ||
    !received.value ||
    stamp.value - received.value >
      (ssh.value ? 300000 : Math.max(15000, seconds.value * 2000)),
);
let generation = 0,
  timer = 0,
  clock = 0,
  disposed = false;
const number = (value: number | null) =>
  value === null ? "—" : value.toFixed(1) + "%";
const bytes = (n: number | null) => (n === null ? "—" : diskBytes(n));
const percent = (n: number | null, total: number | null) =>
  n === null || !total ? "—" : diskPercent(n, total) + "%";
const exited = ref<{
  ref: string;
  name: string;
  pid: number;
  task: string;
  sampledAt: number;
}>();
function freeze(value: boolean) {
  frozen.value = value;
  if (value) stop();
  else schedule();
}
function settled(outcome: ProcessOutcome, task: string) {
  if (outcome === "exited" && current.value) {
    const r = current.value;
    exited.value = {
      ref: r.ref,
      pid: r.pid,
      name: r.name,
      task,
      sampledAt: detail.value!.checked_at,
    };
    clearDetail();
    offset.value = 0;
    window.clearTimeout(timer);
    if (seconds.value && !document.hidden)
      timer = window.setTimeout(() => load(), 4200);
  }
}
function clearDetail() {
  detail.value = undefined;
  selected.value = "";
  trend.value = [];
  note.value = "";
}
function stop() {
  generation++;
  window.clearTimeout(timer);
  busy.value = false;
}
function schedule() {
  window.clearTimeout(timer);
  if (
    !ssh.value &&
    online.value &&
    seconds.value &&
    !disposed &&
    !document.hidden &&
    !frozen.value &&
    !offset.value
  ) {
    timer = window.setTimeout(
      () => load(),
      page.value?.baseline && !error.value ? 1100 : seconds.value * 1000,
    );
  }
}
async function load(
  mode: "read" | "collect" | "pinned" = "read",
  focus = false,
) {
  stop();
  if (disposed || document.hidden || !online.value || frozen.value) return;
  if (ssh.value && !page.value && mode !== "collect") return;
  const rev = generation;
  busy.value = true;
  error.value = "";
  try {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filters.value))
      if (v) params.set(k, String(v));
    params.set("limit", String(limit.value));
    params.set("offset", String(offset.value));
    params.set("sort", sort.value);
    params.set("desc", String(desc.value));
    if (mode === "collect") {
      const snapshot = await api.request<ProcessPage>(base.value + "/collect", {
        method: "POST",
        body: { v: 1 },
        timeoutMs: 25000,
      });
      if (rev !== generation) return;
      params.set("snapshot", snapshot.snapshot);
    } else if ((mode === "pinned" || ssh.value) && page.value)
      params.set("snapshot", page.value.snapshot);
    const data = await api.request<ProcessPage>(base.value + "?" + params);
    if (rev !== generation) return;
    if (data.device_id !== props.device.id)
      throw new Error("设备已切换，请重新读取。");
    if (data.snapshot !== page.value?.snapshot) {
      stamp.value = received.value = Date.now();
    }
    page.value = data;
    if (selected.value) {
      let info: ProcessPage;
      try {
        info = await api.request<ProcessPage>(
          base.value + "/" + selected.value + "?snapshot=" + data.snapshot,
        );
      } catch (e) {
        if (rev !== generation) return;
        if (e instanceof ApiError && e.status === 409) {
          clearDetail();
          note.value = e.message;
          return;
        }
        throw e;
      }
      if (
        rev !== generation ||
        info.snapshot !== data.snapshot ||
        info.items[0]?.ref !== selected.value
      )
        return;
      detail.value = info;
      const { cpu, rss } = info.items[0]!,
        at = info.checked_at,
        last = trend.value.at(-1)?.at;
      if (!ssh.value && last !== at) {
        if (last && at < last) trend.value = [];
        trend.value = [
          ...trend.value.filter((p) => p.at >= at - 300000),
          {
            at,
            cpu,
            rss,
            gap: !!last && at - last > Math.max(1500, seconds.value * 1500),
          },
        ].slice(-300);
      }
      if (focus) {
        await nextTick();
        if (rev === generation)
          panel.value?.scrollIntoView?.({ block: "nearest" });
      }
    }
  } catch (e) {
    if (rev !== generation) return;
    if (e instanceof ApiError && [401, 403, 404, 409].includes(e.status)) {
      page.value = undefined;
      clearDetail();
      offset.value = 0;
    }
    error.value = e instanceof Error ? e.message : "读取进程失败";
  } finally {
    if (rev === generation) {
      busy.value = false;
      schedule();
    }
  }
}
function choose(r: ProcessRow) {
  if (frozen.value) return;
  clearDetail();
  selected.value = r.ref;
  void load("pinned", true);
}
function refresh() {
  offset.value = 0;
  if (ssh.value) clearDetail();
  void load(ssh.value ? "collect" : "read");
}
function order(field: string) {
  desc.value = sort.value !== field || !desc.value;
  sort.value = field;
  offset.value = 0;
  void load("pinned");
}
function move(n: number) {
  offset.value += n * limit.value;
  clearDetail();
  void load("pinned");
}
function visibility() {
  stop();
  if (
    !document.hidden &&
    !ssh.value &&
    !frozen.value &&
    seconds.value &&
    !offset.value
  )
    void load();
}
async function copy(pid: number) {
  try {
    await copyText(String(pid));
    note.value = "PID 已复制";
  } catch {
    note.value = "复制失败，请手动复制 PID";
  }
}
watch(
  [filters, limit],
  () => {
    stop();
    offset.value = 0;
    clearDetail();
    timer = window.setTimeout(() => load("pinned"), 260);
  },
  { deep: true },
);
watch(seconds, () => {
  if (seconds.value && offset.value === 0) void load();
  else window.clearTimeout(timer);
});
watch([online, base, ssh, allowed], () => {
  stop();
  page.value = undefined;
  exited.value = undefined;
  offset.value = 0;
  clearDetail();
  error.value = "";
  frozen.value = false;
  if (!allowed.value) filters.value.operable = false;
  if (online.value && !ssh.value) void load();
});
onMounted(() => {
  document.addEventListener("visibilitychange", visibility);
  clock = window.setInterval(() => (stamp.value = Date.now()), 1000);
  if (!ssh.value) void load("read", !!props.initialOwner);
});
onBeforeUnmount(() => {
  disposed = true;
  stop();
  window.clearInterval(clock);
  document.removeEventListener("visibilitychange", visibility);
});
</script>
<template>
  <section class="processes" aria-label="进程管理">
    <div class="panel overview">
      <div class="line split">
        <div class="line">
          <h3>当前进程</h3>
          <span v-if="metrics" class="muted"
            >整机 CPU {{ number(metrics.cpu_percent) }} · 内存
            {{
              percent(
                metrics.memory_available_bytes === null
                  ? null
                  : metrics.memory_total_bytes - metrics.memory_available_bytes,
                metrics.memory_total_bytes,
              )
            }}</span
          >
        </div>
        <div class="line">
          <span v-if="page" class="muted"
            >{{ ssh ? "SSH 快照" : "采集于" }} {{ formatTime(page.checked_at) }}
            {{ stale ? "· 已过期" : "" }}</span
          >
          <select
            v-if="!ssh"
            v-model.number="seconds"
            aria-label="进程刷新间隔"
            :disabled="frozen"
          >
            <option v-for="s in [5, 10, 30]" :key="s" :value="s">
              每 {{ s }} 秒刷新
            </option>
            <option :value="0">暂停刷新</option>
          </select>
          <button
            class="button secondary small"
            :disabled="!online || frozen || busy"
            @click="refresh"
          >
            {{ busy ? "正在读取…" : ssh ? "采集进程快照" : "刷新快照" }}
          </button>
        </div>
      </div>
      <div v-if="page" class="line stats">
        <button
          :aria-pressed="!filters.state"
          @click="filters.state = ''"
          :disabled="frozen"
        >
          可见 <b>{{ page.visible }}</b>
        </button>
        <button
          v-for="(name, key) in states"
          :key="key"
          :disabled="frozen"
          :aria-pressed="filters.state === key"
          @click="filters.state = filters.state === key ? '' : String(key)"
        >
          {{ name }} <b>{{ page.counts[key] ?? 0 }}</b>
        </button>
      </div>
      <p v-if="!online" class="notice warning">
        Agent 离线，无法读取当前进程。
      </p>
      <p v-else-if="error" role="alert" class="notice warning">{{ error }}</p>
      <p v-else-if="ssh && !page" class="muted">
        纯 SSH 设备仅在手动采集时连接，快照只读，保留 5 分钟。
      </p>
      <p v-else-if="page?.partial" class="notice warning">
        部分进程不可读、已经消失或超过采集上限。统计仅覆盖当前可见记录。
      </p>
      <p v-if="page?.baseline" class="muted">
        正在建立 CPU 采样基线，缺失值显示为 —
      </p>
    </div>
    <div v-if="exited" class="notice neutral line split" role="status">
      <span
        >{{ exited.name }} · PID {{ exited.pid }} 已核验原进程退出。<span
          v-if="
            page?.items.some(
              (r) =>
                exited &&
                r.name === exited.name &&
                r.ref !== exited.ref &&
                r.started_at >= exited.sampledAt,
            )
          "
          >出现新的同名进程，可能被自动拉起。</span
        ></span
      >
      <button
        v-if="performance"
        class="text-button"
        @click="emit('performance')"
      >
        查看最新性能 ›
      </button>
      <button class="text-button" @click="exited = undefined">关闭</button>
    </div>
    <div v-if="page" class="layout" :class="{ inspect: current }">
      <div class="panel inventory">
        <fieldset class="line filters" :disabled="frozen">
          <input
            v-model.trim="filters.q"
            type="search"
            aria-label="进程名称或 PID"
            placeholder="进程名称或 PID"
            maxlength="64"
          />
          <input
            v-model.trim="filters.user"
            type="search"
            aria-label="Linux 用户或 UID"
            placeholder="用户或 UID"
            maxlength="48"
          />
          <input
            v-model.trim="filters.service"
            type="search"
            aria-label="关联服务"
            placeholder="关联服务"
            maxlength="96"
          />
          <label v-if="allowed"
            ><input type="checkbox" v-model="filters.operable" />
            仅可操作</label
          >
        </fieldset>
        <div class="line">
          <span class="muted">进程 CPU 单核为 100%，多核可超过 100%</span>
          <label v-if="!ssh"
            ><input
              type="checkbox"
              v-model="pinOrder"
            />固定本页顺序，继续更新读数</label
          >
        </div>
        <div class="grid head">
          <span>进程 / 用户</span>
          <button
            v-for="[key, title] in columns"
            :key="key"
            :class="key"
            :disabled="frozen"
            :aria-pressed="sort === key"
            @click="order(key)"
          >
            {{ title }} {{ sort === key ? (desc ? "↓" : "↑") : "↕" }}
          </button>
          <span class="process-state">状态</span
          ><span class="service">关联服务</span>
        </div>
        <button
          class="grid record"
          v-for="r in displayedRows"
          :key="r.ref"
          :aria-pressed="selected === r.ref"
          :disabled="frozen || r.ref === exited?.ref"
          @click="choose(r)"
        >
          <span class="name"
            ><b>{{ r.name }}</b
            ><small
              >{{ r.user }}
              <span class="compact">
                · PID {{ r.pid }} · {{ stateName(r.state) }}</span
              ></small
            ></span
          >
          <span class="pid">{{ r.pid }}</span>
          <span class="cpu" :class="{ hot: (r.cpu ?? 0) >= 100 }"
            >{{ number(r.cpu)
            }}<i v-if="r.cpu !== null"
              ><em :style="{ width: percent(r.cpu, page.cores * 100) }" /></i
          ></span>
          <span class="rss"
            >{{ bytes(r.rss)
            }}<i v-if="r.rss !== null && page.memory"
              ><em :style="{ width: percent(r.rss, page.memory) }" /></i
            ><small>{{ percent(r.rss, page.memory) }}</small></span
          >
          <span class="uptime">{{
            elapsed(r.started_at, page.checked_at)
          }}</span>
          <span
            class="process-state"
            :class="{ hot: ['D', 'Z'].includes(r.state) }"
            >{{ stateName(r.state) }}</span
          >
          <span class="service">{{ r.service || "未识别" }}</span>
        </button>
        <p v-if="!page.items.length" class="empty">当前条件下没有可见进程</p>
        <footer class="line split">
          <span>匹配 {{ page.total }} 个</span>
          <div class="line">
            <select
              v-model.number="limit"
              aria-label="进程每页条数"
              :disabled="frozen"
            >
              <option v-for="n in [20, 50, 100]" :key="n" :value="n">
                {{ n }} 条
              </option>
            </select>
            <button
              class="text-button"
              :disabled="frozen || !offset"
              @click="move(-1)"
            >
              上一页
            </button>
            {{ Math.floor(offset / limit) + 1 }} /
            {{ Math.max(1, Math.ceil(page.total / limit)) }}
            <button
              class="text-button"
              :disabled="frozen || offset + limit >= page.total"
              @click="move(1)"
            >
              下一页
            </button>
          </div>
          <span v-if="offset">翻页期间固定快照，刷新后回到首页。</span>
        </footer>
      </div>
      <aside
        v-if="current && detail"
        class="panel inspector"
        ref="panel"
        aria-label="进程详情"
      >
        <div class="line split">
          <h3>{{ current.name }}</h3>
          <button :disabled="frozen" class="text-button" @click="clearDetail">
            关闭详情
          </button>
        </div>
        <div class="line">
          <span>{{ stateName(current.state) }}</span
          ><button class="text-button" @click="copy(current.pid)">
            复制 PID {{ current.pid }}
          </button>
        </div>
        <dl>
          <dt>运行用户</dt>
          <dd>{{ current.user }} · UID {{ current.uid ?? "—" }}</dd>
          <dt>启动时间</dt>
          <dd>{{ formatTime(current.started_at) }}</dd>
          <dt>运行时长</dt>
          <dd>{{ elapsed(current.started_at, detail.checked_at) }}</dd>
          <dt>线程数</dt>
          <dd>{{ current.threads }}</dd>
          <dt>CPU</dt>
          <dd>
            {{ number(current.cpu) }} · 整机约
            {{
              number(current.cpu === null ? null : current.cpu / detail.cores)
            }}
          </dd>
          <dt>常驻内存</dt>
          <dd>
            {{ bytes(current.rss) }} · {{ percent(current.rss, detail.memory) }}
          </dd>
          <dt>虚拟内存</dt>
          <dd>{{ bytes(current.virtual_bytes) }}</dd>
        </dl>
        <div v-if="!ssh" class="history">
          <b>最近 5 分钟</b
          ><small>仅在查看期间采样 · {{ trend.length }} 个样本</small>
          <div
            v-for="field in ['cpu', 'rss'] as const"
            :key="field"
            class="line"
          >
            <span>{{ field === "cpu" ? "CPU" : "RSS" }}</span>
            <svg
              v-if="trend.length > 1"
              role="img"
              :aria-label="field + ' 趋势'"
              viewBox="0 0 200 40"
              preserveAspectRatio="none"
            >
              <path
                :d="historyPath(trend, field)"
                fill="none"
                :stroke="field === 'cpu' ? '#2563eb' : '#7c3aed'"
                stroke-width="2"
                vector-effect="non-scaling-stroke"
              /></svg
            ><small v-else>等待下一次采样</small>
          </div>
        </div>
        <dl>
          <dt>父进程</dt>
          <dd>
            <button
              v-if="detail.parent"
              class="text-button"
              :disabled="frozen"
              @click="choose(detail.parent)"
            >
              {{ detail.parent.name }} · {{ detail.parent.pid }} ›</button
            ><span v-else>{{
              current.ppid ? "不可见 · " + current.ppid : "无"
            }}</span>
          </dd>
          <dt>直接子进程</dt>
          <dd>
            <button
              v-for="child in detail.children"
              :key="child.ref"
              class="text-button relation"
              :disabled="frozen"
              @click="choose(child)"
            >
              {{ child.name }} · {{ child.pid }} ›</button
            ><span v-if="!detail.children.length">无可见子进程</span
            ><small v-if="detail.more_children">仅显示前 64 个</small>
          </dd>
          <dt>关联服务</dt>
          <dd>
            <button
              v-if="
                current.service &&
                hasPermission(user, 'services.read', device.id)
              "
              class="text-button"
              @click="emit('service', current.service)"
            >
              {{ current.service }} ↗</button
            ><template v-else>{{ current.service || "未识别" }}</template>
          </dd>
        </dl>
        <p v-if="current.state === 'D'" class="notice warning">
          不可中断等待中的进程可能延迟退出。
        </p>
        <p v-if="current.blocked || !allowed" class="muted">
          {{
            current.blocked
              ? blocked[current.blocked]
              : "当前账号仅可查看进程。"
          }}
        </p>
        <ProcessActions
          v-else
          :key="current.ref"
          :base="base"
          :device-name="device.name"
          :row="current"
          :stale="stale || busy"
          :can-force="
            hasPermission(user, 'processes.force_terminate', device.id)
          "
          @freeze="freeze"
          @settled="settled"
        />
        <button
          v-if="performance"
          class="text-button"
          @click="emit('performance')"
        >
          查看性能趋势 ›
        </button>
        <p v-if="note" role="status">{{ note }}</p>
      </aside>
    </div>
    <p v-if="!current && note" class="notice neutral" role="status">
      {{ note }}
    </p>
  </section>
</template>
<style scoped>
.processes {
  display: grid;
  gap: 14px;
  min-width: 0;
  font-variant-numeric: tabular-nums;
  container-type: inline-size;
}
.line {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.split {
  justify-content: space-between;
}
.overview,
.inspector {
  padding: 16px;
  display: grid;
  gap: 12px;
}
.stats {
  gap: 6px;
}
.stats button,
.head button {
  background: none;
  color: inherit;
  border: 0;
}
.stats button {
  border-radius: 5px;
  background: #f3f6f8;
  padding: 5px 10px;
  color: #476075;
  font-size: 13px;
}
.stats button[aria-pressed="true"] {
  background: #e0f4f0;
  color: #06655e;
  box-shadow: inset 0 0 0 1px #89ccc1;
}
.layout {
  display: grid;
  align-items: start;
  gap: 12px;
  grid-template-columns: minmax(0, 1fr);
}
.layout.inspect {
  grid-template-columns: minmax(0, 1fr) minmax(295px, 29%);
}
.inventory {
  container-type: inline-size;
  min-width: 0;
}
.inspector {
  position: sticky;
  top: 12px;
  overflow-wrap: anywhere;
  min-width: 0;
}
.filters {
  min-width: 0;
  margin: 0;
  padding: 14px;
  border: 0;
}
.filters input[type="search"] {
  min-width: 100px;
  flex: 1;
  width: 0;
  margin: 0;
}
.filters label {
  display: flex;
  margin: 0;
  align-items: center;
  gap: 5px;
}
.filters input[type="checkbox"] {
  margin: 0;
  width: 16px;
  height: 16px;
}
select {
  width: auto;
  margin: 0;
  padding: 6px 8px;
  font-size: 13px;
}
.grid {
  display: grid;
  grid-template-columns: minmax(110px, 1.4fr) 65px 74px 100px 100px 88px minmax(
      80px,
      1fr
    );
  align-items: center;
  text-align: right;
  gap: 12px;
  padding: 10px 14px;
}
.head {
  color: #596c7d;
  background: #f5f8fa;
  font-size: 12px;
}
.head button {
  padding: 2px 0;
  text-align: right;
  white-space: nowrap;
}
.head button[aria-pressed="true"] {
  color: var(--teal);
  font-weight: 650;
}
.grid > :first-child,
.service {
  text-align: left;
  overflow-wrap: anywhere;
}
.record {
  width: 100%;
  border: none;
  border-top: 1px solid var(--border);
  background: #fff;
  font-size: 13px;
  color: #233b50;
}
.record:hover {
  background: #f5faf9;
}
.record[aria-pressed="true"] {
  background: #eaf7f4;
  box-shadow: inset 3px 0 var(--teal);
}
.record[aria-pressed="true"] b {
  color: #06655e;
}
.record small,
.history small,
footer,
.service {
  display: block;
  color: #617385;
  font-size: 12px;
}
.service {
  margin-left: 6px;
}
.hot {
  color: #a4490d;
  font-weight: 600;
}
.record i,
.record em {
  display: block;
  height: 3px;
  border-radius: 3px;
}
.record i {
  background: #e4ecf0;
  margin: 3px 0 0;
}
.record em {
  background: var(--teal);
}
.rss em {
  background: #5087c7;
}
.hot em {
  background: #ce6b22;
}
.rss,
.cpu {
  white-space: nowrap;
}
footer {
  padding: 12px;
  border-top: 1px solid var(--border);
}
.empty {
  padding: 30px;
  text-align: center;
}
.compact {
  display: none;
}
dl {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 9px 10px;
  margin: 0;
  padding: 12px 0;
  border-block: 1px solid var(--border);
  font-size: 13px;
}
dt {
  color: #607587;
}
dd {
  margin: 0;
  text-align: right;
}
.relation {
  display: block;
  margin-left: auto;
  margin-bottom: 5px;
}
.history {
  font-size: 12px;
  display: grid;
  gap: 5px;
}
.history svg {
  height: 36px;
  min-width: 0;
  flex: 1;
  background: #f6f9fb;
}
.history span {
  width: 32px;
}
@container (max-width:940px) {
  .layout.inspect {
    grid-template-columns: minmax(0, 1fr);
  }
  .inspector {
    grid-row: 1;
    position: static;
  }
}
@container (max-width:725px) {
  .grid {
    grid-template-columns: minmax(100px, 1fr) 64px 64px 88px 90px 76px;
    gap: 8px;
  }
  .service {
    display: none;
  }
}
@container (max-width:555px) {
  .grid {
    grid-template-columns: minmax(0, 1fr) 64px 85px;
    gap: 6px;
    padding: 11px 10px;
  }
  .pid,
  .process-state,
  .uptime {
    display: none;
  }
  .compact {
    display: inline;
  }
  .filters {
    padding: 10px;
    gap: 7px;
  }
  .filters input[type="search"] {
    min-width: 105px;
  }
  .overview,
  .inspector {
    padding: 12px;
  }
}
</style>
