<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  onBeforeUnmount,
  watch,
  ref,
} from "vue";
import type { ConfigCommand } from "../config-command";
import DeviceWorkbench from "./DeviceWorkbench.vue";
import HostResources from "./HostResources.vue";
import AppIcon, { type IconName } from "./ui/AppIcon.vue";
import AppTabs from "./ui/AppTabs.vue";
import HelpNote from "./ui/HelpNote.vue";
import { api } from "../api/client";
import type { Device, DeviceDisk, User } from "../api/types";
import { formatTime, hasPermission } from "../model";
import { diskBytes, diskPercent } from "../disk";
import { copyText } from "../clipboard";
import { routeHash, type DetailPage } from "../navigation";
import type { Period } from "../resource-history";
const HostConfigPanel = defineAsyncComponent(
  () => import("./HostConfigPanel.vue"),
);
const MountInventory = defineAsyncComponent(
  () => import("./MountInventory.vue"),
);
const supportsShort = ref(false);
const mountId = ref<string>();
const diskName = ref<string>();
function rememberMount(id: string, source?: string) {
  mountId.value = id;
  diskName.value = source?.match(/^\/dev\/([\w.-]+)$/)?.[1];
}
const blockView = computed(() => props.tab === "disk-io");
const NetworkPanel = defineAsyncComponent(() => import("./NetworkPanel.vue"));
const networkView = computed(() =>
  [
    "network",
    "interfaces",
    "listeners",
    "connections",
    "diagnostics",
    "network-records",
    "network-probes",
  ].includes(props.tab ?? ""),
);
const activeTab = computed(() =>
  blockView.value ? "disks" : networkView.value ? "network" : props.tab,
);
const owner = ref<{ pid: number; ref: string }>();
function openOwner(o: { pid: number; ref: string }) {
  processService.value = "";
  owner.value = o;
  emit("navigate", "processes");
}
const mountPeriod = defineModel<Period>("mountPeriod", {
  default: () => ({ range: "7d" }),
});
const ResourceInventory = defineAsyncComponent(
  () => import("./ResourceInventory.vue"),
);
const ResourceHistory = defineAsyncComponent(
  () => import("./ResourceHistory.vue"),
);
const period = defineModel<Period>("period", {
  default: () => ({ range: "1h" }),
});
const props = withDefaults(
  defineProps<{
    device: Device;
    user: User;
    ready?: boolean;
    tab?: DetailPage;
    section?: string;
    alertHint?: { object?: string; unit?: string; sort?: "rss" | "cpu" };
  }>(),
  { ready: true },
);
watch(
  () => props.tab,
  (tab) => {
    if (tab !== "processes") owner.value = undefined;
  },
);
function selectPage(e: Event) {
  emit(
    "navigate",
    ((e.target as HTMLSelectElement).value || undefined) as
      DetailPage | undefined,
  );
}
const addressPreviewLimit = 3;
const addresses = computed(() => props.device.ip_addresses ?? []);
const addressesExpanded = ref(false);
const visibleAddresses = computed(() =>
  addressesExpanded.value
    ? addresses.value
    : addresses.value.slice(0, addressPreviewLimit),
);
const canManageScripts = computed(() =>
  hasPermission(props.user, "scripts.manage", props.device.id),
);
const emit = defineEmits<{
  terminal: [command?: ConfigCommand];
  close: [];
  changed: [];
  health: [];
  alertChanged: [];
  install: [];
  task: [id: string];
  audit: [id: string];
  navigate: [tab?: DetailPage, section?: string];
  section: [name: string];
}>();
const canRead = computed(
  () =>
    !props.device.revoked_at &&
    hasPermission(props.user, "devices.read", props.device.id) &&
    hasPermission(props.user, "metrics.read", props.device.id),
);
import { newServiceFilters } from "../services";
const FilePanel = defineAsyncComponent(() => import("./FilePanel.vue"));
const canFiles = computed(
  () =>
    !props.device.revoked_at &&
    hasPermission(props.user, "devices.read", props.device.id) &&
    hasPermission(props.user, "files.read", props.device.id),
);
const locationHint = ref<{ path: string; mount: boolean }>();
function browse(path: string, mount: boolean) {
  locationHint.value = { path, mount };
  emit("navigate", "files");
}
const DockerPanel = defineAsyncComponent(() => import("./DockerPanel.vue"));
const canDocker = computed(
  () =>
    !props.device.revoked_at &&
    hasPermission(props.user, "devices.read", props.device.id) &&
    hasPermission(props.user, "docker.read", props.device.id),
);
const ServicePanel = defineAsyncComponent(() => import("./ServicePanel.vue"));
const canServices = computed(
  () =>
    !props.device.revoked_at &&
    hasPermission(props.user, "devices.read", props.device.id) &&
    hasPermission(props.user, "services.read", props.device.id),
);
const AlertCenter = defineAsyncComponent(() => import("./AlertCenter.vue"));
const serviceRule = ref("");
const canAlert = computed(
  () =>
    !props.device.revoked_at &&
    hasPermission(props.user, "alerts.read", props.device.id),
);
const serviceUnit = ref(props.alertHint?.unit ?? ""),
  processService = ref(""),
  serviceFilters = ref(newServiceFilters());
