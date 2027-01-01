<script setup lang="ts">
import { vDialogFocus } from "../dialog-focus";
import { ref, computed, watch, onBeforeUnmount } from "vue";
import { api } from "../api/client";
import type { User } from "../api/types";
import { hasPermission, formatTime } from "../model";
import { type Options, type Rule, spans, threshold, issue } from "../alerts";
const props = defineProps<{
  user: User;
  options: Options;
  mode: string;
  device?: string;
  service?: string;
}>();
const emit = defineEmits<{ changed: []; consume: [] }>();
type Silence = {
  id: string;
  scope: "device" | "rule" | "alert" | "all";
  target: string;
  actor: string;
  starts_at: number;
  ends_at: number;
  cancelled_at: number | null;
  reason: string;
  device_id: string | null;
};
const rules = ref<Rule[]>([]),
  windows = ref<Silence[]>([]),
  total = ref(0),
  draft = ref<Rule>(),
  message = ref(""),
  busy = ref(false);
const manage = hasPermission(props.user, "alerts.manage"),
  admin = props.user.role === "admin";
const devices = computed(() =>
  props.options.devices.filter((d) => !props.device || d.id === props.device),
);
const windowDraft = ref({
  scope: "device" as Exclude<Silence["scope"], "alert">,
  target: props.device ?? "",
  reason: "",
  start: "",
  end: "",
  minutes: 60,
});
const forDevice = (id: string) =>
  props.options.devices.find((d) => d.id === id);
