<script setup lang="ts">
import { computed, ref, shallowRef, watch, onBeforeUnmount } from "vue";
import { api } from "../api/client";
import { formatTime, hasPermission } from "../model";
import type { Device, User, HealthResponse } from "../api/types";
import {
  endpoint,
  networkError,
  localTarget,
  localPort,
  type Sockets,
  expireSshSnapshot,
  type Links,
  type Listener,
  type Mapping,
  type Owner,
} from "../network";
const props = defineProps<{
  device: Device;
  user: User;
  listeners: boolean;
  initialPort?: number;
  health?: HealthResponse;
  mappings: Mapping[];
  links?: Links;
}>();
const emit = defineEmits<{
  process: [owner: Owner];
  service: [unit: string];
  connections: [port: number];
  health: [];
}>();
const ssh = props.device.connection_kind === "ssh";
const path = "/devices/" + encodeURIComponent(props.device.id) + "/network/";
const query = ref({
  port: props.initialPort ? String(props.initialPort) : "",
  q: "",
  protocol: "",
  family: "",
  scope: "",
  state: "",
  sort: props.listeners ? "port" : "count",
  desc: props.listeners ? "0" : "1",
  limit: "20",
});
const data = shallowRef<Sockets>(),
  detail = ref<Listener>(),
  mode = ref("ports"),
  page = ref(1),
  busy = ref(false),
  paused = ref(false),
  error = ref("");
if (ssh)
  expireSshSnapshot(data, () => {
    detail.value = undefined;
    error.value = "SSH 快照已过期，请重新采集。";
  });
const scopes: Record<string, string> = {
  loopback: "回环",
  wildcard: "全部本地地址",
  specific: "指定地址",
};
const owners: Record<string, string> = {
  shared: "共享",
  identified: "已识别",
  hidden: "无查看权限",
  restricted: "账号受限",
  partial: "部分可见",
  unknown: "未知或已退出",
};
const states = [
  "ESTABLISHED",
  "SYN_SENT",
  "SYN_RECV",
  "FIN_WAIT1",
  "FIN_WAIT2",
  "TIME_WAIT",
  "CLOSE_WAIT",
  "LAST_ACK",
  "CLOSING",
  "CLOSE",
  "OTHER",
  "BOUND",
  "CONNECTED",
];
const limit = computed(() => Number(query.value.limit));
const label = computed(() =>
  mode.value === "ports"
    ? "本地端口"
    : mode.value === "peers"
      ? "对端地址和端口"
      : "进程",
);
const links = computed(() =>
  detail.value?.protocol === "tcp"
    ? props.health?.checks.filter(
        (c) => localPort(c, props.device, props.links) === detail.value?.port,
      )
    : [],
);
const mappings = computed(() =>
  detail.value?.protocol === "tcp"
    ? props.mappings.filter(
        (m) =>
          m.target_port === detail.value?.port &&
          localTarget(m.target_host, props.device, props.links),
      )
    : [],
);
let timer = 0,
  revision = 0;
const canPoll = () =>
  !document.hidden &&
  !ssh &&
  !paused.value &&
  !detail.value &&
  page.value === 1;