watch(
  () => props.device.id,
  () => {
    locationHint.value = undefined;
    serviceUnit.value = "";
    processService.value = "";
    serviceFilters.value = newServiceFilters();
  },
);
function fromProcess(unit: string) {
  serviceUnit.value = unit;
  emit("navigate", "services");
}
function fromService(unit: string) {
  processService.value = unit;
  emit("navigate", "processes");
}
const ProcessPanel = defineAsyncComponent(() => import("./ProcessPanel.vue"));
const canInspect = computed(
  () =>
    !props.device.revoked_at &&
    hasPermission(props.user, "devices.read", props.device.id) &&
    hasPermission(props.user, "processes.read", props.device.id),
);
const alertObject = ref(props.alertHint?.object);
watch(
  () => props.tab,
  (_, prev) => {
    if (prev === "disks" || prev === "interfaces")
      alertObject.value = undefined;
  },
);
const initialSort = ref<"cpu" | "rss">(props.alertHint?.sort ?? "cpu");
function locateAlert(
  _id: string,
  tab: DetailPage,
  subject?: string,
  kind?: string,
) {
  alertObject.value =
    tab === "disks" || tab === "interfaces" ? subject : undefined;
  if (tab === "services" && subject) fromProcess(subject);
  else if (tab === "processes") inspect(kind === "memory" ? "rss" : "cpu");
  else emit("navigate", tab);
}
function inspect(sort: "cpu" | "rss") {
  processService.value = "";
  initialSort.value = sort;
  emit("navigate", "processes");
}
const pages = computed(
  () =>
    [
      {
        id: undefined,
        label: "概览",
        icon: "overview" as IconName,
        group: "overview",
        visible: true,
      },
      {
        id: "alerts",
        label: "告警",
        icon: "alerts" as IconName,
        group: "overview",
        visible: canAlert.value,
      },
      {
        id: "performance",
        label: "性能",
        icon: "performance" as IconName,
        group: "system",
        visible: canRead.value,
      },
      {
        id: "host-config",
        label: "主机配置",
        icon: "settings" as IconName,
        group: "system",
        visible: canRead.value,
      },
      {
        id: "disks",
        label: "磁盘",
        icon: "disks" as IconName,
        group: "system",
        visible: true,
      },
      {
        id: "network",
        label: "网络",
        icon: "network" as IconName,
        group: "system",
        visible:
          !props.device.revoked_at &&
          hasPermission(props.user, "devices.read", props.device.id),
      },
      {
        id: "processes",
        label: "进程",
        icon: "processes" as IconName,
        group: "system",
        visible: canInspect.value,
      },
      {
        id: "services",
        label: "服务",
        icon: "services" as IconName,
        group: "runtime",
        visible: canServices.value,
      },
      {
        id: "docker",
        label: "Docker",
        icon: "container" as IconName,
        group: "runtime",
        visible: canDocker.value,
      },
      {
        id: "files",
        label: "文件",
        icon: "files" as IconName,
        group: "ops",
        visible: canFiles.value,
      },
      {
        id: "workbench",
        label: "操作台",
        icon: "workbench" as IconName,
        group: "ops",
        visible:
          !props.device.revoked_at &&
          (canManageScripts.value ||
            hasPermission(props.user, "scripts.run", props.device.id)),
      },
      {
        id: "activity",
        label: "终端命令",
        icon: "activity" as IconName,
        group: "ops",
        visible: hasPermission(props.user, "recordings.read"),
      },
    ] as const,
);
const pageGroups = computed(() => {
  const groups = [
    { id: "overview", label: "概览与健康" },
    { id: "system", label: "资源与系统" },
    { id: "runtime", label: "运行与应用" },
    { id: "ops", label: "操作与记录" },
  ] as const;
  return groups
    .map((group) => ({
      ...group,
      items: pages.value.filter(
        (page) => page.group === group.id && page.visible,
      ),
    }))
    .filter((group) => group.items.length > 0);
});
const diskSubTabs = [
  { id: "disks", label: "容量与 inode" },
  { id: "disk-io", label: "磁盘 I/O" },
] as const;
const canWorkbench = computed(
  () =>
    !props.device.revoked_at &&
    (hasPermission(props.user, "scripts.run", props.device.id) ||
      canManageScripts.value),
);
const canActivity = computed(() =>
  hasPermission(props.user, "recordings.read"),
);
const disk = ref<DeviceDisk>();
const interval = ref(24);
const busy = ref(false);
const error = ref("");
const notice = ref("");
const linkNotice = ref("");
async function copyLink() {
  try {
    await copyText(
      window.location.origin +
        window.location.pathname +
        window.location.search +
        routeHash({
          view: "devices",
          deviceId: props.device.id,
          tab: props.tab,
          section: props.section,
        }),
    );
    linkNotice.value = "设备链接已复制，打开后仍需登录并拥有设备权限。";
  } catch {
    linkNotice.value = "复制失败，可直接复制浏览器地址栏中的设备链接。";
  }
}
let disposed = false;
const endpoint = () => `/devices/${encodeURIComponent(props.device.id)}/disk`;
const reasons: Record<string, string> = {
  DEVICE_OFFLINE: "设备离线，暂时无法采集。",
  DEVICE_REVOKED: "设备访问已撤销。",
  DISK_AGENT_UPDATE_REQUIRED:
    "当前 Agent 不支持磁盘采集，请升级 Agent 或配置备用 SSH。",
  DISK_COLLECTION_TIMEOUT: "采集超时，稍后再试。",
  DISK_COLLECTION_FAILED: "磁盘采集失败，请检查设备上的 df 命令与访问权限。",
  DISK_OUTPUT_LIMIT: "文件系统信息超过采集上限。",
  DISK_NO_LOCAL_FILESYSTEM: "未发现可统计的本地持久文件系统。",
  SSH_HOST_KEY_MISMATCH: "SSH 主机指纹不匹配，请核对接入配置。",
  SSH_AUTH_FAILED: "SSH 认证失败，请检查接入凭据。",
  SSH_CONNECT_FAILED: "无法连接设备 SSH。",
  SSH_NOT_CONFIGURED: "设备尚未配置可用的 SSH 接入。",
  DEVICE_CONNECTION_CHANGED: "采集期间接入配置发生变化，请稍后重试。",
};
function apply(value: DeviceDisk) {
  disk.value = value;
  interval.value = value.interval_hours;
}
async function collect(force = false) {
  if (busy.value || props.device.revoked_at) return;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    const value = await api.request<DeviceDisk>(`${endpoint()}/collect`, {
      method: "POST",
      body: force ? { v: 1, force: true } : { v: 1 },
      timeoutMs: 25000, // Covers two bounded SSH route attempts.
    });
    if (disposed) return;
    apply(value);
    if (force && !value.last_error && value.checked_at != null)
      notice.value = `磁盘数据已刷新，采集时间 ${formatTime(value.checked_at)}。`;
    emit("changed");
  } catch (e) {
    if (!disposed)
      error.value = e instanceof Error ? e.message : "读取磁盘失败";
  } finally {
    if (!disposed) busy.value = false;
  }
}
const canCollect = computed(
  () =>
    props.device.control_online ||
    props.device.connection_kind === "ssh" ||
    props.device.ssh_configured === true,
);
async function load() {
  busy.value = true;
  try {
    const value = await api.request<DeviceDisk>(endpoint());
    if (disposed) return;
    apply(value);
    busy.value = false;
    if (
      !props.device.revoked_at &&
      (value.collecting ||
        (canCollect.value &&
          (!value.cache_until || value.cache_until <= Date.now())))
    )
      await collect();
  } catch (e) {
    if (!disposed)
      error.value = e instanceof Error ? e.message : "读取设备详情失败";
  } finally {
    if (!disposed) busy.value = false;
  }
}
async function saveSchedule() {
  if (
    busy.value ||
    !disk.value ||
    props.user.role !== "admin" ||
    props.device.revoked_at
  )
    return;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    const value = await api.request<DeviceDisk>(`${endpoint()}/settings`, {
      method: "PUT",
      body: {
        v: 1,
        revision: disk.value.revision,
        interval_hours: Number(interval.value),
      },
    });
    if (!disposed) {
      apply(value);
      notice.value = "采集间隔已保存。";
    }
  } catch (e) {
    if (!disposed)
      error.value = e instanceof Error ? e.message : "保存采集间隔失败";
  } finally {
    if (!disposed) busy.value = false;
  }
}
watch(
  [() => props.tab, canCollect],
  ([tab]) => {
    if ((!tab || tab === "disks") && !busy.value) void load();
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  disposed = true;
});
</script>
<template>
  <section class="device-detail-shell" aria-label="设备详情">
    <aside class="detail-sidebar panel">
      <div class="detail-sidebar-top">
        <button
          class="button secondary small detail-back-btn"
          @click="emit('close')"
        >
          ← 返回设备列表
        </button>
        <div class="detail-switcher-slot">
          <slot name="switcher" />
        </div>
      </div>
      <select
        class="detail-mobile-select"
        aria-label="切换设备页面"
        :value="activeTab ?? ''"
        @change="selectPage"
      >
        <optgroup
          v-for="group in pageGroups"
          :key="group.id"
          :label="group.label"
        >
          <option
            v-for="page in group.items"
            :key="page.label"
            :value="page.id ?? ''"
          >
            {{ page.label }}
          </option>
        </optgroup>
      </select>
      <nav class="detail-subnav" aria-label="设备页面">
        <div
          v-for="group in pageGroups"
          :key="group.id"
          class="detail-subnav-group"
        >
          <div class="detail-subnav-label">{{ group.label }}</div>
          <button
            v-for="page in group.items"
            :key="page.label"
            type="button"
            class="detail-subnav-item"
            :aria-current="activeTab === page.id ? 'page' : undefined"
            @click="emit('navigate', page.id)"
          >
            <AppIcon :name="page.icon" :size="15" />
            <span>{{ page.label }}</span>
          </button>
        </div>
      </nav>
    </aside>

    <div class="device-detail">
      <header class="detail-header-card panel">
        <div class="detail-heading-main">
          <div class="detail-title-row">
            <h2>{{ device.name }}</h2>
            <span
              class="detail-status-pill"
              :class="
                device.revoked_at
                  ? 'is-danger'
                  : device.connection_kind === 'ssh'
                    ? 'is-neutral'
                    : device.control_online
                      ? 'is-ok'
                      : 'is-danger'
              "
            >
              <span class="dot" aria-hidden="true"></span>
              {{
                device.revoked_at
                  ? "访问已撤销"
                  : device.connection_kind === "ssh"
                    ? "SSH 按需连接"
                    : device.control_online
                      ? "Agent 在线"
                      : "Agent 离线"
              }}
            </span>
            <slot name="status" />
            <details class="detail-id">
              <summary>设备 ID</summary>
              <code>{{ device.id }}</code>
            </details>
          </div>
        </div>
        <div class="detail-actions" aria-label="设备快捷操作">
          <button
            class="button secondary small copy-device"
            aria-label="复制设备链接"
            title="复制设备链接"
            @click="copyLink"
          >
            <AppIcon name="copy" :size="14" />
            <span>复制设备链接</span>
          </button>
          <slot name="actions" :network="networkView" />
        </div>
      </header>
      <p v-if="linkNotice" class="notice neutral" role="status">
        {{ linkNotice }}
      </p>
      <p
        v-if="
          (blockView && !canRead) ||
          !pages.some((p) => p.id === activeTab && p.visible)
        "
        class="notice warning"
      >
        当前设备或账号不支持查看此页面。
      </p>
      <HostResources
        v-if="
          (!tab ||
            (tab === 'performance' && device.connection_kind === 'ssh') ||
            (device.host?.source === 'ssh' &&
              (activeTab === 'disks' || tab === 'interfaces'))) &&
          ready &&
          device.host &&
          !device.revoked_at &&
          hasPermission(user, 'devices.read', device.id) &&
          hasPermission(user, 'metrics.read', device.id)
        "
        :key="device.id + device.host.source"
        :device-id="device.id"
        :host="device.host"
        @changed="emit('changed')"
      />
      <p
        v-if="ready && canRead && device.metric_storage === 'degraded'"
        class="notice warning"
      >
        历史存储受限，部分样本可能缺失。
      </p>
      <FilePanel
        @service="fromProcess"
        v-if="tab === 'files' && ready && canFiles"
        :key="device.id"
        :user="user"
        :device="device"
        :start="locationHint"
        @consume="locationHint = undefined"
        @install="emit('install')"
      />
      <AlertCenter
        :section="section ?? 'current'"
        @section="emit('section', $event)"
        v-if="tab === 'alerts' && ready && canAlert"
        :key="JSON.stringify([user.id, user.permissions, user.device_scope])"
        :user="user"
        :device="device.id"
        :service="serviceRule"
        @changed="emit('alertChanged')"
        @consume="serviceRule = ''"
        @health="emit('health')"
        @locate="locateAlert"
      />
      <ServicePanel
        @monitor="
          serviceRule = $event;
          emit('navigate', 'alerts', 'rules');
        "
        @files="browse($event, false)"
        v-if="tab === 'services' && ready && canServices"
        :key="device.id"
        :device="device"
        :user="user"
        v-model:unit="serviceUnit"
        v-model:filters="serviceFilters"
        @processes="fromService"
        @task="emit('task', $event)"
        @audit="emit('audit', $event)"
      />
      <HostConfigPanel
        v-if="tab === 'host-config' && ready && canRead"
        :key="device.id"
        :device="device"
        :user="user"
        @terminal="emit('terminal', $event)"
      />
      <DockerPanel
        :section="section ?? 'containers'"
        @section="emit('section', $event)"
        @terminal="emit('terminal', $event)"
        v-if="tab === 'docker' && ready && canDocker"
        :key="JSON.stringify([user.id, device.id, device.connection_kind])"
        :device="device"
        :user="user"
        @task="emit('task', $event)"
        @files="browse($event, false)"
      />
      <ProcessPanel
        v-if="tab === 'processes' && ready && canInspect"
        :key="device.id"
        :device="device"
        :user="user"
        :initial-owner="owner"
        :initial-sort="initialSort"
        :initial-service="processService"
        @service="fromProcess"
        @performance="emit('navigate', 'performance')"
      />
      <template v-if="tab === 'performance' && ready && canRead">
        <p v-if="device.connection_kind === 'ssh'" class="notice neutral">
          纯 SSH 设备只在手动采集时读取资源，单次快照不会拼接为连续曲线。
        </p>
        <ResourceHistory
          v-else
          v-model="period"
          kind="host"
          :device="device.id"
          :offline="device.host?.status !== 'current'"
          :swap-disabled="device.host?.metrics?.swap_total_bytes === 0"
        />
        <div v-if="canInspect" class="detail-actions">
          <button class="button secondary small" @click="inspect('cpu')">
            查看当前进程 · 按 CPU
          </button>
          <button class="button secondary small" @click="inspect('rss')">
            查看当前进程 · 按内存
          </button>
          <span class="muted small"
            >当前进程仅反映采集时刻，无法回溯历史峰值。</span
          >
        </div>
      </template>
      <DeviceWorkbench
        v-if="tab === 'workbench' && canWorkbench"
        :key="canManageScripts ? 'manage' : 'run'"
        :device="device"
        :user="user"
      />
      <slot v-if="tab === 'activity'" name="activity" />
      <AppTabs
        v-if="ready && canRead && activeTab === 'disks'"
        :items="diskSubTabs"
        :model-value="blockView ? 'disk-io' : 'disks'"
        label="磁盘指标"
        variant="segmented"
        @update:model-value="emit('navigate', $event as DetailPage)"
      />
      <div v-if="!tab || tab === 'disks'" class="detail-grid">
        <section class="panel disk-card" aria-label="磁盘总占用">
          <header class="panel-heading">
            <div>
              <h3>磁盘总占用</h3>
              <p class="field-hint">汇总本地持久文件系统</p>
            </div>
            <button
              class="button secondary small"
              :disabled="busy || !!device.revoked_at"
              @click="collect(true)"
            >
              {{ busy ? "读取中…" : "刷新磁盘" }}
            </button>
          </header>
          <p v-if="error" role="alert" class="notice danger">{{ error }}</p>
          <p v-if="notice" class="notice neutral" role="status">{{ notice }}</p>
          <p v-if="disk?.last_error" class="notice warning" role="alert">
            {{ reasons[disk.last_error] ?? "采集失败，请稍后再试。"
            }}{{ disk.usage ? "下方保留上次成功结果。" : "" }}
          </p>
          <template v-if="disk?.usage">
            <div class="disk-headline">
              <strong
                >{{ diskPercent(disk.usage.used_bytes, disk.usage.total_bytes)
                }}<small>%</small></strong
              ><span class="muted">已用</span>
            </div>
            <meter
              :value="disk.usage.used_bytes"
              :max="disk.usage.total_bytes"
              :high="disk.usage.total_bytes * 0.85"
              :optimum="0"
              aria-label="磁盘已用比例"
            />
            <dl class="disk-totals">
              <div>
                <dt>总容量</dt>
                <dd>{{ diskBytes(disk.usage.total_bytes) }}</dd>
              </div>
              <div>
                <dt>已用</dt>
                <dd>{{ diskBytes(disk.usage.used_bytes) }}</dd>
              </div>
              <div>
                <dt>可用</dt>
                <dd>{{ diskBytes(disk.usage.available_bytes) }}</dd>
              </div>
            </dl>
            <p class="muted small disk-meta">
              {{ disk.usage.filesystem_count }} 个文件系统 · 最近采集
              {{ formatTime(disk.checked_at)
              }}<span v-if="disk.stale"> · 数据可能已过期</span>
            </p>
          </template>
          <p v-else class="disk-empty">
            {{ busy ? "正在获取服务器磁盘信息…" : "暂无磁盘数据" }}
          </p>
          <HelpNote summary="磁盘统计范围与缓存说明">
            <p>
              不包含内存盘、网络盘、重复挂载和未挂载磁盘；容器部署以容器可见的文件系统为准。可用空间不含系统保留空间。
            </p>
            <p>
              打开详情时复用 5
              分钟内的采集结果。点击「刷新磁盘」可立即重新采集，多人同时刷新会共用一次采集。
            </p>
          </HelpNote>
        </section>
        <div class="detail-side">
          <section v-if="!tab" class="panel detail-card">
            <h3>接入信息</h3>
            <dl class="detail-kv">
              <dt>接入方式</dt>
              <dd>
                {{
                  device.connection_kind === "ssh"
                    ? "SSH"
                    : device.ssh_configured
                      ? "Agent / 备用 SSH"
                      : "Agent"
                }}
              </dd>
              <dt>Agent 版本</dt>
              <dd>{{ device.agent_version ?? "—" }}</dd>
              <dt>IP 地址</dt>
              <dd>
                <template v-if="addresses.length">
                  <ul
                    :id="`device-addresses-${device.id}`"
                    class="address-list mono"
                    aria-label="设备 IP 地址"
                    :class="{ expanded: addressesExpanded }"
                    :tabindex="
                      addressesExpanded &&
                      addresses.length > addressPreviewLimit
                        ? 0
                        : undefined
                    "
                  >
                    <li
                      v-for="(address, index) in visibleAddresses"
                      :key="index"
                    >
                      {{ address }}
                    </li>
                  </ul>
                  <button
                    v-if="addresses.length > addressPreviewLimit"
                    type="button"
                    class="text-button address-toggle"
                    :aria-expanded="addressesExpanded"
                    :aria-controls="`device-addresses-${device.id}`"
                    @click="addressesExpanded = !addressesExpanded"
                  >
                    {{
                      addressesExpanded
                        ? "收起地址"
                        : `查看全部 ${addresses.length} 个地址`
                    }}
                  </button>
                </template>
                <template v-else>尚未上报</template>
              </dd>
              <dt>设备组</dt>
              <dd>
                {{
                  device.device_groups?.map((g) => g.name).join("、") ||
                  "未分组"
                }}
              </dd>
            </dl>
          </section>
          <section v-if="disk" class="panel detail-card">
            <h3>定时采集</h3>
            <template v-if="user.role === 'admin' && !device.revoked_at"
              ><label for="disk-interval">采集间隔</label>
              <div class="schedule-controls">
                <select
                  id="disk-interval"
                  v-model.number="interval"
                  :disabled="busy"
                >
                  <option
                    v-for="hours in [24, 12, 8, 2, 1]"
                    :key="hours"
                    :value="hours"
                  >
                    每 {{ hours }} 小时
                  </option>
                  <template v-if="supportsShort || disk.interval_hours < 1"
                    ><option
                      v-for="minutes in [30, 15]"
                      :key="minutes"
                      :value="minutes / 60"
                      :disabled="!supportsShort"
                    >
                      每 {{ minutes }} 分钟
                    </option></template
                  ></select
                ><button
                  class="button secondary small"
                  :disabled="busy || interval === disk.interval_hours"
                  @click="saveSchedule"
                >
                  保存
                </button>
              </div></template
            >
            <p v-else class="small">
              每
              {{
                disk.interval_hours < 1
                  ? disk.interval_hours * 60 + " 分钟"
                  : disk.interval_hours + " 小时"
              }}采集一次
            </p>
            <p class="field-hint">
              下次计划：{{
                formatTime(disk.next_collection_at)
              }}。设备不可用时保留旧结果。
            </p>
          </section>
          <section
            v-if="!tab && (canWorkbench || canActivity || canFiles)"
            class="panel detail-card quick-links-card"
          >
            <h3>常用工作区</h3>
            <div class="quick-links">
              <button
                v-if="canWorkbench"
                type="button"
                class="quick-link-row"
                @click="emit('navigate', 'workbench')"
              >
                <AppIcon name="workbench" :size="15" />
                <span>设备操作台</span>
                <AppIcon name="chevron-right" :size="14" class="muted" />
              </button>
              <button
                v-if="canFiles"
                type="button"
                class="quick-link-row"
                @click="emit('navigate', 'files')"
              >
                <AppIcon name="files" :size="15" />
                <span>文件管理</span>
                <AppIcon name="chevron-right" :size="14" class="muted" />
              </button>
              <button
                v-if="canActivity"
                type="button"
                class="quick-link-row"
                @click="emit('navigate', 'activity')"
              >
                <AppIcon name="activity" :size="15" />
                <span>终端命令</span>
                <AppIcon name="chevron-right" :size="14" class="muted" />
              </button>
            </div>
          </section>
        </div>
      </div>
      <MountInventory
        :initial="alertObject ?? mountId"
        @mount="rememberMount"
        v-if="ready && canRead && tab === 'disks'"
        v-model="mountPeriod"
        :device="device.id"
        :checked="disk?.checked_at"
        :files="canFiles && device.connection_kind !== 'ssh'"
        @files="browse($event, true)"
        @short="supportsShort = $event"
      />
      <NetworkPanel
        :initial="alertObject"
        v-if="
          ready &&
          networkView &&
          tab &&
          !device.revoked_at &&
          hasPermission(user, 'devices.read', device.id)
        "
        :key="device.id + JSON.stringify(user.permissions)"
        :device="device"
        :user="user"
        :tab="tab"
        v-model="period"
        @navigate="emit('navigate', $event)"
        @service="fromProcess"
        @process="openOwner"
        @health="emit('health')"
      />
      <ResourceInventory
        v-if="ready && canRead && blockView"
        :key="tab"
        :device="device"
        :kind="blockView ? 'disks' : 'interfaces'"
        :device-name="diskName"
        v-model="period"
      />
    </div>
  </section>
