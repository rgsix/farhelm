<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api } from "../api/client";
import { hasPermission, formatTime } from "../model";
import { copyText } from "../clipboard";
import type {
  Device,
  HealthResponse,
  NetworkProbeResponse,
  User,
} from "../api/types";
import {
  localPort,
  networkError,
  conclusion,
  statuses,
  type Links,
  type NicSample,
  diagnosticSummary,
  observe,
  repeated,
  literalHost,
  type Sockets,
  type Runs,
  type Run,
  type Mapping,
  localTarget,
} from "../network";
const props = defineProps<{
  device: Device;
  user: User;
  probe?: NetworkProbeResponse;
  health?: HealthResponse;
  summary?: Sockets;
  links?: Links;
  nic?: NicSample;
  relaySince?: number;
  runs?: Runs;
  mappings: Mapping[];
}>();
const emit = defineEmits<{
  probes: [];
  changed: [];
  health: [];
  port: [port: number];
}>();
const base = "/devices/" + encodeURIComponent(props.device.id) + "/network";
const ssh = props.device.connection_kind === "ssh";
const can = (
  p:
    "network.manage" | "network.inspect" | "network.diagnose" | "health.manage",
) => hasPermission(props.user, p, props.device.id);
const labels: Record<string, string> = {
  dns: "DNS 解析",
  tcp: "TCP 建连",
  tls: "TLS 校验",
  http: "HTTP 响应",
  health: "业务判定",
  complete: "执行完成",
  running: "执行中",
  timeout: "超时",
  unknown: "结果未知",
  changed: "配置已变更",
  unavailable: "无法执行",
};
function name(url: string) {
  try {
    const u = new URL(url);
    return u.protocol + "//" + u.host;
  } catch {
    return "已配置目标";
  }
}
const targets = computed(() => {
  const p = props.probe?.config,
    h = props.health;
  return [
    ...(p?.enabled
      ? p.targets.map((url, i) => ({
          kind: "probe",
          target: String(i),
          label: "探测 " + (i + 1) + " · " + name(url),
          revision: p.revision,
        }))
      : []),
    ...(can("health.manage") && h
      ? h.checks
          .filter((c) => c.enabled && c.probe.kind !== "systemd")
          .map((c) => ({
            kind: "health",
            target: c.id,
            label: "业务 · " + c.name,
            revision: h.revision,
          }))
      : []),
  ];
});
const key = (t: { kind: string; target: string; revision: number }) =>
  [t.kind, t.target, t.revision].join("/");
const selected = ref(""),
  running = ref(false),
  message = ref(""),
  picked = ref("");
