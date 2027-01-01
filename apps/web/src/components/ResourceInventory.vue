<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from "vue";
import type { Links } from "../network";
import type { Device } from "../api/types";
import { formatTime } from "../model";
import { display, type Period } from "../resource-history";
import {
  diskForMount,
  useInventory,
  type Resource,
} from "../composables/useInventory";
const ResourceHistory = defineAsyncComponent(
  () => import("./ResourceHistory.vue"),
);
const props = defineProps<{
  device: Device;
  kind: "interfaces" | "disks";
  links?: Links;
  initial?: string;
  deviceName?: string;
}>();
const period = defineModel<Period>({ required: true });
type Item = Resource & {
  kind?: string;
  device?: string;
  index?: number;
  state?: string;
  up?: boolean | null;
  mtu?: number;
  addresses?: string[];
  aggregate?: boolean;
  rx_bytes?: string;
  tx_bytes?: string;
  rx_errors_total?: string;
  tx_errors_total?: string;
  rx_dropped_total?: string;
  tx_dropped_total?: string;
  rx_bytes_per_sec?: number;
  tx_bytes_per_sec?: number;
  rx_packets_per_sec?: number;
  tx_packets_per_sec?: number;
  read_bytes_per_sec?: number;
  write_bytes_per_sec?: number;
  read_iops?: number;
  write_iops?: number;
  read_ms?: number;
  write_ms?: number;
  busy_percent?: number;
};
const ssh = computed(() => props.device.connection_kind === "ssh");
const net = props.kind === "interfaces";
const { inventory, selected, current, historic, error } = useInventory<Item>(
  props.device.id,
  props.kind,
  () => (ssh.value ? props.device.host?.checked_at : props.device.host?.status),
  props.initial,
  props.deviceName,
);
const matchedDisk = computed(() =>
  inventory.value && props.deviceName && !net
    ? diskForMount(inventory.value.items, props.deviceName)
    : undefined,
);
const expand = ref(false);
const veth = computed(
  () => inventory.value?.items.filter((i) => i.kind === "veth").length ?? 0,
);
const query = ref(""),
  kindFilter = ref(""),
  linkState = ref(""),
  sort = ref("");
const extension = (v: Item) =>
  props.links?.status === "current"
    ? props.links.details?.links.find(
        (l) => l.name === v.name && l.index === v.index,
      )
    : undefined;
function usage(v: Item) {
  const speed = extension(v)?.speed_mbps;
  const percent = (n?: number) =>
    n == null || !speed ? "—" : ((n * 800) / speed / 1e6).toFixed(2) + "%";
  return percent(v.rx_bytes_per_sec) + " / " + percent(v.tx_bytes_per_sec);
}
function weight(v: Item) {
  if (sort.value === "speed")
    return (v.rx_bytes_per_sec ?? 0) + (v.tx_bytes_per_sec ?? 0);
  if (sort.value === "errors")
    return BigInt(v.rx_errors_total ?? 0) + BigInt(v.tx_errors_total ?? 0);
  return BigInt(v.rx_bytes ?? 0) + BigInt(v.tx_bytes ?? 0);
}
const visible = computed(() => {
  const needle = query.value.trim().toLowerCase();
  const list = inventory.value?.items.filter(
    (i) =>
      (!kindFilter.value || i.kind === kindFilter.value) &&
      (!linkState.value || (i.state ?? "unknown") === linkState.value) &&
      (!needle ||
        [
          i.name,
          ...(i.addresses ?? []),
          ...(extension(i)?.addresses ?? []),
        ].some((x) => x.toLowerCase().includes(needle))) &&
      (i.kind !== "veth" ||
        expand.value ||
        kindFilter.value === "veth" ||
        needle ||
        selected.value === i.id),
  );
  return sort.value
    ? list?.sort((a, b) =>
        weight(a) === weight(b) ? 0 : weight(a) > weight(b) ? -1 : 1,
      )
    : list;
});
const status: Record<string, string> = {
  waiting: "等待 Agent 采样",
  unsupported: "当前采集端未提供明细",
  current: "Agent 实时采集",
  snapshot: "SSH 单次快照",
  on_demand: "点击上方「采集快照」读取数据",
  offline: "Agent 离线",
  stale: "快照已过期",
};
const kinds: Record<string, string> = {
  physical: "物理网卡",
  unknown: "类型未知",
  bridge: "网桥",
  veth: "veth",
  tunnel: "隧道",
  bond: "绑定接口",
  wireless: "无线",
};
const removed = computed(
  () => inventory.value?.status === "current" && !inventory.value.truncated,
);
const bytes = (value?: string) =>
  value === undefined ? "—" : display("total_bytes", Number(value));
