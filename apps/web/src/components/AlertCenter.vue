<script setup lang="ts">
import { vDialogFocus } from "../dialog-focus";
import {
  ref,
  computed,
  reactive,
  watch,
  defineAsyncComponent,
  onBeforeUnmount,
} from "vue";
import { api } from "../api/client";
import type { User } from "../api/types";
import type { DetailPage } from "../navigation";
import { formatTime, hasPermission } from "../model";
import {
  reasonText,
  alertFilters,
  alertView,
  duration,
  issue,
  locate,
  measure,
  label,
  threshold,
  spans,
  type Alert,
  type EventRow,
  type Overview,
  type Options,
} from "../alerts";
import AlertSettings from "./AlertSettings.vue";
import "./alerts.css";
const AlertTrend = defineAsyncComponent(() => import("./AlertTrend.vue"));
const props = defineProps<{
  user: User;
  device?: string;
  selected?: string;
  section?: string;
  service?: string;
  state?: ReturnType<typeof alertView>;
}>();
const emit = defineEmits<{
  section: [name: string];
  open: [id?: string];
  locate: [id: string, tab: DetailPage, subject?: string, kind?: string];
  changed: [];
  consume: [];
  health: [id: string];
}>();
const can = (p: Parameters<typeof hasPermission>[1], id = props.device) =>
  hasPermission(props.user, p, id);
const tabs = [
  ...(!props.device ? [["overview", "告警概览"]] : []),
  ["current", "当前告警"],
  ["history", "告警历史"],
  ...(can("alerts.manage") ? [["rules", "告警规则"]] : []),
  ...(can("alerts.handle") || can("alerts.manage")
    ? [["silences", "静默管理"]]
    : []),
] as [string, string][];
const view = props.state ?? reactive(alertView(props.device, props.service));
watch(
  () => props.section,
  (mode) => {
    if (mode && mode !== view.mode && tabs.some(([id]) => id === mode)) {
      view.mode = mode;
      view.page = 1;
      view.filters = alertFilters();
      checked.value = [];
      action.value = undefined;
    }
  },
  { immediate: false },
);
if (props.section && tabs.some(([id]) => id === props.section))
  view.mode = props.section;
const filters = computed(() => view.filters);
const moreFilters = ref(false);
const filterCount = computed(
  () =>
    Object.entries(filters.value).filter(
      ([key, value]) =>
        !["q", "severity", "from", "to"].includes(key) && !!value,
    ).length,
);
const hasFilters = computed(
  () => filterCount.value > 0 || !!filters.value.q || !!filters.value.severity,
);
const history = computed(() => view.mode === "history");
type Page = { items: Alert[]; total: number; degraded: boolean };
type Detail = { alert: Alert; events: EventRow[] };
const options = ref<Options>(),
  overview = ref<Overview>(),
  list = ref<Page>(),
  detail = ref<Detail>(),
  local = ref<string>();
const selected = computed(() => (props.device ? local.value : props.selected));
const item = computed(() => detail.value?.alert);
const error = ref(""),
  problem = ref(""),
  feedback = ref(""),
  loading = ref(false),
  busy = ref(false);
const checked = ref<Alert[]>([]),
  minutes = ref(60),
  note = ref(""),
  target = ref<Alert[]>([]);
const actions = {
  acknowledge: "确认接手",
  comments: "添加备注",
  silence: "临时静默",
};
const action = ref<keyof typeof actions>();
const templates = computed(() => options.value?.templates ?? {});
const isList = computed(() => history.value || view.mode === "current");
function select(id?: string) {
  if (props.device) local.value = id;
  else emit("open", id);
}
function go(
  mode: string,
  params: Partial<ReturnType<typeof alertFilters>> = {},
) {
  moreFilters.value = false;
  view.filters = { ...alertFilters(), ...params };
  view.page = 1;
  if (mode !== view.mode) emit("section", mode);
  view.mode = mode;
  checked.value = [];
  feedback.value = "";
  action.value = undefined;
}
function drill(recovered: boolean, index?: number) {
  const buckets = overview.value?.buckets ?? [];
  const from =
    index === undefined ? new Date().setHours(0, 0, 0, 0) : buckets[index]?.at;
  if (!from) return;
  go("history", {
    event: recovered ? "recovered" : "opened",
    from: String(from),
    to: String(
      index === undefined
        ? Date.now() + 1
        : (buckets[index + 1]?.at ?? Date.now() + 1),
    ),
  });
}
function query() {
  const q = new URLSearchParams({
    page: String(view.page),
    history: history.value ? "1" : "0",
  });
  for (const [k, v] of Object.entries(filters.value))
    if (v.trim()) q.set(k, v.trim());
  return (
    (props.device ? "/devices/" + encodeURIComponent(props.device) : "") +
    "/alerts?" +
    q
  );
}
let disposed = false;
let seq = 0,
  timer = 0,
  optionsAt = 0;
