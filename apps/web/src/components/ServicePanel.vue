<script setup lang="ts">
import {
  nextTick,
  computed,
  ref,
  watch,
  onMounted,
  onBeforeUnmount,
} from "vue";
import { api, ApiError } from "../api/client";
import type { Device, User } from "../api/types";
import { formatTime, hasPermission } from "../model";
import { diskBytes } from "../disk";
import { elapsed, historyPath, type Point } from "../processes";
import {
  serviceStates,
  checkLabels,
  blockedReason,
  observe,
  type ServiceDetail,
  type ServicePage,
  type ServiceFilters,
} from "../services";
import ServiceLogs from "./ServiceLogs.vue";
import ServiceActions from "./ServiceActions.vue";
import ServiceSettings from "./ServiceSettings.vue";
const props = defineProps<{ device: Device; user: User }>();
const emit = defineEmits<{
  files: [path: string];
  task: [id: string];
  audit: [id: string];
  processes: [unit: string];
  monitor: [unit: string];
}>();
const unit = defineModel<string>("unit", { required: true }),
  filters = defineModel<ServiceFilters>("filters", { required: true });
const ssh = props.device.connection_kind === "ssh",
  base = "/devices/" + encodeURIComponent(props.device.id),
  path = base + "/services";
const online = computed(() => ssh || props.device.control_online);
const admin = computed(() => props.user.role === "admin"),
  editHealth = computed(
    () => !ssh && hasPermission(props.user, "health.manage", props.device.id),
  );
const page = ref<ServicePage>(),
  detail = ref<ServiceDetail>(),
  tab = ref("overview"),
  unsupported = ref(false),
  seconds = ref(ssh ? 0 : 15),
  offset = ref(0),
  busy = ref(false),
  error = ref(""),
  notice = ref(""),
  trend = ref<Point[]>([]);
const target = computed(() => path + "/" + encodeURIComponent(unit.value));
const bytes = (n: number | null) => (n === null ? "—" : diskBytes(n));
const runtime = (at: number | null, now: number) =>
  at ? elapsed(at, now) : "—";
const cpu = computed(() => {
  const n = trend.value.at(-1)?.cpu;
  return n == null ? "—" : n.toFixed(1) + "%";
});
let generation = 0,
  timer = 0,
  debounce = 0,
  disposed = false;
const bound = ref<{ paths: string[]; more: boolean }>(),
  bindingError = ref(""),
  fetching = ref(false);