</script>
<template>
  <section
    class="panel inventory"
    :aria-label="net ? '网卡明细' : '块设备明细'"
  >
    <header class="tools">
      <h3>{{ net ? "网卡明细" : "块设备明细" }}</h3>
      <span v-if="inventory" class="muted"
        >{{ status[inventory.status ?? "waiting"] }}
        {{
          inventory.checked_at ? " · " + formatTime(inventory.checked_at) : ""
        }}</span
      >
    </header>
    <p class="muted">
      {{
        net
          ? "默认排除回环接口。网桥、隧道和容器接口可能重复计算同一份流量，统计仅供排查。"
          : "只统计整盘和映射设备。整机吞吐仅汇总可识别的底层设备，忙碌时间不能单独判断饱和。"
      }}
    </p>
    <p v-if="error" class="notice warning" role="alert">{{ error }}</p>
    <template v-if="inventory">
      <p v-if="inventory.truncated" class="notice warning">
        明细可能不完整，存在被截断或无法识别的设备。
      </p>
      <p v-if="!inventory.items.length" class="notice neutral">
        {{
          inventory.status === "unsupported" && !ssh
            ? "升级 Agent 后可查看明细。"
            : "当前没有可用的设备明细。"
        }}
      </p>
      <div class="tools">
        <template v-if="net">
          <input
            v-model="query"
            type="search"
            aria-label="搜索网卡"
            placeholder="网卡名称或 IP"
          />
          <select v-model="kindFilter" aria-label="网卡类型">
            <option value="">全部类型</option>
            <option v-for="(label, key) in kinds" :key="key" :value="key">
              {{ label }}
            </option>
          </select>
          <select v-model="linkState" aria-label="链路状态">
            <option value="">全部状态</option>
            <option
              v-for="s in new Set(
                inventory.items.map((i) => i.state ?? 'unknown'),
              )"
              :key="s"
            >
              {{ s }}
            </option>
          </select>
          <select v-model="sort" aria-label="网卡排序">
            <option value="">默认排序</option>
            <option value="speed">实时速率最高</option>
            <option value="bytes">累计流量最多</option>
            <option value="errors">累计错误最多</option>
          </select>
        </template>
        <button
          v-if="veth > 0"
          class="text-button"
          :aria-expanded="expand"
          @click="expand = !expand"
        >
          {{ expand ? "折叠" : "展开" }} {{ veth }} 个 veth
        </button>
        <label v-if="inventory.removed.length"
          >历史对象
          <select v-model="selected">
            <option v-for="v in inventory.items" :key="v.id" :value="v.id">
              {{ v.name }}
            </option>
            <option v-for="v in inventory.removed" :key="v.id" :value="v.id">
              {{ v.name }} · {{ removed ? "已移除" : "历史" }} ·
              {{ formatTime(v.checked_at) }}
            </option>
          </select></label
        >
      </div>
      <p v-if="inventory.items.length && !visible?.length" class="muted">
        没有符合筛选的网卡。
      </p>
      <p v-if="deviceName && !net" class="field-hint">
        {{
          matchedDisk
            ? "/dev/" +
              deviceName +
              " 对应 " +
              matchedDisk.name +
              "，读数为整盘统计。"
            : "未能关联 /dev/" + deviceName + "，请手动选择块设备。"
        }}
      </p>
      <div class="inventory-grid">
        <button
          v-for="v in visible"
          :key="v.id"
          :aria-pressed="v.id === selected"
          @click="selected = v.id"
        >
          <template v-if="net">
            <strong
              >{{ v.name }}
              <small>#{{ v.index }} · {{ kinds[v.kind!] }}</small></strong
            >
            <small
              >{{
                v.up == null ? "启用状态未知" : v.up ? "已启用" : "未启用"
              }}
              · 链路 {{ v.state ?? "未知" }} · MTU {{ v.mtu ?? "—" }}</small
            >
            <span class="mono">{{
              extension(v)?.addresses.join(" · ") ||
              v.addresses?.join(" · ") ||
              "未获取 IP 地址"
            }}</span>
            <dl>
              <template v-if="extension(v)">
                <dt>MAC</dt>
                <dd>{{ extension(v)?.mac ?? "未知" }}</dd>
                <dt>协商速率</dt>
                <dd>
                  {{
                    extension(v)?.speed_mbps
                      ? extension(v)?.speed_mbps + " Mbps"
                      : "未知"
                  }}
                  ·
                  {{
                    extension(v)?.duplex === "full"
                      ? "全双工"
                      : extension(v)?.duplex === "half"
                        ? "半双工"
                        : "双工未知"
                  }}
                </dd>
                <dt>收 / 发占用率</dt>
                <dd>{{ usage(v) }}</dd>
              </template>
              <dt>接收 / 发送</dt>
              <dd>
                {{ display("rx_bytes_per_sec", v.rx_bytes_per_sec) }} /
                {{ display("tx_bytes_per_sec", v.tx_bytes_per_sec) }}
              </dd>
              <dt>收包 / 发包</dt>
              <dd>
                {{ display("rx_packets_per_sec", v.rx_packets_per_sec) }} /
                {{ display("tx_packets_per_sec", v.tx_packets_per_sec) }}
              </dd>
              <dt>累计收 / 发</dt>
              <dd :title="v.rx_bytes + ' B / ' + v.tx_bytes + ' B'">
                {{ bytes(v.rx_bytes) }} / {{ bytes(v.tx_bytes) }}
              </dd>
              <dt>错误收 / 发</dt>
              <dd>{{ v.rx_errors_total }} / {{ v.tx_errors_total }}</dd>
              <dt>丢弃收 / 发</dt>
              <dd>{{ v.rx_dropped_total }} / {{ v.tx_dropped_total }}</dd>
            </dl>
          </template>
          <template v-else>
            <strong
              >{{ v.name }}
              <small
                >{{ v.device }} ·
                {{ v.aggregate ? "底层设备" : "单独展示" }}</small
              ></strong
            >
            <dl>
              <dt>读取 / 写入</dt>
              <dd>
                {{ display("read_bytes_per_sec", v.read_bytes_per_sec) }} /
                {{ display("write_bytes_per_sec", v.write_bytes_per_sec) }}
              </dd>
              <dt>读写 IOPS</dt>
              <dd>
                {{ display("read_iops", v.read_iops) }} /
                {{ display("write_iops", v.write_iops) }}
              </dd>
              <dt>平均读写耗时</dt>
              <dd>
                {{ display("read_ms", v.read_ms) }} /
                {{ display("write_ms", v.write_ms) }}
              </dd>
              <dt>忙碌时间</dt>
              <dd>{{ display("busy_percent", v.busy_percent) }}</dd>
            </dl>
          </template>
        </button>
      </div>
      <p v-if="ssh" class="field-hint">
        SSH 读数来自单次手动采集，不持续轮询远端，也不生成连续趋势。
      </p>
      <p v-else-if="selected">
        查看趋势 · {{ current?.name ?? historic?.name }}
        {{ historic ? (removed ? "（已移除）" : "（历史对象）") : "" }}
      </p>
    </template>
  </section>
  <ResourceHistory
    v-if="selected && !ssh"
    :key="selected"
    v-model="period"
    :kind="kind"
    :device="device.id"
    :resource="selected"
    :offline="!!historic"
  />
</template>
<style scoped>
.inventory {
  display: grid;
  gap: 12px;
  padding: 20px;
  grid-template-columns: minmax(0, 1fr);
  overflow-wrap: anywhere;
}
.tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.tools:empty {
  display: none;
}
.inventory-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(310px, 100%), 1fr));
  gap: 12px;
}
.inventory-grid button {
  padding: 15px;
  min-width: 0;
  border: 1px solid var(--border);
  background: white;
  border-radius: 10px;
  color: inherit;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.inventory-grid button[aria-pressed="true"] {
  border-color: var(--teal);
  background: #f0faf8;
}
.inventory-grid button:hover {
  border-color: var(--teal);
}
strong {
  font-size: 16px;
}
small {
  font-weight: 400;
  font-size: 12px;
  color: #516373;
}
label,
select {
  min-width: 0;
  max-width: 100%;
}
dl {
  display: grid;
  width: 100%;
  grid-template-columns: auto 1fr;
  gap: 6px 12px;
  margin: 5px 0 0;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
dt {
  color: #526479;
}
dd {
  margin: 0;
  text-align: right;
}
@media (max-width: 600px) {
  .inventory {
    padding: 12px;
  }
  .inventory-grid button {
    padding: 11px;
  }
}
</style>