async function load(force = false) {
  clearTimeout(timer);
  const id = ++seq;
  if (document.hidden || disposed) return;
  loading.value = true;
  error.value = "";
  const path = selected.value;
  const card = path
    ? api
        .request<Detail>("/alerts/" + path)
        .then((d) => {
          if (seq !== id) return;
          problem.value = "";
          if (detail.value?.events.length && detail.value.events.length > 100) {
            const seen = new Set(d.events.map((e) => e.id));
            d.events.push(
              ...detail.value.events.filter((e) => !seen.has(e.id)),
            );
          }
          detail.value = d;
        })
        .catch((e) => {
          if (seq === id) {
            detail.value = undefined;
            problem.value = issue(e);
            action.value = undefined;
          }
        })
    : undefined;
  try {
    const [o, stats, page] = await Promise.all([
      !options.value || force || Date.now() - optionsAt > 60000
        ? api.request<Options>("/alert-options")
        : undefined,
      view.mode === "overview"
        ? api.request<Overview>(
            "/alerts/overview?range=" +
              view.range +
              "&offset=" +
              new Date().getTimezoneOffset(),
          )
        : undefined,
      view.mode === "overview"
        ? api.request<Page>("/alerts?severity=critical&limit=5")
        : isList.value
          ? api.request<Page>(query())
          : undefined,
      card,
    ]);
    if (seq !== id) return;
    if (o) {
      options.value = o;
      optionsAt = Date.now();
    }
    list.value = page;
    overview.value = stats;
    if (page && isList.value && view.page > 1 && !page.items.length)
      view.page = Math.max(1, Math.ceil(page.total / 20));
    checked.value = checked.value.filter((a) =>
      page?.items.some((b) => b.id === a.id && b.revision === a.revision),
    );
  } catch (e) {
    if (seq === id) {
      error.value = issue(e);
      options.value = undefined;
      list.value = undefined;
      overview.value = undefined;
      checked.value = [];
    }
  } finally {
    if (seq === id) {
      loading.value = false;
      timer = window.setTimeout(() => load(), 10000);
    }
  }
}
async function earlier() {
  const d = detail.value;
  if (!d || busy.value) return;
  busy.value = true;
  try {
    const next = await api.request<Detail>(
      "/alerts/" + d.alert.id + "/events?before=" + d.events.at(-1)?.id,
    );
    if (detail.value?.alert.id === d.alert.id)
      detail.value.events.push(...next.events);
  } catch (e) {
    problem.value = issue(e);
  } finally {
    busy.value = false;
  }
}
function start(op: keyof typeof actions, rows: Alert[]) {
  action.value = op;
  target.value = rows;
  minutes.value = 60;
  note.value = "";
  feedback.value = "";
}
async function submit() {
  if (!action.value || busy.value) return;
  const items = target.value.map(({ id, revision }) => ({ id, revision }));
  const op = action.value;
  const one = items.length === 1 ? items[0] : undefined;
  busy.value = true;
  try {
    await api.request("/alerts/" + (one ? one.id : "batch") + "/" + op, {
      method: "POST",
      body: {
        v: 1,
        ...(one ? { revision: one.revision } : { items }),
        note: note.value,
        ...(op === "silence"
          ? { ends_at: Date.now() + minutes.value * 60000 }
          : {}),
      },
    });
    action.value = undefined;
    checked.value = [];
    feedback.value = "已保存 · " + actions[op];
    emit("changed");
    await load();
  } catch (e) {
    feedback.value = issue(e);
  } finally {
    busy.value = false;
  }
}
function visible() {
  void load(true);
}
function key(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  if (action.value) action.value = undefined;
  else if (selected.value) select();
}
watch(selected, () => {
  detail.value = undefined;
  problem.value = "";
  feedback.value = "";
  action.value = undefined;
});
watch(
  () => JSON.stringify(view.filters),
  () => {
    view.page = 1;
    checked.value = [];
  },
);
watch(
  () => [JSON.stringify(view), selected.value],
  () => {
    clearTimeout(timer);
    seq++;
    list.value = undefined;
    if (view.mode !== "overview") overview.value = undefined;
    timer = window.setTimeout(() => load(), filters.value.q ? 260 : 0);
  },
  { immediate: true },
);
document.addEventListener("visibilitychange", visible);
document.addEventListener("keydown", key);
onBeforeUnmount(() => {
  disposed = true;
  seq++;
  clearTimeout(timer);
  document.removeEventListener("visibilitychange", visible);
  document.removeEventListener("keydown", key);
});
</script>
<template>
  <section class="ac" aria-label="告警管理">
    <nav class="ac-bar ac-nav" aria-label="告警页面">
      <div class="ac-tools">
        <button
          v-for="[id, name] in tabs"
          :key="id"
          :aria-current="id === view.mode ? 'page' : undefined"
          @click="go(id)"
        >
          {{ name }}
        </button>
      </div>
      <button class="text-button" :disabled="loading" @click="load(true)">
        ↻
        {{
          view.mode === "rules" || view.mode === "silences"
            ? "刷新设备和分组"
            : "刷新告警"
        }}
      </button>
    </nav>
    <p v-if="error" class="notice warning" role="alert">{{ error }}</p>
    <p v-if="list?.degraded || overview?.degraded" class="notice warning">
      告警存储异常，结果可能不完整。
    </p>
    <p v-if="feedback && !selected && !action" class="notice" role="status">
      {{ feedback }}
    </p>
    <template v-if="view.mode === 'overview' && overview">
      <div class="ac-stats">
        <button class="panel" @click="go('current')">
          当前告警<strong>{{ overview.active }}</strong>
        </button>
        <button class="panel" @click="go('current', { severity: 'critical' })">
          严重告警<strong class="ac-red">{{ overview.critical }}</strong>
        </button>
        <button class="panel" @click="go('current')">
          受影响设备<strong>{{ overview.devices }}</strong>
        </button>
        <button class="panel" @click="drill(true)">
          今日恢复<strong class="ac-green">{{ overview.recovered }}</strong>
        </button>
      </div>
      <section class="panel ac-card">
        <header class="ac-bar">
          <h3>告警趋势</h3>
          <select v-model="view.range" aria-label="告警趋势范围">
            <option value="24h">近 24 小时</option>
            <option value="7d">近 7 天</option>
            <option value="30d">近 30 天</option>
          </select>
        </header>
        <AlertTrend :buckets="overview.buckets" @pick="drill" />
      </section>
      <div class="ac-columns">
        <section class="panel ac-card">
          <h3>当前类型分布</h3>
          <button
            class="ac-link"
            v-for="k in overview.kinds"
            :key="k.kind"
            @click="go('current', { kind: k.kind })"
          >
            <span>{{ templates[k.kind]?.title }}</span
            ><meter :value="k.n" :max="overview.active" /><b>{{ k.n }}</b>
          </button>
          <p v-if="!overview.active" class="muted">当前没有活动告警</p>
        </section>
        <section class="panel ac-card">
          <h3>受影响设备排行</h3>
          <button
            class="ac-link"
            v-for="d in overview.devicesList"
            :key="d.device_id"
            @click="go('current', { device: d.device_id })"
          >
            <span>{{ d.name }}</span
            ><meter :value="d.n" :max="overview.active" /><b>{{ d.n }}</b>
          </button>
          <p v-if="!overview.devices" class="muted">当前没有受影响的设备</p>
        </section>
        <section class="panel ac-card">
          <header class="ac-bar">
            <h3>当前严重告警</h3>
            <button
              class="text-button"
              @click="go('current', { severity: 'critical' })"
            >
              查看全部
            </button>
          </header>
          <button
            class="ac-link"
            v-for="a in list?.items"
            :key="a.id"
            @click="select(a.id)"
          >
            <span
              >{{ a.device_name }} · {{ a.label
              }}<small>{{ a.rule.name }} · {{ duration(a) }}</small></span
            ><b class="ac-red">{{ measure(a.value, templates[a.kind]) }}</b>
          </button>
          <p v-if="!overview.critical" class="muted">当前没有严重告警</p>
        </section>
        <section class="panel ac-card">
          <h3>最近事件</h3>
          <button
            class="ac-link"
            v-for="e in overview.recent"
            :key="e.id"
            @click="select(e.alert_id)"
          >
            <span
              >{{ e.device_name }} · {{ e.label
              }}<small
                >{{ formatTime(e.at) }} · {{ templates[e.kind]?.title }}</small
              ></span
            ><b>{{ label(e.event) }}</b>
          </button>
          <p v-if="!overview.recent.length" class="muted">所选时段没有事件</p>
        </section>
      </div>
    </template>
    <section v-if="isList" class="panel ac-card">
      <header class="ac-bar">
        <h3>
          {{ history ? "告警历史" : "当前告警" }}
          <small v-if="list" class="ac-total">{{ list.total }} 条</small>
        </h3>
        <button class="text-button" @click="go(view.mode)">清空筛选</button>
      </header>
      <p v-if="filters.event" class="ac-evidence">
        {{ formatTime(+filters.from) }} 至 {{ formatTime(+filters.to) }} ·
        {{ filters.event === "opened" ? "期间产生，含活动告警" : "期间恢复" }}
      </p>
      <div class="ac-filters">
        <input
          type="search"
          v-model="filters.q"
          placeholder="设备、对象或规则"
          aria-label="搜索告警"
          maxlength="100"
        />
        <select v-model="filters.severity" aria-label="告警级别">
          <option value="">全部级别</option>
          <option value="critical">严重</option>
          <option value="warning">警告</option>
        </select>
        <button
          class="button secondary small"
          :aria-expanded="moreFilters"
          @click="moreFilters = !moreFilters"
        >
          {{ moreFilters ? "收起筛选" : "更多筛选"
          }}{{ filterCount ? " (" + filterCount + ")" : "" }}
        </button>
      </div>
      <div v-show="moreFilters" class="ac-filters">
        <select v-if="!device" v-model="filters.device" aria-label="告警设备">
          <option value="">全部设备</option>
          <option v-for="d in options?.devices" :key="d.id" :value="d.id">
            {{ d.name }}
          </option>
        </select>
        <select v-if="!device" v-model="filters.group" aria-label="告警分组">
          <option value="">全部分组</option>
          <option v-for="g in options?.groups" :key="g.id" :value="g.id">
            {{ g.name }}
          </option>
        </select>
        <select v-model="filters.kind" aria-label="告警类型">
          <option value="">全部类型</option>
          <option v-for="(t, k) in templates" :key="k" :value="k">
            {{ t.title }}
          </option>
        </select>
        <select v-model="filters.ack" aria-label="确认状态">
          <option value="">全部确认状态</option>
          <option value="0">未确认</option>
          <option value="1">已确认</option>
        </select>
        <template v-if="!history">
          <select v-model="filters.muted" aria-label="静默状态">
            <option value="">全部通知状态</option>
            <option value="0">未静默</option>
            <option value="1">静默中</option>
          </select>
          <select v-model="filters.fresh" aria-label="数据时效">
            <option value="">全部数据状态</option>
            <option value="1">有效</option>
            <option value="0">待更新</option>
          </select>
        </template>
        <select
          v-if="history && !filters.event"
          v-model="filters.disposition"
          aria-label="结束原因"
        >
          <option value="">全部结束原因</option>
          <option
            v-for="s in ['recovered', 'rule_changed', 'target_removed']"
            :key="s"
            :value="s"
          >
            {{ label(s) }}
          </option>
        </select>
        <select
          v-if="!filters.event"
          v-model="filters.range"
          aria-label="告警时间"
        >
          <option value="">
            {{ history ? "全部结束时间" : "全部触发时间" }}
          </option>
          <option value="24h">近 24 小时</option>
          <option value="7d">近 7 天</option>
          <option value="30d">近 30 天</option>
          <option value="90d">近 90 天</option>
        </select>
        <select v-model="filters.duration" aria-label="持续时间">
          <option value="">全部持续时间</option>
          <option value="600">≥ 10 分钟</option>
          <option value="3600">≥ 1 小时</option>
          <option value="86400">≥ 1 天</option>
        </select>
      </div>
      <div
        v-if="!history && can('alerts.handle') && list?.items.length"
        class="ac-tools"
      >
        <label class="ac-check"
          ><input
            type="checkbox"
            :checked="checked.length === list.items.length"
            @change="
              checked =
                checked.length === list.items.length ? [] : [...list.items]
            "
          />本页全选 · {{ checked.length }}</label
        >
        <button
          class="text-button"
          :disabled="!checked.length || checked.some((a) => a.ack_by)"
          @click="start('acknowledge', checked)"
        >
          批量确认
        </button>
        <button
          class="text-button"
          :disabled="!checked.length"
          @click="start('silence', checked)"
        >
          批量静默
        </button>
      </div>
      <article class="ac-row" v-for="a in list?.items" :key="a.id">
        <div class="ac-tools">
          <input
            v-if="!history && can('alerts.handle')"
            type="checkbox"
            :aria-label="'选择 ' + a.device_name + ' ' + a.label"
            :checked="checked.some((c) => c.id === a.id)"
            @change="
              checked = checked.some((c) => c.id === a.id)
                ? checked.filter((c) => c.id !== a.id)
                : [...checked, a]
            "
          />
          <span class="ac-badge" :class="a.severity">{{
            label(a.severity)
          }}</span>
        </div>
        <div>
          <button class="text-button" @click="select(a.id)">
            {{ a.device_name }} · {{ a.rule.name }}</button
          ><small>{{ a.label }}</small>
        </div>
        <div>
          {{ measure(a.value, templates[a.kind])
          }}<small v-if="a.closed_at"
            >极值 {{ measure(a.peak, templates[a.kind]) }}</small
          ><small v-else
            >{{ a.fresh ? "最近采样" : "数据待更新" }} ·
            {{ formatTime(a.last_at) }}</small
          >
        </div>
        <div>
          {{ label(a.status)
          }}<small
            >{{ a.ack_by || "未确认" }} {{ a.muted ? " · 静默中" : "" }}</small
          >
        </div>
        <div>
          {{ duration(a)
          }}<small
            >{{ a.closed_at ? "结束" : "触发" }}
            {{ formatTime(a.closed_at ?? a.opened_at) }}</small
          >
        </div>
        <button class="button secondary small" @click="select(a.id)">
          查看详情
        </button>
      </article>
      <p v-if="list && !list.total" class="muted ac-empty">
        {{
          hasFilters
            ? "没有符合筛选条件的记录"
            : history
              ? "暂无告警历史"
              : "当前无告警"
        }}
      </p>
      <div class="ac-tools" v-if="list && list.total > 20">
        <button
          class="text-button"
          :disabled="view.page <= 1"
          @click="view.page--"
        >
          上一页</button
        >{{ view.page }} / {{ Math.ceil(list.total / 20)
        }}<button
          class="text-button"
          :disabled="view.page * 20 >= list.total"
          @click="view.page++"
        >
          下一页
        </button>
      </div>
    </section>
    <AlertSettings
      v-if="options && ['rules', 'silences'].includes(view.mode)"
      :user="user"
      :mode="view.mode"
      :options="options"
      :device="device"
      :service="service"
      @consume="emit('consume')"
      @changed="emit('changed')"
    />
    <div v-if="selected" class="ac-mask" @click.self="select()">
      <aside
        v-dialog-focus
        role="dialog"
        aria-modal="true"
        aria-label="告警详情"
        class="ac-drawer"
      >
        <header class="ac-bar">
          <h2>告警详情</h2>
          <button class="button secondary small" @click="select()">关闭</button>
        </header>
        <p v-if="problem" class="notice warning" role="alert">{{ problem }}</p>
        <template v-if="item">
          <div>
            <div class="ac-tools">
              <span class="ac-badge" :class="item.severity">{{
                label(item.severity)
              }}</span
              ><strong>{{ label(item.status) }}</strong
              ><span v-if="item.muted">静默中</span
              ><span>{{
                item.ack_by ? "已确认 · " + item.ack_by : "未确认"
              }}</span>
            </div>
            <h2>{{ item.rule.name }}</h2>
            {{ item.device_name }} · {{ item.label }}
            <small v-if="item.subject && item.subject !== item.label"
              >对象 ID · {{ item.subject }}</small
            >
          </div>
          <p v-if="!item.closed_at && !item.fresh" class="notice warning">
            数据待更新。保留最后一次证据，等待新的有效样本。
          </p>
          <div class="ac-evidence">
            <strong
              >{{ templates[item.kind]?.title }} ·
              {{ measure(item.value, templates[item.kind]) }}</strong
            >
            <p v-if="item.reason" :title="item.reason">
              {{ reasonText(item.reason) }}
            </p>
            <div>
              异常极值 {{ measure(item.peak, templates[item.kind]) }} ·
              {{ item.samples }} 次异常 · 持续 {{ duration(item) }}
            </div>
            <small
              >规则快照 ·
              {{ threshold(item.rule, templates[item.kind]) }}</small
            >
          </div>
          <div class="ac-form">
            <div>
              首次异常<small>{{ formatTime(item.first_at) }}</small>
            </div>
            <div>
              正式触发<small>{{ formatTime(item.opened_at) }}</small>
            </div>
            <div>
              最近异常<small>{{ formatTime(item.last_bad_at) }}</small>
            </div>
            <div>
              最近采样<small>{{ formatTime(item.last_at) }}</small>
            </div>
            <div v-if="item.closed_at">
              结束时间<small>{{ formatTime(item.closed_at) }}</small>
            </div>
          </div>
          <div
            class="ac-tools"
            v-if="!item.closed_at && can('alerts.handle', item.device_id)"
          >
            <button
              v-if="!item.ack_by"
              class="button primary small"
              @click="start('acknowledge', [item])"
            >
              确认接手
            </button>
            <button
              class="button secondary small"
              @click="start('comments', [item])"
            >
              添加备注
            </button>
            <button
              class="button secondary small"
              @click="start('silence', [item])"
            >
              临时静默
            </button>
          </div>
          <p v-if="feedback && !action" class="notice" role="status">
            {{ feedback }}
          </p>
          <AlertTrend :item="item" :key="item.id" />
          <div>
            <h3>排查建议</h3>
            <p class="muted">{{ locate(item.kind)[2] }}</p>
            <div class="ac-tools">
              <button
                class="text-button"
                @click="
                  emit(
                    'locate',
                    item.device_id,
                    locate(item.kind)[0],
                    item.subject,
                    item.kind,
                  )
                "
              >
                {{ locate(item.kind)[1] }} →
              </button>
              <button
                v-if="item.kind === 'health'"
                class="text-button"
                @click="emit('health', item.device_id)"
              >
                业务检查 →
              </button>
              <button
                v-if="
                  ['cpu', 'memory'].includes(item.kind) &&
                  can('processes.read', item.device_id)
                "
                class="text-button"
                @click="
                  emit('locate', item.device_id, 'processes', '', item.kind)
                "
              >
                查看进程 →
              </button>
              <button
                v-if="
                  ['capacity', 'free', 'inode'].includes(item.kind) &&
                  can('files.read', item.device_id)
                "
                class="text-button"
                @click="emit('locate', item.device_id, 'files')"
              >
                文件管理 →
              </button>
            </div>
          </div>
          <h3>处理时间线</h3>
          <div class="ac-event" v-for="e in detail?.events" :key="e.id">
            <strong>{{ label(e.event) }}</strong> · {{ e.actor || "系统"
            }}<small
              >{{ formatTime(e.at) }} · {{ label(e.severity) }}
              {{
                e.value != null ? measure(e.value, templates[item.kind]) : ""
              }}</small
            >
            <div v-if="e.note">{{ e.note }}</div>
          </div>
          <button
            v-if="
              detail?.events.length && detail.events.at(-1)?.event !== 'opened'
            "
            class="text-button"
            :disabled="busy"
            @click="earlier"
          >
            更早记录
          </button>
        </template>
      </aside>
    </div>
    <div v-if="action" class="ac-mask" @click.self="action = undefined">
      <form
        class="ac-confirm"
        v-dialog-focus
        role="dialog"
        aria-modal="true"
        :aria-label="actions[action]"
        @submit.prevent="submit"
      >
        <h3>{{ actions[action] }} · {{ target.length }} 条</h3>
        <p class="muted">
          {{
            target.length === 1
              ? target[0]?.device_name + " · " + target[0]?.label
              : "批量操作会同时更新所选告警"
          }}
        </p>
        <label v-if="action === 'silence'"
          >静默时长<select v-model="minutes">
            <option v-for="[n, s] in spans" :key="n" :value="n">{{ s }}</option>
          </select></label
        >
        <label
          >处理备注<textarea
            v-model.trim="note"
            maxlength="500"
            rows="3"
            :required="action === 'comments'"
            placeholder="记录处理进度，请勿填写凭据"
          />
        </label>
        <p class="muted">恢复状态由新采样自动判定。</p>
        <p v-if="feedback" role="alert" class="notice warning">
          {{ feedback }}
        </p>
        <div class="ac-tools">
          <button class="button primary" :disabled="busy">提交</button
          ><button
            class="button secondary"
            type="button"
            @click="action = undefined"
          >
            取消
          </button>
        </div>
      </form>
    </div>
  </section>
</template>