function schedule() {
  clearTimeout(timer);
  if (canPoll())
    timer = window.setTimeout(
      () => {
        if (canPoll()) void load(false);
      },
      props.listeners ? 10000 : 5000,
    );
}
async function load(pinned = true, collect = false) {
  clearTimeout(timer);
  const rev = ++revision;
  busy.value = true;
  error.value = "";
  try {
    const q = new URLSearchParams({ page: String(page.value) });
    for (const [key, v] of Object.entries(query.value)) if (v) q.set(key, v);
    if (collect)
      await api.request(path + "collect", {
        method: "POST",
        body: { v: 1 },
        timeoutMs: 25000,
      });
    if (rev !== revision) return;
    if (pinned && data.value) q.set("snapshot", data.value.snapshot);
    const view = props.listeners ? "listeners" : "connections/" + mode.value;
    const result = await api.request<Sockets>(path + view + "?" + q);
    if (rev !== revision) return;
    data.value = result;
  } catch (e) {
    if (rev === revision) {
      data.value = undefined;
      detail.value = undefined;
      error.value = networkError(e);
    }
  } finally {
    if (rev === revision) {
      busy.value = false;
      schedule();
    }
  }
}
function fresh() {
  page.value = 1;
  detail.value = undefined;
  void load(false, ssh);
}
function move(n: number) {
  page.value += n;
  detail.value = undefined;
  void load();
}
function choose(r: Listener) {
  if (detail.value?.ref === r.ref) {
    detail.value = undefined;
    schedule();
    return;
  }
  revision++;
  busy.value = false;
  clearTimeout(timer);
  detail.value = r;
}
watch(
  query,
  () => {
    revision++;
    detail.value = undefined;
    page.value = 1;
    busy.value = false;
    clearTimeout(timer);
    timer = window.setTimeout(() => load(), 250);
  },
  { deep: true },
);
watch(mode, () => {
  data.value = undefined;
  page.value = 1;
  void load(false);
});
watch(paused, schedule);
watch(
  () => props.device.control_online,
  () => {
    if (!ssh) {
      detail.value = undefined;
      data.value = undefined;
      page.value = 1;
      void load(false);
    }
  },
);
function resume() {
  if (canPoll()) void load(false);
}
document.addEventListener("visibilitychange", resume);
void load(false);
onBeforeUnmount(() => {
  revision++;
  clearTimeout(timer);
  document.removeEventListener("visibilitychange", resume);
});
</script>
<template>
  <section
    class="panel net-block"
    :aria-label="listeners ? '监听快照' : '连接快照'"
  >
    <header class="net-bar">
      <h3>{{ listeners ? "监听端口" : "连接统计" }}</h3>
      <div class="net-tools">
        <button v-if="!ssh" class="text-button" @click="paused = !paused">
          {{
            paused
              ? "恢复自动刷新"
              : detail || page > 1
                ? "已固定快照"
                : "每 " + (listeners ? 10 : 5) + " 秒刷新 · 暂停"
          }}
        </button>
        <button class="button secondary small" :disabled="busy" @click="fresh">
          {{ ssh ? "采集 SSH 网络快照" : "刷新快照" }}
        </button>
      </div>
    </header>
    <p class="muted" v-if="listeners">
      仅展示采集账号所在网络命名空间。通配监听不能证明外部可达，IPv6
      通配也不保证接受 IPv4。
    </p>
    <p class="muted" v-else>
      TCP 不含监听。UDP 分别统计绑定和已连接套接字。历史中的 CurrEstab 包含
      CLOSE_WAIT。
    </p>
    <div class="net-tools">
      <select v-if="!listeners" v-model="mode" aria-label="统计维度">
        <option value="ports">本地端口排行</option>
        <option
          value="processes"
          v-if="hasPermission(user, 'processes.read', device.id)"
        >
          进程排行
        </option>
        <option
          v-if="!ssh && hasPermission(user, 'network.peers', device.id)"
          value="peers"
        >
          对端排行
        </option>
      </select>
      <input
        type="search"
        v-if="listeners"
        v-model="query.q"
        placeholder="搜索端口、地址、进程、服务"
        aria-label="搜索监听"
      />
      <input
        type="text"
        inputmode="numeric"
        maxlength="5"
        v-model="query.port"
        class="net-port"
        placeholder="本地端口"
        aria-label="本地端口"
      />
      <select v-model="query.protocol" aria-label="协议">
        <option value="">全部协议</option>
        <option value="tcp">TCP</option>
        <option value="udp">UDP</option>
      </select>
      <select v-model="query.family" aria-label="地址族">
        <option value="">全部地址族</option>
        <option value="4">IPv4</option>
        <option value="6">IPv6</option>
      </select>
      <select v-if="listeners" v-model="query.scope" aria-label="绑定范围">
        <option value="">全部范围</option>
        <option v-for="(name, key) in scopes" :key="key" :value="key">
          {{ name }}
        </option>
      </select>
      <select v-else v-model="query.state" aria-label="连接状态">
        <option value="">所有状态</option>
        <option v-for="s in states" :key="s">{{ s }}</option>
      </select>
      <select v-model="query.sort" aria-label="排序字段">
        <option value="port">端口</option>
        <option value="count">数量</option>
        <option value="address">地址或名称</option>
      </select>
      <select v-model="query.desc" aria-label="排序方向">
        <option value="1">降序</option>
        <option value="0">升序</option>
      </select>
    </div>
    <p v-if="error" class="notice warning" role="status">{{ error }}</p>
    <p v-if="busy && !data" class="muted">正在读取套接字…</p>
    <template v-if="data">
      <small
        >{{ formatTime(data.checked_at) }} · {{ data.elapsed_ms }} ms · 观察到
        {{ data.observed }} 个套接字
        <template v-if="listeners">
          · TCP 监听 {{ data.tcp_listen }} · UDP 绑定 {{ data.udp_bound }} ·
          去重端点 {{ data.endpoints }}</template
        ></small
      >
      <p v-if="data.truncated || data.failed.length" class="notice warning">
        数据不完整 · {{ data.failed.join("、") }}
        {{
          data.truncated ? "达到时间或容量限制" : ""
        }}。未观察到的端口可能仍存在。
      </p>
      <p class="muted" v-if="data.owners_partial">
        进程归属仅覆盖当前账号可见的部分文件描述符。
      </p>
      <div v-if="!listeners" class="net-tools">
        <button
          class="net-chip"
          v-for="(n, k) in data.counts"
          :key="k"
          @click="query.state = query.state === String(k) ? '' : String(k)"
        >
          {{ k }} · {{ n }}
        </button>
      </div>
      <div class="net-table">
        <template v-if="listeners">
          <div class="net-line heading">
            <span>协议</span><span>本地端点</span><span>绑定范围</span
            ><span>进程 / 服务</span><span>同端口数量</span>
          </div>
          <template v-for="r in data.items" :key="r.ref">
            <button
              class="net-line"
              :aria-expanded="detail?.ref === r.ref"
              @click="choose(r)"
            >
              <strong>{{ r.protocol.toUpperCase() }} · v{{ r.family }}</strong
              ><span class="mono">{{ endpoint(r.address, r.port) }}</span>
              <span>{{ scopes[r.scope] }}</span
              ><span
                >{{ r.owners[0]?.name || r.services[0] || owners[r.ownership] }}
                {{
                  r.owners.length > 1 ? "等 " + r.owners.length + " 个" : ""
                }}</span
              ><span
                >{{ r.count }} ·
                {{ detail?.ref === r.ref ? "收起" : "详情" }}</span
              >
            </button>
            <article v-if="detail?.ref === r.ref" class="net-inset">
              <div class="net-bar">
                <strong>{{ r.state }} · {{ owners[r.ownership] }}</strong
                ><span v-if="r.protocol === 'tcp'"
                  >监听队列 {{ r.queued ?? "—" }} / {{ r.backlog ?? "—" }}</span
                >
                <button
                  class="text-button"
                  @click="emit('connections', r.port)"
                >
                  查看本地端口 {{ r.port }} 连接 →
                </button>
              </div>
              <p class="muted">
                下列统计按协议和本地端口汇总，不能归因于单个监听实例。
              </p>
              <div class="net-tools">
                <span v-for="(n, k) in r.states" :key="k"
                  >{{ k }} · {{ n }}</span
                >
                <button
                  v-for="o in r.owners"
                  :key="o.ref"
                  class="text-button"
                  :disabled="ssh"
                  @click="emit('process', o)"
                >
                  {{ o.name }} · PID {{ o.pid }} · {{ o.user }}
                </button>
                <button
                  class="text-button"
                  v-for="unit in r.services"
                  :key="unit"
                  @click="emit('service', unit)"
                >
                  {{ unit }} · 服务与日志 →
                </button>
                <button
                  class="text-button"
                  v-for="h in links"
                  :key="h.id"
                  @click="emit('health')"
                >
                  {{ h.name }} · 同端口检查 →
                </button>
                <span v-for="m in mappings" :key="m.name"
                  >同端口映射 · {{ m.name }}</span
                >
              </div>
            </article>
          </template>
        </template>
        <template v-else>
          <div class="net-line grouped heading">
            <span>协议</span><span>{{ label }}</span
            ><span>状态分布</span><span>数量</span>
          </div>
          <div class="net-line grouped" v-for="(r, i) in data.ranked" :key="i">
            <strong>{{ r.protocol.toUpperCase() }}</strong>
            <button
              v-if="r.owner && !ssh"
              class="text-button"
              @click="emit('process', r.owner)"
            >
              {{ r.label }} · {{ r.owner.pid }}</button
            ><span v-else>{{
              mode === "peers" ? endpoint(r.label, r.port) : r.label
            }}</span>
            <div class="net-tools">
              <span v-for="(n, k) in r.states" :key="k">{{ k }} {{ n }}</span>
            </div>
            <b>{{ r.count }}</b>
          </div>
        </template>
      </div>
      <p v-if="!data.total" class="muted">当前筛选下没有观察到匹配项。</p>
      <footer class="net-bar">
        <small>共 {{ data.total }} 项 · 第 {{ page }} 页</small>
        <div class="net-tools">
          <select v-model="query.limit" aria-label="每页数量">
            <option v-for="n in [20, 50, 100]" :key="n" :value="String(n)">
              {{ n }} 项
            </option></select
          ><button
            class="button secondary small"
            :disabled="busy || page === 1"
            @click="move(-1)"
          >
            上一页</button
          ><button
            class="button secondary small"
            :disabled="busy || page * limit >= data.total"
            @click="move(1)"
          >
            下一页
          </button>
        </div>
      </footer>
    </template>
  </section>
</template>