const rows = computed(() =>
  rules.value.filter(
    (r) =>
      !props.device ||
      r.scope === "all" ||
      (r.scope === "device" && r.target === props.device) ||
      (r.scope === "group" &&
        forDevice(props.device)?.groups.includes(r.target)),
  ),
);
// Matches the server's per-kind precedence. A disabled override still wins.
function rank(r: Rule) {
  return r.scope === "device"
    ? r.subject
      ? 301
      : 300
    : r.scope === "group"
      ? 100 + r.priority
      : 0;
}
function applied(r: Rule) {
  const inherited =
    r.scope === "all"
      ? "全局继承"
      : r.scope === "group"
        ? "分组继承"
        : r.subject
          ? "对象覆盖"
          : "本机覆盖";
  const applies = rows.value.filter(
    (other) =>
      other.kind === r.kind && (!other.subject || other.subject === r.subject),
  );
  const top = applies.sort(
    (a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id),
  )[0]!;
  if (top.id !== r.id) return inherited + " · 已被「" + top.name + "」覆盖";
  return (
    inherited +
    (r.enabled ? (r.subject ? " · 对象生效" : " · 本机默认生效") : " · 已停用")
  );
}
function scope(r: Rule) {
  return r.scope === "all"
    ? "全部设备"
    : r.scope === "group"
      ? (props.options.groups.find((g) => g.id === r.target)?.name ??
          "分组已移除") +
        " · 优先级 " +
        r.priority
      : (forDevice(r.target)?.name ?? "不可用设备");
}
let disposed = false;
let seq = 0;
async function load() {
  if (disposed) return;
  const id = ++seq;
  try {
    const [rs, ws] = await Promise.all([
      manage ? api.request<{ items: Rule[] }>("/alert-rules") : undefined,
      props.mode === "silences"
        ? api.request<{ items: Silence[]; total: number }>("/alert-silences")
        : undefined,
    ]);
    if (seq !== id) return;
    rules.value = rs?.items ?? [];
    windows.value =
      ws?.items.filter(
        (s) =>
          !props.device || s.scope === "all" || s.device_id === props.device,
      ) ?? [];
    total.value = ws?.total ?? 0;
    if (props.service && manage && props.mode === "rules") {
      const old = rules.value.find(
        (r) =>
          r.kind === "service" &&
          r.subject === props.service &&
          r.target === props.device,
      );
      if (old) draft.value = { ...old };
      else create("service", props.service);
      emit("consume");
    }
  } catch (e) {
    if (id === seq) {
      message.value = issue(e);
      rules.value = [];
      windows.value = [];
    }
  }
}
watch(
  () => props.mode,
  () => {
    draft.value = undefined;
    message.value = "";
    void load();
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  disposed = true;
  seq++;
});
function create(kind = Object.keys(props.options.templates)[0]!, subject = "") {
  const t = props.options.templates[kind]!;
  draft.value = {
    id: "",
    name: t.title + (subject ? " · " + subject : ""),
    revision: 0,
    kind,
    scope: "device",
    target: props.device ?? devices.value[0]?.id ?? "",
    subject,
    priority: 10,
    warning: t.warning,
    critical: t.critical,
    recover: t.recover,
    trigger_for: t.trigger,
    recover_for: t.recovery,
    level: t.severe ? "critical" : "warning",
    enabled: true,
    notify_recovery: true,
    repeat_minutes: 0,
  };
  message.value = "";
}
const tpl = computed(() =>
  draft.value ? props.options.templates[draft.value.kind] : undefined,
);
const preview = computed(() => {
  const d = draft.value!;
  const covered = props.options.devices.filter(
    (i) =>
      d.scope === "all" ||
      (d.scope === "device" ? i.id === d.target : i.groups.includes(d.target)),
  );
  const conflict = rules.value.some(
    (r) =>
      r.id !== d.id &&
      r.kind === d.kind &&
      r.subject === d.subject &&
      r.scope === d.scope &&
      (r.target === d.target ||
        (d.scope === "group" &&
          r.priority === d.priority &&
          covered.some((i) => i.groups.includes(r.target)))),
  );
  return {
    count: covered.length,
    supported: covered.filter(
      (i) => i.available?.includes(d.kind) && !i.pending?.includes(d.kind),
    ).length,
    pending: covered.filter((i) => i.pending?.includes(d.kind)).length,
    conflict,
  };
});
async function change(url: string, method: string, body: object) {
  if (busy.value) return;
  busy.value = true;
  message.value = "";
  try {
    await api.request(url, { method, body: { v: 1, ...body } });
    draft.value = undefined;
    message.value = "变更已保存";
    emit("changed");
    await load();
  } catch (e) {
    message.value = issue(e);
  } finally {
    busy.value = false;
  }
}
function save(r: Rule) {
  const { id, ...rule } = r;
  if (rule.critical !== null) rule.level = "warning";
  if (rule.scope === "all") rule.target = "";
  if (rule.scope !== "device") rule.subject = "";
  return change("/alert-rules" + (id ? "/" + id : ""), id ? "PUT" : "POST", {
    rule,
  });
}
function remove(r: Rule) {
  if (window.confirm("删除规则「" + r.name + "」并结束该规则的活动告警？"))
    void change("/alert-rules/" + r.id, "DELETE", { revision: r.revision });
}
function createWindow() {
  const { scope, target, start, end, minutes, reason } = windowDraft.value;
  if (scope === "all" && (!admin || props.device)) return;
  const starts_at = start ? new Date(start).getTime() : Date.now();
  void change("/alert-silences", "POST", {
    scope,
    ...(scope === "all" ? {} : { target }),
    reason,
    starts_at,
    ends_at: minutes ? starts_at + minutes * 60000 : new Date(end).getTime(),
  });
}
</script>
<template>
  <section class="panel ac-card">
    <header class="ac-bar">
      <h3>{{ mode === "rules" ? "告警规则" : "静默管理" }}</h3>
      <div class="ac-tools">
        <button class="text-button" @click="load">
          {{ mode === "rules" ? "刷新规则" : "刷新静默" }}</button
        ><button
          v-if="mode === 'rules' && manage"
          class="button primary small"
          @click="create()"
        >
          新建规则
        </button>
      </div>
    </header>
    <p v-if="message && !draft" role="status" class="notice neutral">
      {{ message }}
    </p>
    <template v-if="mode === 'rules'">
      <p class="muted">
        对象规则优先于设备、分组和全局规则。分组按优先级从高到低匹配。停用覆盖规则会暂停此范围的同类告警。
      </p>
      <div v-for="r in rows" :key="r.id" class="ac-rule">
        <div>
          <small v-if="device">{{ applied(r) }}</small>
          <strong>{{ r.name }}</strong
          ><small>{{ scope(r) }} {{ r.subject }}</small>
        </div>
        <div>
          {{ threshold(r, options.templates[r.kind])
          }}<small
            >{{ r.notify_recovery ? "恢复时提醒" : "关闭恢复提醒" }} ·
            {{
              r.repeat_minutes ? r.repeat_minutes + " 分钟重复" : "不重复"
            }}</small
          >
        </div>
        <div class="ac-tools">
          <span class="ac-badge" :class="{ good: r.enabled }">{{
            r.enabled ? "已启用" : "已停用"
          }}</span>
          <button
            v-if="!device || r.scope === 'device'"
            class="text-button"
            @click="
              draft = { ...r };
              message = '';
            "
          >
            编辑
          </button>
          <button
            v-if="
              !r.id.startsWith('default-') && (!device || r.scope === 'device')
            "
            class="text-button"
            @click="remove(r)"
          >
            删除
          </button>
        </div>
      </div>
      <p v-if="!rows.length" class="muted">
        暂无可管理的规则。可以添加当前设备的单独规则。
      </p>
    </template>
    <template v-else>
      <form v-if="manage" class="ac-form" @submit.prevent="createWindow">
        <label
          >维护范围<select
            v-model="windowDraft.scope"
            @change="windowDraft.target = ''"
          >
            <option value="device">设备</option>
            <option value="rule">规则</option>
            <option v-if="admin && !device" value="all">全部设备</option>
          </select></label
        >
        <label v-if="windowDraft.scope !== 'all'"
          >维护对象<select v-model="windowDraft.target" required>
            <option value="">选择对象</option>
            <template v-if="windowDraft.scope === 'device'"
              ><option v-for="d in devices" :key="d.id" :value="d.id">
                {{ d.name }}
              </option></template
            >
            <template v-else
              ><option
                v-for="r in rows.filter((r) => !device || r.scope === 'device')"
                :key="r.id"
                :value="r.id"
              >
                {{ r.name }} · {{ scope(r) }}
              </option></template
            >
          </select></label
        >
        <label
          >开始时间（默认立即）<input
            type="datetime-local"
            v-model="windowDraft.start"
        /></label>
        <label
          >持续时间<select v-model.number="windowDraft.minutes">
            <option v-for="[n, l] in spans" :key="n" :value="n">{{ l }}</option>
            <option :value="0">自定义</option>
          </select></label
        >
        <label v-if="!windowDraft.minutes"
          >结束时间<input
            required
            type="datetime-local"
            v-model="windowDraft.end"
        /></label>
        <label
          >原因<input
            v-model.trim="windowDraft.reason"
            maxlength="200"
            placeholder="例如，计划升级"
        /></label>
        <button class="button primary small" :disabled="busy">
          创建维护窗口
        </button>
      </form>
      <p class="muted">
        仅暂停通知，维护期间仍记录异常和恢复。多个窗口重叠时，最后一个窗口结束后再提醒。
      </p>
      <div v-for="s in windows" :key="s.id" class="ac-rule">
        <div>
          <strong
            >{{
              s.scope === "all"
                ? "全部设备 · 全局维护"
                : s.scope === "rule"
                  ? (rules.find((r) => r.id === s.target)?.name ?? "历史规则")
                  : (forDevice(s.device_id ?? s.target)?.name ?? "不可用设备")
            }}{{ s.scope === "alert" ? " · 单条告警" : "" }}</strong
          ><small>{{ s.actor }} · {{ s.reason || "未填写原因" }}</small>
        </div>
        <div>
          {{ formatTime(s.starts_at) }} —
          {{ formatTime(s.cancelled_at || s.ends_at) }}
        </div>
        <div class="ac-tools">
          <span>{{
            s.cancelled_at || s.ends_at <= Date.now()
              ? "已结束"
              : s.starts_at > Date.now()
                ? "待开始"
                : "静默中"
          }}</span>
          <button
            v-if="
              !s.cancelled_at &&
              s.ends_at > Date.now() &&
              !(device && s.scope === 'all')
            "
            class="text-button"
            @click="change('/alert-silences/' + s.id, 'DELETE', {})"
          >
            提前结束
          </button>
        </div>
      </div>
      <p v-if="!windows.length" class="muted">暂无静默记录</p>
      <small v-if="total > 500">仅列出最近 500 条记录。</small>
    </template>
  </section>
  <div
    v-if="draft && tpl"
    class="ac-mask"
    @click.self="draft = undefined"
    @keydown.esc="draft = undefined"
  >
    <form
      class="ac-drawer"
      @submit.prevent="save(draft)"
      v-dialog-focus
      role="dialog"
      aria-modal="true"
      aria-label="告警规则编辑"
    >
      <header class="ac-bar">
        <h2>{{ draft.id ? "编辑" : "新建" }}规则</h2>
        <button class="text-button" type="button" @click="draft = undefined">
          关闭
        </button>
      </header>
      <div class="ac-form">
        <label
          >监控指标<select
            :value="draft.kind"
            :disabled="!!draft.id"
            @change="create(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="(t, k) in options.templates" :key="k" :value="k">
              {{ t.title }}
            </option>
          </select></label
        >
        <label
          >规则名称<input v-model.trim="draft.name" required maxlength="80"
        /></label>
        <label
          >应用范围<select
            v-model="draft.scope"
            :disabled="
              !!draft.id || !!device || !admin || tpl.target === 'service'
            "
            @change="
              draft.target = '';
              draft.subject = '';
            "
          >
            <option value="device">指定设备</option>
            <option value="group">指定分组</option>
            <option value="all" v-if="draft.scope === 'all'">全部设备</option>
          </select></label
        >
        <label v-if="draft.scope !== 'all'"
          >选择对象<select
            v-model="draft.target"
            required
            :disabled="!!draft.id || !!device"
          >
            <option value="">请选择</option>
            <option
              v-for="d in draft.scope === 'device' ? devices : options.groups"
              :key="d.id"
              :value="d.id"
            >
              {{ d.name }}
            </option>
          </select></label
        >
        <label v-if="draft.scope === 'group'"
          >优先级<input
            type="number"
            min="0"
            max="100"
            v-model.number="draft.priority"
            required
        /></label>
        <label v-if="draft.scope === 'device' && tpl.target !== 'host'"
          >{{ tpl.target === "service" ? "完整服务名" : "指定对象 ID（可选）"
          }}<input
            v-model.trim="draft.subject"
            :disabled="!!draft.id"
            :required="tpl.target === 'service'"
            :placeholder="
              tpl.target === 'service' ? 'nginx.service' : '留空匹配全部对象'
            "
        /></label>
      </div>
      <p v-if="tpl.target === 'mount'" class="notice neutral">
        采集周期决定告警时效，默认 24
        小时。可在磁盘页调整支持的设备，规则不会更改采集计划。
      </p>
      <p v-if="tpl.target === 'service'" class="notice neutral">
        每 30 秒检查一次，适用于持续运行的 systemd
        单元。已有同单元健康检查时请复用原检查。
      </p>
      <div class="ac-form">
        <template v-if="tpl.unit">
          <label
            >{{ tpl.low ? "低于或等于" : "高于或等于" }}（{{ tpl.unit }}）<input
              type="number"
              min="0"
              step="any"
              v-model.number="draft.warning"
              required
          /></label>
          <label class="ac-check"
            ><input
              type="checkbox"
              :checked="draft.critical !== null"
              @change="
                draft.critical =
                  draft.critical === null
                    ? (tpl.critical ??
                      (tpl.low ? draft.warning / 2 : draft.warning * 2))
                    : null
              "
            />启用严重阈值</label
          >
          <label v-if="draft.critical !== null"
            >严重阈值（{{ tpl.unit }}）<input
              type="number"
              step="any"
              min="0"
              v-model.number="draft.critical"
              required
          /></label>
          <label
            >恢复到{{ tpl.low ? "高于" : "低于" }}（{{ tpl.unit }}）<input
              type="number"
              min="0"
              step="any"
              v-model.number="draft.recover"
              required
          /></label>
        </template>
        <label v-if="!tpl.unit || draft.critical === null"
          >级别<select v-model="draft.level">
            <option value="warning">警告</option>
            <option value="critical">严重</option>
          </select></label
        >
        <template v-if="tpl.mode !== 'source'">
          <label
            >触发持续{{ tpl.mode === "samples" ? "次数" : "秒数"
            }}<input
              type="number"
              :min="tpl.mode === 'samples' ? 1 : 0"
              v-model.number="draft.trigger_for"
              required
          /></label>
          <label
            >恢复持续{{ tpl.mode === "samples" ? "次数" : "秒数"
            }}<input
              type="number"
              :min="tpl.mode === 'samples' ? 1 : 0"
              v-model.number="draft.recover_for"
              required
          /></label>
        </template>
        <label
          >重复提醒<select v-model.number="draft.repeat_minutes">
            <option :value="0">关闭</option>
            <option v-for="[n, l] in spans" :key="n" :value="n">{{ l }}</option>
          </select></label
        >
        <label class="ac-check"
          ><input
            type="checkbox"
            v-model="draft.notify_recovery"
          />恢复提醒</label
        >
        <label class="ac-check"
          ><input type="checkbox" v-model="draft.enabled" />启用规则</label
        >
      </div>
      <div class="ac-evidence">
        <strong>{{ threshold(draft, tpl) }}</strong>
        <p>
          覆盖 {{ preview.count }} 台 · 当前支持 {{ preview.supported }} 台 ·
          待连接或采样 {{ preview.pending }} 台 · 不支持
          {{ preview.count - preview.supported - preview.pending }} 台
        </p>
        <p v-if="preview.conflict" class="ac-warn">
          已有同范围同优先级规则，请编辑原规则或调整优先级。
        </p>
        <small v-if="draft.id"
          >保存会结束此规则的活动告警，之后以新采样重新判断。</small
        >
      </div>
      <p v-if="message" class="notice warning" role="alert">{{ message }}</p>
      <div class="ac-tools">
        <button class="button primary" :disabled="busy || preview.conflict">
          保存规则</button
        ><button
          type="button"
          class="button secondary"
          @click="draft = undefined"
        >
          取消
        </button>
      </div>
    </form>
  </div>
</template>
