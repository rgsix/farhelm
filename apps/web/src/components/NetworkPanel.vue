<script setup lang="ts">
import {
  computed,
  ref,
  shallowRef,
  watch,
  onBeforeUnmount,
  defineAsyncComponent,
} from "vue";
import { api } from "../api/client";
import type {
  Device,
  User,
  NetworkProbeResponse,
  HealthResponse,
  Permission,
} from "../api/types";
import { formatTime, hasPermission } from "../model";
import { display, type Period } from "../resource-history";
import type { DetailPage } from "../navigation";
import {
  statuses,
  probeStatus,
  networkError,
  conclusion,
  type Owner,
  type NicSample,
  expireSshSnapshot,
  type Sockets,
  type Links,
  type Mapping,
  type Runs,
} from "../network";
import NetworkSockets from "./NetworkSockets.vue";
import NetworkProbesPanel from "./NetworkProbesPanel.vue";
import NetworkDiagnostics from "./NetworkDiagnostics.vue";
import DeviceNetworkPanel from "./DeviceNetworkPanel.vue";
const ResourceHistory = defineAsyncComponent(
  () => import("./ResourceHistory.vue"),
);
const ResourceInventory = defineAsyncComponent(
  () => import("./ResourceInventory.vue"),
);
const props = defineProps<{
  device: Device;
  user: User;
  tab: DetailPage;
  initial?: string;
}>();
const emit = defineEmits<{
  navigate: [tab: DetailPage];
  process: [owner: Owner];
  service: [unit: string];
  health: [];
}>();
const period = defineModel<Period>({ required: true });
const base = "/devices/" + encodeURIComponent(props.device.id);
const can = (p: Permission) => hasPermission(props.user, p, props.device.id);
const ssh = computed(() => props.device.connection_kind === "ssh");
const pages = computed(
  () =>
    [
      ["network", "网络概览", true],
      ["interfaces", "网卡", can("metrics.read")],
      ["listeners", "监听端口", can("network.inspect")],
      ["connections", "连接统计", can("network.inspect")],
      ["diagnostics", "网络诊断", true],
      ["network-probes", "探测配置", !ssh.value],
      ["network-records", "事件记录", true],
    ] as const,
);
const links = shallowRef<Links>(),
  summary = shallowRef<Sockets>(),
  nic = shallowRef<NicSample>(),
  relaySince = ref<number>(),
  probe = shallowRef<NetworkProbeResponse>(),
  health = shallowRef<HealthResponse>(),
  mappings = shallowRef<Mapping[]>([]),
  runs = shallowRef<Runs>();
const alerts = ref<string[]>([]),
  busy = ref(false),
  startPort = ref<number>(),
  collecting = ref(false);
if (ssh.value)
  expireSshSnapshot(
    summary,
    () => (alerts.value = ["SSH 快照已过期，请重新采集。"]),
  );
const filter = ref("");
type Events = {
  sources: string[];
  items: { at: number; subject: string; state: string; source: string }[];
};
const timeline = shallowRef<Events>();
const eventPage = ref(1);
const eventPages = computed(() =>
  Math.max(1, Math.ceil((timeline.value?.items.length ?? 0) / 10)),
);
watch(filter, () => {
  eventPage.value = 1;
  timeline.value = undefined;
});
watch(eventPages, (n) => {
  eventPage.value = Math.min(eventPage.value, n);
});
const eventGroups = computed(() => {
  const byDay = new Map<string, Events["items"]>();
  const start = (eventPage.value - 1) * 10;
  for (const item of timeline.value?.items.slice(start, start + 10) ?? []) {
    const day = new Date(item.at).toLocaleDateString();
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day)!.push(item);
  }
  return Array.from(byDay);
});
const sources: Record<string, string> = {
  agent: "Agent 断线",
  probe: "网络探测",
  health: "业务状态",
  route: "连接路径",
  mapping: "平台映射",
  service: "服务操作申请",
};
const route = computed(() =>
  ssh.value
    ? props.device.network_route?.ssh
    : props.device.network_route?.agent,
);
const metrics = computed(() =>
  ["current", "snapshot"].includes(props.device.host?.status ?? "")
    ? props.device.host?.metrics
    : null,
);
const details = computed(() => links.value?.details);
const tcp = computed(() =>
  Object.entries(summary.value?.counts ?? {})
    .filter(([k]) => !["CONNECTED", "BOUND"].includes(k))
    .sort((a, b) => b[1] - a[1]),
);
const total = computed(() => tcp.value.reduce((s, [, n]) => s + n, 0));
const latest = computed(() => runs.value?.items[0]);
const path = (s: string) =>
  s
    .split("/")
    .map((k) => statuses[k] ?? k)
    .join(" · ");