watch(
  () => targets.value.map(key).join(","),
  () => {
    selected.value = targets.value[0] ? key(targets.value[0]) : "";
  },
  { immediate: true },
);
const current = computed(
  () =>
    props.runs?.items.find((r) => r.id === picked.value) ??
    props.runs?.items[0],
);
const previous = computed(() =>
  props.runs?.items.find(
    (r) =>
      current.value &&
      key(r) === key(current.value) &&
      r.started_at < current.value.started_at,
  ),
);
async function run() {
  const target = targets.value.find((t) => key(t) === selected.value);
  if (!target || running.value) return;
  running.value = true;
  message.value = "";
  try {
    const { kind, revision, target: id } = target;
    const r = await api.request<Runs>(base + "/diagnostics", {
      method: "POST",
      body: { v: 1, kind, revision, target: id },
      timeoutMs: 18000,
    });
    picked.value = r.items[0]?.id ?? "";
  } catch (e) {
    message.value = networkError(e);
  } finally {
    running.value = false;
    emit("changed");
  }
}
async function copy(r: Run) {
  try {
    await copyText(diagnosticSummary(r));
    message.value = "已复制脱敏摘要";
  } catch {
    message.value = "复制失败";
  }
}
function download(r: Run) {
  const a = document.createElement("a");
  const url = URL.createObjectURL(
    new Blob([diagnosticSummary(r)], { type: "text/plain;charset=utf-8" }),
  );
  a.href = url;
  a.download = "farhelm-network-" + r.started_at + ".txt";
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const tcpHistory = ref<ReturnType<typeof observe>>([]),
  drops = ref<ReturnType<typeof observe>>([]);
watch(
  () => props.summary,
  (s) => {
    tcpHistory.value =
      !ssh && s && !s.truncated && !s.failed.length
        ? observe(tcpHistory.value, s.checked_at, {
            close: s.counts.CLOSE_WAIT ?? 0,
          })
        : [];
  },
  { immediate: true },
);
watch(
  () => props.nic,
  (s) => {
    if (ssh || !s?.checked_at || s.status !== "current" || s.truncated) {
      drops.value = [];
      return;
    }
    const values: Record<string, number> = {};
    for (const item of s.items)
      if (item.rx_dropped != null && item.tx_dropped != null)
        values[item.id] = item.rx_dropped + item.tx_dropped;
    drops.value = observe(drops.value, s.checked_at, values);
  },
  { immediate: true },
);
const dropping = computed(
  () =>
    props.nic?.items
      .filter((i) => repeated(drops.value, i.id))
      .map((i) => i.name) ?? [],
);
const outage = computed(() =>
  props.probe?.events?.find(
    (e) =>
      !e.platform_connected &&
      e.status === "platform_unreachable" &&
      e.results.length &&
      e.results.every((p) => p.reachable),
  ),
);
const alternate = computed(() => {
  const p = props.probe,
    r = current.value;
  return (
    p?.result_fresh &&
    p.result &&
    r?.stages.some((s) => s.reason === "DNS_FAILED") &&
    Math.abs(r.started_at - p.result.observed_at) <= 60000 &&
    p.result.results.some((t) => t.reachable && literalHost(t.target))
  );
});
const expected = computed(() => {
  const ports = new Map<number, string[]>();
  const add = (port: number, label: string) =>
    ports.set(port, [...(ports.get(port) ?? []), label]);
  for (const c of props.health?.checks ?? []) {
    const port = localPort(c, props.device, props.links);
    if (port && c.enabled) add(port, c.name);
  }
  for (const m of props.mappings)
    if (
      m.status === "listening" &&
      localTarget(m.target_host, props.device, props.links)
    )
      add(m.target_port, m.name);
  return [...ports.entries()];
});
const observations = ref<Record<number, string>>({});
async function check(port: number) {
  try {
    const s = await api.request<Sockets>(
      base + "/listeners?protocol=tcp&port=" + port + "&limit=100",
    );
    const incomplete =
      s.truncated ||
      s.failed.some((k) => k.startsWith("tcp")) ||
      s.total > s.items.length;
    observations.value[port] =
      formatTime(s.checked_at) +
      " · " +
      (incomplete
        ? "数据不完整，无法判断监听范围"
        : !s.total
          ? "未观察到预期监听，请核对服务及命名空间"
          : s.items.every((i) => i.scope === "loopback")
            ? "仅回环监听，外部客户端无法直接访问此地址"
            : "观察到本机监听，外部路径仍需验证");
  } catch (e) {
    observations.value[port] = networkError(e);
  }
}
watch(
  () =>
    [
      props.health?.revision,
      props.device.control_online,
      JSON.stringify(expected.value),
    ].join("/"),
  () => (observations.value = {}),
);
</script>
<template>
  <article class="panel net-block">
    <div class="net-bar">
      <h3>诊断依据</h3>
      <button v-if="!ssh" class="text-button" @click="emit('health')">
        健康检查 →
      </button>
    </div>
    <p
      v-if="device.control_online && device.business_healthy === false"
      class="notice warning"
    >
      控制通道在线，业务检查异常。先核对本地监听和应用日志。
    </p>
    <p
      v-if="device.network_route?.agent?.easytier.state === 'relay'"
      class="muted"
    >
      <template v-if="relaySince"
        >{{
          formatTime(relaySince)
        }}
        记录到直连转中继，请对照应用延迟和网络记录。</template
      >
      <template v-else
        >当前路径经过中继。可查看网络记录，核对是否发生过直连切换。</template
      >
    </p>
    <p v-if="outage" class="muted">
      {{ formatTime(outage.observed_at) }}
      控制通道断开时，已配置的探测目标均可达。可核对平台入口和控制路径。
    </p>
    <p v-if="dropping.length" class="notice warning">
      {{ dropping.join("、") }}
      连续三次采样均有新增丢弃，请对照网卡流量和错误数。
    </p>
    <p v-if="ssh" class="muted">纯 SSH 设备仅展示现有观测和手动快照。</p>
    <p v-if="!ssh && !probe?.result_fresh" class="muted">
      没有当前配置的有效网络探测结果。
    </p>
    <div v-if="probe?.result_fresh" class="net-tools">
      <span v-for="(p, i) in probe.result?.results" :key="i"
        >探测 {{ i + 1 }} · {{ p.reachable ? "可达" : "失败" }} ·
        {{ p.duration_ms }} ms</span
      >
    </div>
    <div v-for="c in health?.checks" :key="c.id" class="net-bar">
      <strong>{{ c.name }} · {{ statuses[c.result.status] }}</strong
      ><span>{{ c.result.reason }}</span
      ><small>{{
        c.result.last_checked_at
          ? formatTime(c.result.last_checked_at)
          : "尚无读数"
      }}</small>
    </div>
    <div v-if="summary" class="net-tools">
      <span>快照 {{ formatTime(summary.checked_at) }}</span
      ><span>TCP 监听 {{ summary.tcp_listen }}</span
      ><span>CLOSE_WAIT {{ summary.counts.CLOSE_WAIT ?? 0 }}</span
      ><small>{{
        summary.truncated || summary.failed.length
          ? "仅部分可见"
          : tcpHistory.length < 3
            ? "样本不足，暂不判断趋势"
            : "已观察最近三次快照"
      }}</small>
    </div>
    <p v-if="repeated(tcpHistory, 'close', true)" class="notice warning">
      连续三次快照中 CLOSE_WAIT 逐次增加，请核对进程连接排行和应用日志。
    </p>
    <template v-if="can('network.inspect')"
      ><div v-for="[port, names] in expected" :key="port" class="net-inset">
        <div class="net-bar">
          <button class="text-button" @click="emit('port', port)">
            本地 TCP {{ port }} · {{ names.join("、") }} →</button
          ><button class="button secondary small" @click="check(port)">
            核对监听
          </button>
        </div>
        <p v-if="observations[port]">{{ observations[port] }}</p>
      </div></template
    >
  </article>
  <article class="panel net-block" v-if="can('network.diagnose')">
    <h3>即时诊断</h3>
    <p v-if="!runs?.supported" class="muted">需要在线且支持诊断的 Agent。</p>
    <p v-else-if="!targets.length" class="muted">
      暂无可执行目标。<button
        v-if="!ssh"
        class="text-button"
        @click="emit('probes')"
      >
        {{ can("network.manage") ? "配置探测目标" : "查看探测配置" }}
      </button>
      业务复检另需健康检查管理权限。
    </p>
    <div v-else class="net-tools">
      <select :disabled="running" v-model="selected" aria-label="诊断目标">
        <option v-for="t in targets" :key="key(t)" :value="key(t)">
          {{ t.label }} · v{{ t.revision }}
        </option>
      </select>
      <button
        class="button primary small"
        :disabled="running || !selected"
        @click="run"
      >
        {{ running ? "诊断中…" : "运行诊断" }}
      </button>
      <small>仅检查已启用的配置，最长 15 秒</small>
    </div>
    <p v-if="message" class="notice neutral" role="status">{{ message }}</p>
    <template v-if="current">
      <div class="net-bar">
        <select v-model="picked" aria-label="历史诊断">
          <option value="">最近一次 · 保留 7 天</option>
          <option v-for="r in runs?.items" :value="r.id" :key="r.id">
            {{ formatTime(r.started_at) }} ·
            {{ targets.find((t) => key(t) === key(r))?.label ?? "历史配置" }} ·
            v{{ r.revision }}
          </option>
        </select>
        <button class="text-button" @click="copy(current)">复制脱敏摘要</button>
        <button class="text-button" @click="download(current)">导出摘要</button>
      </div>
      <p v-if="alternate" class="notice warning">
        这次解析失败前后一分钟内，有 IP
        探测成功。可优先检查域名解析，两次检查的目标可能不同。
      </p>
      <div class="net-columns">
        <article
          class="net-inset"
          v-for="(r, i) in previous ? [current, previous] : [current]"
          :key="r.id"
        >
          <strong
            >{{ i ? "上次同目标" : "所选诊断" }} · {{ labels[r.state] }}</strong
          >
          <p>
            {{ formatTime(r.started_at) }} ·
            {{ targets.find((t) => key(t) === key(r))?.label ?? "历史配置" }}
          </p>
          <div v-for="s in r.stages" :key="s.stage" class="net-bar">
            <strong v-if="s.stage === 'http' && s.ok"
              >HTTP 响应 · 已收到</strong
            >
            <strong v-else :class="s.ok ? 'net-ok' : 'net-bad'"
              >{{ labels[s.stage] }} · {{ s.ok ? "通过" : "失败" }}</strong
            >
            <span>{{ s.status ?? s.reason }} · {{ s.duration_ms }} ms</span>
            <small v-if="s.expires_at"
              >证书到期 ·
              {{ new Date(s.expires_at).toLocaleString("zh-CN") }}</small
            >
          </div>
          <p>{{ conclusion(r) }}</p>
        </article>
      </div>
      <small
        >仅列出已测阶段。IP 地址跳过解析，HTTP 耗时含单独建连，TLS
        握手成功不代表业务正常。</small
      >
    </template>
  </article>
</template>