async function lookupFiles() {
  const name = unit.value,
    n = generation;
  bindingError.value = "";
  fetching.value = true;
  try {
    const result = await api.request<{ paths: string[]; more: boolean }>(
      base + "/files/bindings",
      { method: "POST", body: { v: 1, unit: name } },
    );
    if (unit.value === name && generation === n) bound.value = result;
  } catch (e) {
    if (unit.value === name && generation === n)
      bindingError.value = e instanceof Error ? e.message : "无法读取关联文件";
  } finally {
    fetching.value = false;
  }
}
function clear() {
  bound.value = undefined;
  bindingError.value = "";
  generation++;
  detail.value = undefined;
  tab.value = "overview";
  trend.value = [];
  notice.value = "";
  busy.value = false;
}
function select(name: string) {
  clear();
  unit.value = name;
  if (name)
    void nextTick(() => {
      if (unit.value === name) void load("detail");
    });
  else schedule();
}
function schedule() {
  window.clearTimeout(timer);
  if (
    !disposed &&
    online.value &&
    !ssh &&
    !document.hidden &&
    seconds.value &&
    !unsupported.value
  )
    timer = window.setTimeout(() => load("refresh"), seconds.value * 1000);
}
async function load(
  mode: "refresh" | "page" | "detail" | "collect" = "refresh",
) {
  if (disposed || !online.value || document.hidden) return;
  if (ssh && !page.value && mode !== "collect") return;
  const current = ++generation;
  window.clearTimeout(timer);
  busy.value = true;
  error.value = "";
  try {
    if (mode === "collect")
      await api.request(path + "/collect", {
        method: "POST",
        body: { v: 1 },
        timeoutMs: 25000,
      });
    if (current !== generation) return;
    if (mode !== "detail") {
      const query = new URLSearchParams({ offset: String(offset.value) });
      for (const [k, v] of Object.entries(filters.value))
        if (v) query.set(k, String(v));
      if (page.value && (mode === "page" || (ssh && mode !== "collect")))
        query.set("snapshot", page.value.snapshot);
      const data = await api.request<ServicePage>(path + "?" + query, {
        timeoutMs: 18000,
      });
      if (current !== generation) return;
      unsupported.value = false;
      page.value = data;
      if (offset.value && offset.value >= data.total) {
        offset.value = 0;
        void load("page");
        return;
      }
    }
    if (unit.value && (mode !== "page" || detail.value?.unit !== unit.value)) {
      const next = await api.request<ServiceDetail>(target.value, {
        timeoutMs: 18000,
      });
      if (current !== generation) return;
      if (!ssh)
        trend.value = observe(trend.value, detail.value, next, seconds.value);
      if (detail.value?.invocation !== next.invocation && tab.value === "logs")
        notice.value = "服务实例已变化，请重新选择日志范围。";
      if (!next.can_logs && tab.value === "logs") tab.value = "overview";
      detail.value = next;
    }
  } catch (e) {
    if (current !== generation) return;
    unsupported.value =
      e instanceof ApiError && e.code === "SYSTEMD_UNAVAILABLE";
    if (unsupported.value) page.value = undefined;
    error.value = (e as Error).message;
    if (
      e instanceof ApiError &&
      [401, 403, 409].includes(e.status) &&
      mode !== "detail"
    )
      page.value = undefined;
    clear();
    schedule();
  } finally {
    if (current === generation) {
      busy.value = false;
      schedule();
    }
  }
}
async function favorite(name: string, value: boolean) {
  const rev = generation;
  try {
    await api.request(path + "/" + encodeURIComponent(name) + "/favorite", {
      method: "PUT",
      body: { v: 1, favorite: value },
    });
    if (rev !== generation) return;
    if (detail.value?.unit === name) detail.value.favorite = value;
    await load("page");
  } catch (e) {
    if (rev === generation) error.value = (e as Error).message;
  }
}
function turn(n: number) {
  offset.value += n * filters.value.limit;
  void load("page");
}
function saved() {
  tab.value = "overview";
  notice.value = "已保存";
  void load();
}
function visibility() {
  if (document.hidden) window.clearTimeout(timer);
  else if (!ssh && seconds.value && !unsupported.value) void load();
}
watch(
  filters,
  () => {
    window.clearTimeout(debounce);
    offset.value = 0;
    debounce = window.setTimeout(
      () => load(page.value ? "page" : "refresh"),
      220,
    );
  },
  { deep: true },
);
watch(seconds, schedule);
watch(online, () => {
  clear();
  page.value = undefined;
  if (online.value) void load();
  else unit.value = "";
});
watch(
  () =>
    JSON.stringify([
      props.user.permissions,
      props.user.role_ids,
      props.user.group_ids,
      props.user.device_scope,
    ]),
  () => {
    clear();
    page.value = undefined;
    unit.value = "";
    void load();
  },
);
onMounted(() => {
  document.addEventListener("visibilitychange", visibility);
  if (!ssh) void load();
});
onBeforeUnmount(() => {
  disposed = true;
  generation++;
  window.clearTimeout(timer);
  window.clearTimeout(debounce);
  document.removeEventListener("visibilitychange", visibility);
});
</script>
<template>
  <section class="services" aria-label="服务管理">
    <div class="panel toolbar">
      <div class="line">
        <h3>系统服务</h3>
        <span class="muted">systemd</span
        ><span v-if="page" class="muted">{{ formatTime(page.checked_at) }}</span
        ><span class="push"></span>
        <select
          v-if="!ssh && !unsupported"
          v-model="seconds"
          aria-label="服务刷新频率"
        >
          <option :value="0">暂停刷新</option>
          <option v-for="n in [5, 15, 30, 60]" :key="n" :value="n">
            {{ n }} 秒刷新
          </option>
        </select>
        <button
          class="button secondary small"
          :disabled="busy || !online"
          @click="load(ssh ? 'collect' : 'refresh')"
        >
          {{
            busy
              ? "读取中…"
              : unsupported
                ? "重新检测"
                : ssh
                  ? "手动采集"
                  : "刷新"
          }}
        </button>
      </div>
      <div class="line stats" v-if="page">
        <button
          v-for="(title, key) in serviceStates"
          :key="key"
          :aria-pressed="(filters.state || 'all') === key"
          @click="filters.state = key === 'all' ? '' : String(key)"
        >
          {{ title }}
          <b :class="{ bad: key === 'failed' && page.counts[key] }">{{
            page.counts[key]
          }}</b>
        </button>
      </div>
      <p v-if="!online" class="notice warning">
        Agent 离线，已清除本次服务数据。
      </p>
      <p v-else-if="ssh" class="muted">
        纯 SSH 设备只支持手动快照和最近日志，无法操作服务或实时跟踪。
      </p>
      <p v-if="page?.partial" class="notice warning">
        部分服务无法识别或超出上限，统计仅含已读取的数据。
      </p>
      <p v-if="error" role="alert" class="notice warning">{{ error }}</p>
      <p v-if="unsupported">
        请确认设备以 systemd 作为初始化系统，并可使用 systemctl
        读取服务。容器环境可直接查看进程。
        <button
          v-if="hasPermission(user, 'processes.read', device.id)"
          class="text-button"
          @click="emit('processes', '')"
        >
          查看进程
        </button>
      </p>
    </div>
    <div class="columns" :class="{ selected: detail }">
      <div v-if="page" class="panel inventory">
        <div class="line filters">
          <input
            type="search"
            placeholder="搜索服务名或描述"
            aria-label="搜索服务"
            v-model.trim="filters.q"
            maxlength="128"
          />
          <select aria-label="单元文件状态" v-model="filters.file">
            <option value="">全部启动策略</option>
            <option v-for="f in page.files" :key="f">{{ f }}</option>
          </select>
          <select aria-label="服务排序" v-model="filters.sort">
            <option value="priority">失败与关注优先</option>
            <option value="name">按名称</option>
            <option value="memory">按内存</option>
            <option value="restarts">按重启次数</option>
          </select>
          <label
            ><input type="checkbox" v-model="filters.favorite" />只看关注</label
          ><label v-if="!ssh"
            ><input type="checkbox" v-model="filters.operable" />仅可操作</label
          >
        </div>
        <div class="grid head">
          <span>关注</span><span>服务 / 描述</span><span>运行状态</span
          ><span class="extra">启动策略</span
          ><span class="extra">PID / 时长</span
          ><span class="extra">内存 / 重启</span
          ><span class="health">业务健康</span>
        </div>
        <div
          v-for="r in page.items"
          :key="r.unit"
          class="grid entry"
          :class="{ chosen: r.unit === unit }"
        >
          <button
            class="star"
            :aria-label="(r.favorite ? '取消关注 ' : '关注 ') + r.unit"
            :aria-pressed="r.favorite"
            @click="favorite(r.unit, !r.favorite)"
          >
            {{ r.favorite ? "★" : "☆" }}
          </button>
          <button
            class="row"
            @click="select(r.unit)"
            :aria-label="'查看 ' + r.unit"
          >
            <span
              ><b>{{ r.unit }}</b
              ><small :title="r.description"
                ><span v-if="!ssh" :class="{ operable: r.operable }"
                  >{{ r.operable ? "可操作" : "只读" }} ·</span
                >{{ r.description || r.load }}</small
              ></span
            >
            <span
              :class="{ bad: r.state === 'failed', ok: r.state === 'active' }"
              >{{
                r.load === "unloaded"
                  ? "未加载"
                  : r.load === "not-found"
                    ? "未找到"
                    : serviceStates[r.state]
              }}<small>{{ r.active }} / {{ r.sub }}</small></span
            >
            <span class="extra">{{ r.file || "—" }}</span
            ><span class="extra"
              >{{ r.pid ?? "—"
              }}<small>{{
                runtime(r.started_at, page.checked_at)
              }}</small></span
            >
            <span class="extra"
              >{{ bytes(r.memory)
              }}<small>{{ r.restarts ?? "—" }} 次</small></span
            >
            <span
              class="health"
              :class="{
                bad: r.health === 'unhealthy',
                ok: r.health === 'healthy',
              }"
              >{{ checkLabels[r.health] }}</span
            >
          </button>
        </div>
        <p class="muted empty" v-if="!page.items.length">
          没有符合筛选条件的服务
        </p>
        <div class="line pager">
          <span>共 {{ page.total }} 项</span
          ><select aria-label="服务每页条数" v-model="filters.limit">
            <option v-for="n in [20, 50, 100]" :value="n" :key="n">
              {{ n }} 条
            </option>
          </select>
          <span class="push"></span
          ><button
            class="text-button"
            :disabled="busy || offset === 0"
            @click="turn(-1)"
          >
            上一页</button
          >{{ 1 + Math.floor(offset / filters.limit)
          }}<button
            class="text-button"
            :disabled="busy || offset + filters.limit >= page.total"
            @click="turn(1)"
          >
            下一页
          </button>
        </div>
      </div>
      <aside v-if="detail" class="panel inspector" :key="detail.unit">
        <div class="line">
          <h3>{{ detail.unit }}</h3>
          <button
            v-if="!ssh && hasPermission(user, 'alerts.manage', device.id)"
            class="text-button"
            @click="emit('monitor', detail.unit)"
          >
            加入告警监控
          </button>
          <span class="push"></span
          ><button class="text-button" @click="select('')">返回列表</button>
        </div>
        <p class="muted">
          {{ detail.description }} · {{ formatTime(detail.checked_at) }}
        </p>
        <div class="line service-status">
          <strong
            :class="{
              bad: detail.active === 'failed',
              ok: detail.active === 'active',
            }"
            >{{ detail.active }} / {{ detail.sub }}</strong
          ><span>PID {{ detail.pid ?? "—" }}</span
          >{{ runtime(detail.started_at, detail.checked_at) }}
        </div>
        <div class="line tabs">
          <button
            class="text-button"
            :aria-pressed="tab === 'overview'"
            @click="tab = 'overview'"
          >
            概况
          </button>
          <button
            class="text-button"
            v-if="detail.can_logs"
            :aria-pressed="tab === 'logs'"
            @click="tab = 'logs'"
          >
            服务日志
          </button>
          <button
            class="text-button"
            v-if="!ssh && hasPermission(user, 'tasks.read', device.id)"
            :aria-pressed="tab === 'history'"
            @click="tab = 'history'"
          >
            操作记录
          </button>
          <button
            v-if="admin || editHealth"
            class="text-button"
            :aria-pressed="tab === 'settings'"
            @click="tab = 'settings'"
          >
            关联与授权
          </button>
        </div>
        <p v-if="notice" role="status" class="muted">{{ notice }}</p>
        <ServiceActions
          v-if="!ssh"
          :target="target"
          :detail="detail"
          :device="device"
          :user="user"
          :tab="tab"
          @task="emit('task', $event)"
          @audit="emit('audit', $event)"
          @refresh="load()"
        />
        <template v-if="tab === 'overview'">
          <div class="plots">
            <div v-for="k in ['cpu', 'rss'] as const" :key="k">
              <small>{{ k === "cpu" ? "CPU" : "内存" }} · 服务组</small
              ><b>{{ k === "cpu" ? cpu : bytes(detail.memory) }}</b>
              <svg v-if="!ssh" viewBox="0 0 200 42" aria-hidden="true">
                <path
                  :d="historyPath(trend, k)"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                />
              </svg>
            </div>
          </div>
          <small v-if="!ssh" class="muted"
            >最近 5 分钟 · 仅记录查看期间的样本，CPU 以单核为 100%</small
          >
          <dl>
            <dt>进程 / 线程</dt>
            <dd>
              {{ detail.processes ?? "—" }} / {{ detail.threads ?? "—" }} · 上限
              {{ detail.tasks_max ?? "—" }}
            </dd>
            <dt>内存峰值 / 上限</dt>
            <dd>
              {{ bytes(detail.memory_peak) }} / {{ bytes(detail.memory_max) }}
            </dd>
            <dt>加载 / 启动</dt>
            <dd>{{ detail.load }} / {{ detail.file || "—" }}</dd>
            <dt>类型 / 重启策略</dt>
            <dd>
              {{ detail.kind || "—" }} / {{ detail.restart || "—" }} ·
              {{ detail.restarts ?? "—" }} 次
            </dd>
            <dt>用户 / 组</dt>
            <dd>{{ detail.user || "默认" }} / {{ detail.group || "默认" }}</dd>
            <dt>配置路径</dt>
            <dd>
              {{ detail.path || "—" }}
              <button
                v-if="
                  detail.path &&
                  !ssh &&
                  hasPermission(user, 'files.read', device.id)
                "
                class="button small secondary"
                @click="emit('files', detail.path)"
              >
                查看文件
              </button>
            </dd>
            <template
              v-if="!ssh && hasPermission(user, 'files.read', device.id)"
            >
              <dt>关联配置</dt>
              <dd>
                <button
                  class="button small secondary"
                  @click="lookupFiles"
                  :disabled="fetching"
                >
                  查找关联文件
                </button>
                <span v-if="bindingError" role="alert">{{ bindingError }}</span>
                <template v-if="bound"
                  ><div v-if="!bound.paths.length" class="muted">
                    没有可见的配置文件。可在文件编辑器中关联服务。
                  </div>
                  <div v-for="file in bound.paths" :key="file">
                    <button class="text-button" @click="emit('files', file)">
                      <bdi>{{ file }}</bdi>
                    </button>
                  </div>
                  <small v-if="bound.more">仅显示前 100 项</small>
                </template>
              </dd>
            </template>
            <dt>最近结果</dt>
            <dd>
              {{ detail.result || "—" }} · code {{ detail.exit_code ?? "—" }} /
              status {{ detail.exit_status ?? "—" }}
            </dd>
            <dt>健康检查</dt>
            <dd>
              {{
                detail.binding.stale
                  ? "配置已变更，请重新关联"
                  : detail.binding.ids.length + " 项"
              }}
            </dd>
          </dl>
          <button
            v-if="
              hasPermission(user, 'processes.read', device.id) &&
              unit.length <= 96
            "
            class="text-button"
            @click="emit('processes', unit)"
          >
            查看关联进程 ↗
          </button>
          <p class="muted" v-if="detail.blocked || !detail.actions.length">
            {{
              blockedReason[detail.blocked] ||
              "当前状态、授权或连接能力下没有可用操作。"
            }}
          </p>
        </template>
        <ServiceLogs
          v-if="tab === 'logs' && detail.can_logs"
          :key="detail.invocation ?? unit"
          :target="target"
          :ssh="ssh"
        />
        <ServiceSettings
          v-if="tab === 'settings'"
          :base="base"
          :detail="detail"
          :admin="admin"
          :edit-health="editHealth"
          @saved="saved"
        />
      </aside>
    </div>
  </section>