</template>
<style scoped>
.device-detail-shell {
  display: grid;
  grid-template-columns: 204px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}
.detail-sidebar {
  position: sticky;
  top: calc(var(--topbar-height, 56px) + 16px);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: calc(100vh - var(--topbar-height, 56px) - 32px);
  overflow-y: auto;
}
.detail-sidebar-top {
  display: grid;
  gap: 8px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--border);
}
.detail-back-btn {
  width: 100%;
  justify-content: flex-start;
}
.detail-switcher-slot :deep(.device-picker) {
  width: 100%;
  margin-left: 0;
}
.detail-subnav {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.detail-subnav-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.detail-subnav-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  padding: 2px 8px 4px;
  letter-spacing: 0.04em;
}
.detail-subnav-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 9px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 500;
  text-align: left;
}
.detail-subnav-item:hover {
  background: var(--surface-hover);
  color: var(--text-primary);
}
.detail-subnav-item[aria-current="page"] {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.device-detail {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  min-width: 0;
}
.detail-header-card {
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  flex-wrap: wrap;
}
.detail-heading-main {
  min-width: 0;
}
.detail-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 4px;
}
.detail-title-row h2 {
  font-size: var(--text-lg);
  margin: 0;
  overflow-wrap: anywhere;
}
.detail-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border-radius: var(--radius-pill);
  font-size: var(--text-xs);
  font-weight: 500;
  background: var(--surface-hover);
  color: var(--text-secondary);
}
.detail-status-pill.is-ok {
  background: var(--ok-bg);
  color: var(--ok-fg);
}
.detail-status-pill.is-ok .dot {
  color: var(--ok-dot);
}
.detail-status-pill.is-danger {
  background: var(--danger-bg);
  color: var(--danger-fg);
}
.detail-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.detail-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(260px, 1fr);
  gap: 16px;
  align-items: start;
}
.disk-card,
.detail-card {
  padding: 20px;
  min-width: 0;
}
.disk-card .panel-heading {
  padding: 0;
  margin-bottom: 16px;
}
.disk-headline {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin: 12px 0 10px;
}
.disk-headline strong {
  font-size: 38px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
}
.disk-headline small {
  font-size: 18px;
  margin-left: 2px;
}
meter {
  display: block;
  width: 100%;
  height: 12px;
  accent-color: var(--accent);
}
.disk-totals {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
  margin: 18px 0 14px;
}
dt {
  color: var(--text-muted);
  font-size: var(--text-xs);
}
dd {
  margin: 4px 0 14px;
  overflow-wrap: anywhere;
  font-size: var(--text-sm);
}
.detail-kv dd:last-of-type {
  margin-bottom: 0;
}
.disk-totals dd {
  font-size: var(--text-md);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  margin-bottom: 0;
}
.disk-meta {
  margin-bottom: 14px;
}
.detail-side {
  display: grid;
  min-width: 0;
  gap: 16px;
}
.address-list {
  display: grid;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
  grid-template-columns: minmax(0, 1fr);
  font-size: var(--text-xs);
}
.address-list.expanded {
  max-height: 10rem;
  overflow-y: auto;
}
.address-toggle {
  margin-top: 6px;
}
.detail-card h3 {
  margin: 0 0 14px;
}
.schedule-controls {
  display: flex;
  gap: 8px;
  margin: 8px 0;
  align-items: center;
}
.schedule-controls select {
  margin-top: 0;
  min-width: 0;
  flex: 1;
}
.disk-empty {
  padding: 24px 0;
  color: var(--text-muted);
}
.quick-links {
  display: grid;
  gap: 6px;
}
.quick-link-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 9px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-subtle);
  color: var(--text-primary);
  font-size: var(--text-sm);
  font-weight: 500;
  text-align: left;
}
.quick-link-row span {
  flex: 1;
}
.quick-link-row:hover {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent);
}
@media (max-width: 1024px) {
  .device-detail-shell {
    grid-template-columns: minmax(0, 1fr);
  }
  .detail-sidebar {
    position: static;
    max-height: none;
    overflow: visible;
  }
  .detail-sidebar-top {
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
  }
  .detail-back-btn {
    width: auto;
  }
  .detail-subnav {
    flex-direction: row;
    flex-wrap: wrap;
    gap: 8px 14px;
  }
  .detail-subnav-group {
    flex-direction: row;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
  }
  .detail-subnav-label {
    display: none;
  }
  .detail-subnav-item {
    width: auto;
    padding: 6px 10px;
  }
}
@media (max-width: 800px) {
  .detail-grid {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 480px) {
  .disk-card,
  .detail-card {
    padding: 16px;
  }
  .disk-totals {
    gap: 8px;
  }
  .disk-totals dd {
    font-size: 14px;
  }
}
.detail-mobile-select {
  display: none;
}
.detail-id {
  font-size: 12px;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}
.detail-id summary {
  cursor: pointer;
}
@media (max-width: 1024px) {
  .detail-sidebar {
    display: flex;
    flex-direction: row;
    align-items: flex-start;
    flex-wrap: wrap;
    gap: 6px;
    padding: 8px;
  }
  .detail-sidebar-top {
    display: contents;
  }
  .detail-back-btn {
    font-size: 0;
    min-width: 40px;
    height: 32px;
  }
  .detail-back-btn::before {
    content: "←";
    font-size: 16px;
  }
  .detail-switcher-slot:has(:deep(.picker-content)) {
    width: 100%;
  }
  .detail-mobile-select {
    display: block;
    min-width: 100px;
    margin: 0;
    flex: 1;
    width: auto;
    height: 32px;
    padding-block: 4px;
    line-height: 1.4;
  }
  .detail-subnav {
    display: none;
  }
  .device-detail-shell,
  .device-detail {
    gap: 10px;
  }
  .detail-header-card {
    padding: 10px;
  }
  .detail-title-row,
  .detail-actions {
    gap: 6px;
  }
  .detail-title-row h2 {
    font-size: 16px;
  }
}
@media (max-width: 600px) {
  .copy-device span {
    display: none;
  }
  .detail-actions {
    width: 100%;
    justify-content: flex-start;
  }
  .detail-id[open] {
    width: 100%;
  }
  .detail-title-row {
    gap: 6px 8px;
  }
  .detail-title-row h2 {
    max-width: 100%;
  }
}
</style>