let generation = 0,
  timer = 0;
function navigate(tab: DetailPage, port?: number) {
  startPort.value = port;
  emit("navigate", tab);
}
async function refresh() {
  const rev = ++generation;
  if (document.hidden) return;
  window.clearTimeout(timer);
  if (props.tab === "network-probes") {
    busy.value = false;
    return;
  }
  busy.value = true;
  const jobs: Promise<void>[] = [],
    messages: string[] = [];
  function fetch<T>(
    label: string,
    url: string,
    show: (d: T | undefined) => void,
  ) {
    jobs.push(
      api
        .request<T>(base + url)
        .then((d) => {
          if (generation === rev) show(d);
        })
        .catch((e) => {
          if (generation === rev) {
            show(undefined);
            messages.push(label + " · " + networkError(e));
          }
        }),
    );
  }
  const tab = props.tab,
    home = tab === "network",
    context = home || tab === "diagnostics" || tab === "listeners";
  if ((context || tab === "network-records") && !ssh.value) {
    fetch<NetworkProbeResponse>(
      "网络探测",
      "/network-probes",
      (v) => (probe.value = v),
    );
    fetch<HealthResponse>(
      "健康检查",
      "/health-checks",
      (v) => (health.value = v),
    );
  }
  if (context && props.user.role === "admin")
    fetch<{ mappings: Mapping[] }>(
      "平台映射",
      "/tcp-mappings",
      (v) => (mappings.value = v?.mappings ?? []),
    );
  if (can("network.inspect") && tab !== "network-records") {
    if (!ssh.value && tab !== "connections")
      fetch<Links>("链路", "/network/overview", (v) => (links.value = v));
    if (home || tab === "diagnostics")
      fetch<Sockets>(
        "套接字",
        "/network/connections/summary",
        (v) => (summary.value = v),
      );
  }
  if (tab === "diagnostics" && !ssh.value) {
    if (can("metrics.read"))
      fetch<NicSample>("网卡", "/metrics/interfaces", (v) => (nic.value = v));
    if (route.value?.easytier.state === "relay")
      fetch<Events>("连接路径", "/network/timeline?source=route", (v) => {
        const [last, prev] =
          v?.items.filter((e) => e.subject === "agent") ?? [];
        relaySince.value =
          last?.state.endsWith("/relay") && prev?.state.endsWith("/p2p")
            ? last.at
            : undefined;
      });
    else relaySince.value = undefined;
  }
  if ((home || tab === "diagnostics") && can("network.diagnose"))
    fetch<Runs>("诊断", "/network/diagnostics", (v) => (runs.value = v));
  if (tab === "network-records")
    fetch<Events>(
      "时间线",
      "/network/timeline" + (filter.value ? "?source=" + filter.value : ""),
      (v) => (timeline.value = v),
    );
  await Promise.all(jobs);
  if (rev !== generation) return;
  alerts.value = messages;
  busy.value = false;
  if (!ssh.value || tab === "network-records")
    timer = window.setTimeout(refresh, home ? 10000 : 15000);
}
async function collect() {
  collecting.value = true;
  try {
    summary.value = await api.request<Sockets>(base + "/network/collect", {
      method: "POST",
      body: { v: 1 },
      timeoutMs: 25000,
    });
    await refresh();
  } catch (e) {
    alerts.value = [networkError(e)];
  } finally {
    collecting.value = false;
  }
}
function resume() {
  if (!document.hidden) void refresh();
}
watch(
  [() => props.tab, filter, () => props.device.control_online],
  () => {
    alerts.value = [];
    void refresh();
  },
  { immediate: true },
);
document.addEventListener("visibilitychange", resume);
onBeforeUnmount(() => {
  generation++;
  clearTimeout(timer);
  document.removeEventListener("visibilitychange", resume);
});
</script>
<template>
  <section class="network-view" aria-label="设备网络">
    <nav aria-label="网络页面" class="net-nav">
      <template v-for="[key, label, visible] in pages" :key="key"
        ><button
          v-if="visible"
          :aria-current="key === tab ? 'page' : undefined"
          @click="navigate(key)"
        >
          {{ label }}
        </button></template
      >
    </nav>
    <template v-if="pages.some(([key, , visible]) => key === tab && visible)">
      <div
        v-if="
          tab === 'network' ||
          tab === 'diagnostics' ||
          tab === 'network-records'
        "
        class="net-bar"
      >
        <div class="net-tools">
          <strong>{{
            ssh
              ? "SSH 手动快照"
              : device.control_online
                ? "Agent 在线"
                : "Agent 离线"
          }}</strong>
          <button
            class="text-button"
            v-if="!ssh"
            @click="navigate('network-probes')"
          >
            网络探测 ·
            {{
              probe && !probe.config.targets.length
                ? "未配置"
                : probeStatus(probe)
            }}
            ›
          </button>
          <button class="text-button" v-if="!ssh" @click="emit('health')">
            业务 ·
            {{
              !health
                ? "等待读取"
                : !health.checks.length
                  ? "未配置"
                  : !health.checks.some((c) => c.enabled)
                    ? "已停用"
                    : device.business_healthy == null
                      ? "未检测"
                      : device.business_healthy
                        ? "健康"
                        : "异常"
            }}
            ›
          </button>
          <span
            >{{ ssh ? "平台 → 设备" : "设备 → 平台" }} ·
            {{
              route
                ? path(route.channel + "/" + route.easytier.state)
                : "尚未检测"
            }}
            {{
              route?.easytier.latency_ms != null
                ? route.easytier.latency_ms + " ms"
                : ""
            }}
            {{ route ? formatTime(route.checked_at) : "" }}</span
          >
        </div>
        <button
          v-if="ssh && can('network.inspect') && tab !== 'network-records'"
          class="button primary small"
          :disabled="collecting"
          @click="collect"
        >
          采集 SSH 网络快照
        </button>
        <button
          v-else
          class="button secondary small"
          :disabled="busy"
          @click="refresh"
        >
          刷新网络数据
        </button>
      </div>
      <p v-for="msg in alerts" :key="msg" class="notice warning" role="status">
        {{ msg }}
      </p>
      <template v-if="tab === 'network'">
        <div class="net-cards">
          <button
            v-if="can('metrics.read')"
            v-for="[key, label] in [
              ['rx_bytes_per_sec', '↓ 下行速率'],
              ['tx_bytes_per_sec', '↑ 上行速率'],
            ] as const"
            :key="key"
            @click="navigate('interfaces')"
          >
            <span>{{ label }}</span
            ><b>{{ display(key, metrics?.[key]) }}</b
            ><small>{{
              device.host?.checked_at
                ? formatTime(device.host.checked_at)
                : "暂无采样"
            }}</small>
          </button>
          <button v-if="can('network.inspect')" @click="navigate('listeners')">
            <span>TCP 监听</span><b>{{ summary?.tcp_listen ?? "—" }}</b
            ><small>UDP 绑定 {{ summary?.udp_bound ?? "—" }}</small>
          </button>
          <button
            v-if="can('network.inspect')"
            @click="navigate('connections')"
          >
            <span>TCP 已建立</span
            ><b>{{ summary ? (summary.counts.ESTABLISHED ?? 0) : "—" }}</b
            ><small>{{
              summary ? formatTime(summary.checked_at) : "暂无快照"
            }}</small>
          </button>
        </div>
        <p
          v-if="summary && (summary.truncated || summary.failed.length)"
          class="notice warning"
        >
          仅显示观察到的套接字，部分数据缺失。{{ summary.failed.join("、") }}
        </p>
        <div class="net-columns" v-if="summary">
          <article class="panel net-block">
            <div class="net-bar">
              <h3>TCP 状态分布</h3>
              <span class="muted">共 {{ total }} 条 · 不含监听</span>
            </div>
            <p class="muted" v-if="!tcp.length">未观察到 TCP 连接。</p>
            <div v-for="[state, n] in tcp" :key="state" class="net-rank">
              <span>{{ state }}</span
              ><span class="net-track"
                ><i :style="{ width: (n / total) * 100 + '%' }" /></span
              ><strong>{{ n }}</strong>
            </div>
          </article>
          <article class="panel net-block">
            <h3>本地端口排行</h3>
            <p class="muted" v-if="!summary.ranked.length">
              未观察到连接或 UDP 绑定。
            </p>
            <button
              class="net-rank"
              v-for="r in summary.ranked.slice(0, 5)"
              :key="r.protocol + r.port"
              @click="navigate('connections', r.port)"
            >
              <span>{{ r.protocol.toUpperCase() }} · {{ r.port }}</span
              ><span class="net-track"
                ><i
                  :style="{
                    width: (r.count / summary.ranked[0]!.count) * 100 + '%',
                  }" /></span
              ><strong>{{ r.count }}</strong>
            </button>
          </article>
        </div>
        <div class="net-columns">
          <article class="panel net-block">
            <div class="net-bar">
              <h3>链路与地址</h3>
              <button
                v-if="can('metrics.read')"
                class="text-button"
                @click="navigate('interfaces')"
              >
                网卡明细 →
              </button>
            </div>
            <div
              class="net-bar"
              v-for="l in details?.links.slice(0, 5)"
              :key="l.index"
            >
              <strong>{{ l.name }}</strong
              ><span>{{ l.addresses.join(" · ") || "未获取地址" }}</span>
            </div>
            <p class="muted" v-if="!details?.links.length">
              {{ device.ip_addresses?.join(" · ") || "暂无网卡地址" }}
            </p>
            <small v-if="links"
              >{{ statuses[links.status] }}
              {{ details ? formatTime(details.checked_at) : "" }}</small
            >
          </article>
          <article class="panel net-block">
            <div class="net-bar">
              <h3>诊断与业务</h3>
              <button class="text-button" @click="navigate('diagnostics')">
                查看诊断 →
              </button>
            </div>
            <p v-if="latest">
              {{ formatTime(latest.started_at) }} · {{ conclusion(latest) }}
            </p>
            <p v-else class="muted">暂无可见的即时诊断记录。</p>
            <button class="text-button" v-if="!ssh" @click="emit('health')">
              健康检查 ·
              {{ health?.checks.filter((c) => c.enabled).length ?? "—" }} 项启用
            </button>
          </article>
        </div>
        <ResourceHistory
          v-if="can('metrics.read') && !ssh"
          kind="traffic"
          :device="device.id"
          :offline="!device.control_online"
          v-model="period"
        />
      </template>
      <template v-if="tab === 'interfaces'">
        <article v-if="links" class="panel net-block">
          <div class="net-bar">
            <h3>默认路由</h3>
            <small
              >{{ statuses[links.status] }}
              {{ details ? formatTime(details.checked_at) : "" }}</small
            >
          </div>
          <p
            v-if="details?.routes_partial || details?.partial"
            class="notice warning"
          >
            接口或默认路由信息不完整。
          </p>
          <p v-if="!details?.routes.length" class="muted">暂无可用默认路由。</p>
          <div class="net-bar" v-for="(r, i) in details?.routes" :key="i">
            <strong
              >IPv{{ r.family }} ·
              {{
                details?.links.find((l) => l.index === r.index)?.name ??
                "#" + r.index
              }}</strong
            ><span
              >下一跳 {{ r.gateway ?? "直连或未知" }} · 优先级 {{ r.metric }} ·
              表 {{ r.table }}</span
            >
          </div>
          <small
            >Agent 控制连接本地地址 · {{ details?.source ?? "未知" }}</small
          >
        </article>
        <ResourceInventory
          :device="device"
          kind="interfaces"
          :initial="initial"
          :links="links"
          v-model="period"
        />
      </template>
      <NetworkSockets
        v-if="tab === 'listeners' || tab === 'connections'"
        :key="tab"
        :device="device"
        :user="user"
        :listeners="tab === 'listeners'"
        :initial-port="startPort"
        :links="links"
        :health="health"
        :mappings="mappings"
        @connections="navigate('connections', $event)"
        @process="emit('process', $event)"
        @service="emit('service', $event)"
        @health="emit('health')"
      />
      <ResourceHistory
        v-if="tab === 'connections' && !ssh"
        kind="network"
        :device="device.id"
        :offline="!device.control_online"
        v-model="period"
      />
      <article class="panel net-block" v-if="tab === 'network-probes' && !ssh">
        <NetworkProbesPanel :device="device" :user="user" />
      </article>
      <NetworkDiagnostics
        @probes="navigate('network-probes')"
        v-if="tab === 'diagnostics'"
        :device="device"
        :user="user"
        :links="links"
        :summary="summary"
        :nic="nic"
        :relay-since="relaySince"
        :health="health"
        :probe="probe"
        :runs="runs"
        :mappings="mappings"
        @changed="refresh"
        @health="emit('health')"
        @port="navigate('listeners', $event)"
      />
      <template v-if="tab === 'network-records'">
        <article class="panel net-block">
          <div class="net-bar">
            <h3>网络时间线</h3>
            <select v-model="filter" aria-label="记录来源">
              <option value="">全部来源</option>
              <option v-for="s in timeline?.sources" :key="s" :value="s">
                {{ sources[s] }}
              </option>
            </select>
          </div>
          <p class="muted">
            最多展示最近 100 条。探测和断线使用设备时钟，其他事件使用平台时钟。
          </p>
          <div class="net-tools" v-if="eventPages > 1">
            <button
              class="button secondary small"
              :disabled="eventPage <= 1"
              @click="eventPage--"
            >
              上一页
            </button>
            第 {{ eventPage }} / {{ eventPages }} 页
            <button
              class="button secondary small"
              :disabled="eventPage >= eventPages"
              @click="eventPage++"
            >
              下一页
            </button>
          </div>
          <section v-for="[day, items] in eventGroups" :key="day">
            <h4>{{ day }}</h4>
            <div class="net-event" v-for="(item, i) in items" :key="i">
              <time>{{ formatTime(item.at) }}</time
              ><strong>{{ sources[item.source] }}</strong
              ><span
                >{{
                  item.source === "route"
                    ? item.subject === "agent"
                      ? "设备 → 平台"
                      : "平台 → 设备"
                    : (health?.checks.find((c) => c.id === item.subject)
                        ?.name ?? item.subject)
                }}
                · {{ path(item.state) }}</span
              >
            </div>
          </section>
          <p v-if="timeline && !timeline.items.length" class="muted">
            暂无可见的状态变化。
          </p>
        </article>
        <DeviceNetworkPanel v-if="!ssh" :device="device" :user="user" inline />
      </template>
      <article
        v-if="
          user.role === 'admin' &&
          mappings.length &&
          ['network', 'listeners', 'diagnostics'].includes(tab)
        "
        class="panel net-block"
      >
        <h3>平台 TCP 映射</h3>
        <p class="muted">
          平台正在监听只说明转发入口已打开，后端可用性需单独确认。
        </p>
        <div v-for="m in mappings" :key="m.name" class="net-bar">
          <strong>{{ m.name }} · {{ statuses[m.status] }}</strong
          ><span class="mono"
            >{{ m.listen_host }}:{{ m.listen_port }} → {{ m.target_host }}:{{
              m.target_port
            }}</span
          ><span>{{ m.connections }} 个连接</span>
        </div>
      </article>
    </template>
    <p v-else class="notice warning">当前账号无权查看此网络页面。</p>
  </section>
</template>
<style src="./network.css"></style>