</template>
<style scoped>
.services,
.columns {
  display: grid;
  min-width: 0;
  gap: 12px;
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
  grid-template-columns: minmax(0, 1fr);
}
.line {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
.push {
  flex: 1;
}
h3,
p {
  margin: 0;
}
h3 {
  font-size: var(--text-md);
}
.toolbar,
.inspector {
  display: grid;
  gap: 12px;
  padding: 16px;
}
select,
input[type="search"] {
  width: auto;
  max-width: 100%;
  min-height: 32px;
  margin: 0;
  font-size: var(--text-sm);
}
.stats button,
.star,
.row {
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.stats button {
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--surface-hover);
}
.stats b {
  margin-left: 4px;
}
.stats [aria-pressed="true"] {
  background: var(--accent-soft);
  color: var(--accent-hover);
}
.columns {
  align-items: start;
}
.columns.selected {
  grid-template-columns: minmax(0, 1.35fr) minmax(375px, 1fr);
}
.inventory {
  min-width: 0;
  container-type: inline-size;
}
.filters,
.pager {
  padding: 14px;
}
.filters input[type="search"] {
  flex: 1;
  min-width: 155px;
}
label {
  display: flex;
  gap: 4px;
  align-items: center;
}
label input {
  width: auto;
  margin: 0;
}
.grid {
  display: grid;
  grid-template-columns: 44px minmax(140px, 2fr) 112px 108px 105px 95px 78px;
  align-items: center;
  padding: 0 8px;
  border-bottom: 1px solid var(--border);
}
.head {
  color: var(--text-muted);
  font-size: var(--text-xs);
  background: var(--surface-subtle);
  min-height: 36px;
}
.star {
  font-size: 21px;
  color: var(--text-muted);
  padding: 6px;
}
.star[aria-pressed="true"] {
  color: var(--warn-fg);
}
.row {
  display: grid;
  grid-column: 2/-1;
  grid-template-columns: subgrid;
  text-align: left;
  padding: 12px 0;
  align-items: center;
}
.row span,
.row small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding-right: 6px;
  min-width: 0;
}
.row small {
  display: block;
  color: var(--text-muted);
  margin-top: 4px;
  font-size: var(--text-xs);
}
.operable {
  color: var(--accent-hover);
}
.entry:hover,
.chosen {
  background: var(--accent-soft);
}
.chosen {
  box-shadow: inset 3px 0 var(--accent);
}
.bad {
  color: var(--danger-fg);
}
.ok {
  color: var(--ok-fg);
}
.empty {
  padding: 24px;
  text-align: center;
}
.inspector {
  position: sticky;
  top: 10px;
  min-width: 0;
  overflow-wrap: anywhere;
  max-height: calc(100vh - 24px);
  overflow: auto;
}
.service-status,
.tabs {
  border-bottom: 1px solid var(--border);
  padding-bottom: 12px;
}
.tabs button[aria-pressed="true"] {
  font-weight: 700;
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 6px;
}
.plots {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.plots > div {
  background: var(--surface-subtle);
  border-radius: 8px;
  padding: 10px;
  color: var(--accent);
  display: grid;
  gap: 6px;
  min-width: 0;
}
.plots b {
  font-size: 18px;
  color: var(--text-primary);
}
svg {
  width: 100%;
}
dl {
  display: grid;
  grid-template-columns: 110px minmax(0, 1fr);
  gap: 10px;
  margin: 6px 0;
}
dd {
  margin: 0;
}
dt {
  color: var(--text-muted);
}
@container (max-width:800px) {
  .grid {
    grid-template-columns: 42px minmax(0, 1fr) 110px 68px;
  }
  .extra {
    display: none;
  }
}
@container (max-width:440px) {
  .grid {
    grid-template-columns: 36px minmax(0, 1fr) 98px;
  }
  .health {
    display: none;
  }
}
@media (max-width: 960px) {
  .columns.selected {
    grid-template-columns: minmax(0, 1fr);
  }
  .selected .inventory {
    display: none;
  }
  .inspector {
    position: static;
    max-height: none;
  }
}
</style>
