<script setup lang="ts">
import { canOpenTerminal, type ConfigCommand } from "./config-command";
import { taskTitle } from "./task-summary";
import { activeDevicePage, deviceNavigation } from "./device-navigation";
import { resetFiles } from "./file-queue";
import { dockerOutcome } from "./docker";
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import {
  readAppRoute,
  routeHash,
  type View,
  type AppRoute,
  type DetailPage,
} from "./navigation";
import type { Period } from "./resource-history";
import { diskPercent } from "./disk";
import { api, ApiError } from "./api/client";
import { isUpgradeDisconnect } from "./system-upgrade";
import { readTabSession, writeTabSession } from "./tab-session";
import {
  clearDeviceListState,
  defaultDeviceListState,
  deviceListAuthorization,
  readDeviceListState,
  writeDeviceListState,
  type DeviceListState,
} from "./device-list-state";
import { useDeviceResource } from "./composables/useDeviceResource";
import { useTaskSummary } from "./composables/useTaskSummary";
import { useListResource } from "./composables/useListResource";
import {
  useHistoryList,
  type HistoryFilters as HistoryCriteria,
} from "./composables/useHistoryList";
import HistoryFilters from "./components/HistoryFilters.vue";
import type {
  AuditEntry,
  Device,
  DevicePage,
  Task,
  User,
  TerminalSession,
} from "./api/types";
import {
  canExecute,
  hasPermission,
  formatTime,
  roleLabels,
  terminalStates,
} from "./model";
import AlertBell from "./components/AlertBell.vue";
import { alertView } from "./alerts";
const PlatformStatusPanel = defineAsyncComponent(
  () => import("./components/PlatformStatusPanel.vue"),
);
const DockerHubPanel = defineAsyncComponent(
  () => import("./components/DockerHubPanel.vue"),
);
const CertCenterPanel = defineAsyncComponent(
  () => import("./components/CertCenterPanel.vue"),
);
const AlertCenter = defineAsyncComponent(
  () => import("./components/AlertCenter.vue"),
);
import HealthBadge from "./components/HealthBadge.vue";
import HostResources from "./components/HostResources.vue";
import DeviceContext from "./components/DeviceContext.vue";
import StatusBadge from "./components/StatusBadge.vue";
import ExecForm from "./components/ExecForm.vue";
import TaskDetail from "./components/TaskDetail.vue";
import ActorIdentity from "./components/ActorIdentity.vue";
import AuditActor from "./components/AuditActor.vue";
import AuditDetails from "./components/AuditDetails.vue";
import { auditActionLabels, auditOutcome } from "./audit";
import NetworkRoutePanel from "./components/NetworkRoutePanel.vue";
import NetworkSettingsPanel from "./components/NetworkSettingsPanel.vue";
import { routeDescription, routeReasons } from "./network-route";
import DeviceNetworkPanel from "./components/DeviceNetworkPanel.vue";
import HealthChecksPanel from "./components/HealthChecksPanel.vue";
import SshConnectionPanel from "./components/SshConnectionPanel.vue";
import SessionDuration from "./components/SessionDuration.vue";
import DeviceConnectionPanel from "./components/DeviceConnectionPanel.vue";
import AddDevicePanel from "./components/AddDevicePanel.vue";
import AgentInstallPanel from "./components/AgentInstallPanel.vue";
import DeploymentPanel from "./components/DeploymentPanel.vue";
import ConnectionLimitsPanel from "./components/ConnectionLimitsPanel.vue";
import SystemSettingsPanel from "./components/SystemSettingsPanel.vue";
import SystemUpgradePanel from "./components/SystemUpgradePanel.vue";
import CertificateSettingsPanel from "./components/CertificateSettingsPanel.vue";
import AgentUpgradePanel from "./components/AgentUpgradePanel.vue";
import DeviceGroupTools from "./components/DeviceGroupTools.vue";
import DeviceAlertCount from "./components/DeviceAlertCount.vue";
import BusinessHealth from "./components/BusinessHealth.vue";
import DeviceActions from "./components/DeviceActions.vue";
import TotpSettingsPanel from "./components/TotpSettingsPanel.vue";
import ChangePasswordPanel from "./components/ChangePasswordPanel.vue";
import ApiTokensPanel from "./components/ApiTokensPanel.vue";
import AccessControlPanel from "./components/AccessControlPanel.vue";
import AppIcon, { type IconName } from "./components/ui/AppIcon.vue";
import AppOverlay from "./components/ui/AppOverlay.vue";
import AppTabs from "./components/ui/AppTabs.vue";
const DeviceDetail = defineAsyncComponent(
  () => import("./components/DeviceDetail.vue"),
);
const DeviceActivityPanel = defineAsyncComponent(
  () => import("./components/DeviceActivityPanel.vue"),
);
const initialRoute = readAppRoute();
const detailDeviceId = ref<string | null>(initialRoute?.deviceId ?? null);
const routeSection = ref(initialRoute?.section);
const detailTab = ref<DetailPage | undefined>(initialRoute?.tab);
const resourcePeriod = ref<Period>({ range: "1h" });
const mountPeriod = ref<Period>({ range: "7d" });
const detailResource = useDeviceResource(detailDeviceId);
const detailDevice = detailResource.device;

const TerminalPanel = defineAsyncComponent(
  () => import("./components/TerminalPanel.vue"),
);

const user = ref<User | null>(null);
const canManageCertificates = computed(
  () => user.value?.role === "admin" && !user.value.api_token_id,
);
const agentEnabled = computed(
  () => user.value?.runtime?.device_access !== "ssh-only",
);
const httpsEnabled = computed(
  () => agentEnabled.value || user.value?.runtime?.web_protocol !== "http",
);
const pageUsesHttps = window.location.protocol === "https:";
const username = ref("");
const password = ref("");
const challenge = ref("");
const mfaCode = ref("");
const mfaInput = ref<HTMLInputElement>();
function backToLogin() {
  challenge.value = mfaCode.value = loginError.value = "";
}
const loginBusy = ref(false);
const loginError = ref("");
const loginNotice = ref("");
const restorePending = ref(!!readTabSession());
const restoreBusy = ref(false);
const restoreError = ref("");
const sessionStorageAvailable = ref(true);
const passwordOpen = ref(false);
const view = ref<View>(initialRoute?.view ?? "devices");
const sidebarCollapsed = ref(false);
const mobileNavOpen = ref(false);
const accountTabs = [
  { id: "tokens", label: "API Token" },
  { id: "security", label: "两步验证 (2FA)" },
];
const accountTab = ref("tokens");
const activeSettingSection = ref("security");
const settingSections = computed(() => [
  {
    id: "security",
    label: "账号安全与 2FA",
    visible: !user.value?.api_token_id,
  },
  { id: "status", label: "平台运行状态", visible: true },
  {
    id: "upgrade",
    label: "版本与更新",
    visible: !user.value?.api_token_id,
  },
  {
    id: "deployment",
    label: "部署与运行方式",
    visible: !!user.value?.runtime,
  },
  { id: "agent", label: "Agent 接入设置", visible: agentEnabled.value },
  { id: "limits", label: "连接与会话限制", visible: true },
  { id: "network", label: "平台网络策略", visible: true },
  {
    id: "certificates",
    label: "平台入口 HTTPS 证书",
    visible: httpsEnabled.value,
  },
]);
function switchSection(section: string) {
  navigateTo({
    view: view.value,
    deviceId: detailDeviceId.value,
    tab: detailTab.value,
    section: section === "overview" ? undefined : section,
  });
}
function jumpToSettingSection(id: string) {
  switchSection(id);
}
function savePosition() {
  window.history.replaceState(
    { ...window.history.state, scrollY: window.scrollY },
    "",
  );
}
function trackPosition() {
  if (restoring || !user.value) return;
  if (view.value === "settings") {
    const anchors = Array.from(
      document.querySelectorAll<HTMLElement>(".settings-section-anchor"),
    );
    const last =
      window.scrollY > 0 &&
      window.scrollY + window.innerHeight >=
        document.documentElement.scrollHeight - 2;
    const current = last
      ? anchors.at(-1)
      : (anchors
          .filter(
            (el) =>
              el.getBoundingClientRect().top <=
              parseFloat(getComputedStyle(el).scrollMarginTop) + 4,
          )
          .at(-1) ?? anchors[0]);
    const id = current?.id.replace("settings-section-", "");
    if (id && id !== activeSettingSection.value) {
      activeSettingSection.value = routeSection.value = id;
      window.history.replaceState(
        null,
        "",
        routeHash({ view: "settings", deviceId: null, section: id }),
      );
    }
  }
  savePosition();
}
// Async panels may not yet be tall enough to restore a previous location.
let restoring = false,
  scrollEpoch = 0,
  resize: ResizeObserver | undefined,
  scrollTimer = 0;
function stopPositioning() {
  scrollEpoch++;
  resize?.disconnect();
  clearTimeout(scrollTimer);
  restoring = false;
  for (const name of ["wheel", "touchstart", "pointerdown", "keydown"])
    window.removeEventListener(name, stopPositioning);
}
function positionPage(y: number, anchor?: string) {
  stopPositioning();
  const epoch = scrollEpoch;
  void nextTick(() => {
    if (epoch !== scrollEpoch) return;
    const apply = () => {
      if (anchor)
        document
          .getElementById("settings-section-" + anchor)
          ?.scrollIntoView?.({ block: "start" });
      else if (window.scrollY !== y) window.scrollTo(0, y);
    };
    apply();
    if (
      (!anchor && window.scrollY === y) ||
      typeof ResizeObserver === "undefined"
    )
      return;
    restoring = true;
    for (const name of ["wheel", "touchstart", "pointerdown", "keydown"])
      window.addEventListener(name, stopPositioning, { passive: true });
    resize = new ResizeObserver(apply);
    resize.observe(document.body);
    scrollTimer = window.setTimeout(stopPositioning, 2000);
  });
}
const deviceMode = computed(
  () => view.value === "devices" && !!detailDevice.value,
);
const deviceGroups = computed(() =>
  user.value && detailDevice.value
    ? deviceNavigation(user.value, detailDevice.value)
    : [],
);
const activePage = computed(() => activeDevicePage(detailTab.value));
const drawerMedia = window.matchMedia?.("(max-width: 1024px)");
const narrow = ref(drawerMedia?.matches ?? false);
function resizeNavigation() {
  narrow.value = drawerMedia?.matches ?? false;
  mobileNavOpen.value = false;
}
drawerMedia?.addEventListener("change", resizeNavigation);
onBeforeUnmount(() =>
  drawerMedia?.removeEventListener("change", resizeNavigation),
);
const mobileControls = computed(() => narrow.value && !mobileNavOpen.value);
const deviceCollapsed = ref(false);
const sidebarScroll = ref<HTMLElement>();
watch(
  [sidebarScroll, activePage, mobileControls, deviceCollapsed],
  () => {
    if (!deviceMode.value || mobileControls.value) return;
    sidebarScroll.value
      ?.querySelector<HTMLElement>('[aria-current="page"]')
      ?.scrollIntoView?.({ block: "nearest" });
  },
  { flush: "post" },
);
const effectiveSidebarCollapsed = computed({
  get: () =>
    deviceMode.value ? deviceCollapsed.value : sidebarCollapsed.value,
  set: (collapsed) => {
    if (deviceMode.value) deviceCollapsed.value = collapsed;
    else sidebarCollapsed.value = collapsed;
  },
});
watch(detailDeviceId, (id) => {
  if (!id) deviceCollapsed.value = false;
});
function switchDevice(id: string) {
  openDevice(id, detailTab.value, routeSection.value);
}
const alertState = ref(alertView()),
  alertId = ref<string>(),
  alertCount = ref(0),
  alertRefresh = ref(0);
const alertHint = ref<{
  object?: string;
  unit?: string;
  sort?: "rss" | "cpu";
  health?: boolean;
}>();
function openAlert(id?: string) {
  navigateTo({
    view: "alerts",
    deviceId: null,
    alertId: id,
    section:
      id || alertState.value.mode === "overview"
        ? undefined
        : alertState.value.mode,
  });
}
function locateAlert(
  id: string,
  tab: DetailPage,
  subject?: string,
  kind?: string,
) {
  openDevice(id, tab);
  alertHint.value = {
    object: tab === "disks" || tab === "interfaces" ? subject : undefined,
    unit: tab === "services" ? subject : undefined,
    sort: kind === "memory" ? "rss" : "cpu",
  };
}
function healthAlert(id: string) {
  openDevice(id);
  alertHint.value = { health: true };
}
let navigationReady = false;
const closingSession = ref<string | null>(null);
const devicePageNumber = ref(1);
const devicePageLimit = ref(50);
const appliedDeviceSearch = ref("");
const deviceGroupOptions = ref<DevicePage["groups"]>([]);
const pagedDevices = useListResource<Device, DevicePage>(() => {
  const params = new URLSearchParams({
    page: String(devicePageNumber.value),
    limit: String(devicePageLimit.value),
  });
  if (appliedDeviceSearch.value) params.set("q", appliedDeviceSearch.value);
  if (deviceGroupFilter.value) params.set("group", deviceGroupFilter.value);
  return `/devices?${params}`;
}, "devices");
watch(pagedDevices.page, (page) => {
  if (page) {
    devicePageNumber.value = page.number;
    deviceGroupOptions.value = page.groups;
    saveDeviceListState();
  }
});
const overviewTaskList = useTaskSummary();
const taskHistory = useHistoryList<Task>("/tasks", "tasks");
const auditHistory = useHistoryList<AuditEntry>("/audit", "audit");
const sessionHistory = useHistoryList<TerminalSession>(
  "/terminal-sessions",
  "sessions",
);
const taskList = taskHistory.resource;
const auditList = auditHistory.resource;
const sessionList = sessionHistory.resource;
const currentHistory = computed(() =>
  view.value === "tasks"
    ? taskHistory
    : view.value === "audit"
      ? auditHistory
      : view.value === "terminals"
        ? sessionHistory
        : null,
);
const historyState = computed(() => ({
  kind:
    view.value === "audit"
      ? ("audit" as const)
      : view.value === "terminals"
        ? ("terminals" as const)
        : ("tasks" as const),
  filters: currentHistory.value?.filters.value ?? taskHistory.filters.value,
  number: currentHistory.value?.number.value ?? 1,
  hasMore: currentHistory.value?.resource.page.value?.has_more ?? false,
  loading: currentHistory.value?.resource.loading.value ?? false,
  filtered: currentHistory.value?.filtered.value ?? false,
  count: currentHistory.value?.resource.items.value.length ?? 0,
}));
function applyHistoryFilters(filters: HistoryCriteria) {
  currentHistory.value?.apply(filters);
}
const devices = pagedDevices.items;
const authorizationKey = computed(() =>
  JSON.stringify([
    user.value?.id,
    user.value?.role,
    user.value?.device_scope,
    user.value?.permissions,
  ]),
);
watch(authorizationKey, () => {
  alertState.value = alertView();
  alertCount.value = 0;
  alertHint.value = undefined;
});
const tasks = taskList.items;
const audit = auditList.items;
const terminalSessions = sessionList.items;
const lists = {
  devices: pagedDevices,
  tasks: taskList,
  audit: auditList,
  terminals: sessionList,
};
const currentList = computed(() =>
  view.value === "devices" && detailDeviceId.value
    ? detailResource
    : view.value in lists
      ? lists[view.value as keyof typeof lists]
      : null,
);
const sessionLoading = ref(false);
const sessionError = ref<Error>();
const upgradeReconnecting = ref(false);
// Keep the session freshness checks in force while the panel reports the outage.
const sessionAlert = computed(() =>
  upgradeReconnecting.value && isUpgradeDisconnect(sessionError.value)
    ? ""
    : sessionError.value?.message,
);
function upgradeConnectionChanged(waiting: boolean) {
  upgradeReconnecting.value = waiting;
  if (
    !waiting &&
    view.value === "settings" &&
    isUpgradeDisconnect(sessionError.value)
  )
    void refreshUser();
}
const sessionUpdatedAt = ref<number | null>(null);
const refreshing = computed(
  () =>
    sessionLoading.value || refreshTargets().some((list) => list.loading.value),
);
const apiReady = computed(
  () =>
    !sessionError.value &&
    !!pagedDevices.updatedAt.value &&
    !pagedDevices.error.value,
);
const currentReady = computed(
  () =>
    !sessionError.value &&
    (currentList.value
      ? !!currentList.value.updatedAt.value && !currentList.value.error.value
      : !!sessionUpdatedAt.value),
);
const lastUpdated = computed(
  () =>
    currentList.value?.updatedAt.value ??
    (currentList.value ? null : sessionUpdatedAt.value),
);
const listError = computed(() => currentList.value?.error.value ?? "");
const deviceError = pagedDevices.error;
const taskError = overviewTaskList.error;
const tasksReady = computed(
  () =>
    !sessionError.value &&
    !!overviewTaskList.updatedAt.value &&
    !taskError.value,
);
const authorizationDevice = ref<string>();
const connectionTab = ref<"endpoint" | "account">("endpoint");
function openConfigTerminal(command?: ConfigCommand) {
  const device = detailDevice.value;
  if (!device || terminalTarget.value || !canOpenTerminal(user.value, device))
    return;
  terminalTarget.value = {
    id: device.id,
    name: device.name,
    initialCommand: command,
  };
}
const terminalTarget = ref<{
  initialCommand?: ConfigCommand;
  id: string;
  name: string;
  recording?: TerminalSession;
  recordingStartSeq?: number;
} | null>(null);
const deviceGroupFilter = ref("");
const selectedDeviceIds = ref<string[]>([]);
const sshTarget = ref<Device | null>(null);
const networkTarget = ref<Device | null>(null);
const networkRouteTarget = ref<Device | null>(null);
const healthRevision = ref(0);
const healthTarget = ref<Device | null>(null);
const connectionTarget = ref<Device | undefined>();
const connectionOpen = ref(false);
const addDeviceOpen = ref(false);
const error = ref("");
const search = ref("");
const selectedTask = ref<Task | null>(null);
const commandHistoryJump = ref(0);
const initialAuditQuery = ref<string>();
const loadingTask = ref(false);
const execOpen = ref(false);
const execDevice = ref("");
const enrollOpen = ref(false);
const installTarget = ref<Device>();
const revokeBusy = ref<string | null>(null);
let sessionGeneration = 0;
let restoreAttempt = 0;
let taskGeneration = 0;
let refreshTimer: ReturnType<typeof setInterval> | undefined;
watch([detailDevice, alertHint, currentReady], () => {
  if (
    alertHint.value?.health &&
    detailDevice.value?.id === detailDeviceId.value &&
    detailDevice.value &&
    currentReady.value
  ) {
    healthTarget.value = detailDevice.value;
    alertHint.value = undefined;
  }
});
const navigation = computed(
  () =>
    [
      ...(hasPermission(user.value, "devices.read")
        ? [
            {
              id: "devices",
              label: "设备总览",
              icon: "devices" as IconName,
              group: "overview",
            } as const,
          ]
        : []),
      ...(hasPermission(user.value, "docker.read")
        ? [
            {
              id: "docker",
              label: "容器与部署",
              icon: "container",
              group: "workspace",
            } as const,
          ]
        : []),
      ...(canManageCertificates.value
        ? [
            {
              id: "certificates",
              label: "证书与 HTTPS",
              icon: "lock",
              group: "workspace",
            } as const,
          ]
        : []),
      ...(hasPermission(user.value, "alerts.read")
        ? [
            {
              id: "alerts",
              label: "告警中心",
              icon: "alerts" as IconName,
              group: "workspace",
            } as const,
          ]
        : []),
      ...(hasPermission(user.value, "tasks.read")
        ? [
            {
              id: "tasks",
              label: "任务中心",
              icon: "tasks" as IconName,
              group: "system",
            } as const,
          ]
        : []),
      ...(hasPermission(user.value, "audit.read")
        ? [
            {
              id: "audit",
              label: "操作审计",
              icon: "audit" as IconName,
              group: "system",
            } as const,
          ]
        : []),
      ...(hasPermission(user.value, "recordings.read")
        ? [
            {
              id: "terminals",
              label: "终端会话",
              icon: "terminals" as IconName,
              group: "system",
            } as const,
          ]
        : []),
      ...(user.value?.role === "admin"
        ? [
            ...(agentEnabled.value
              ? [
                  {
                    id: "upgrades",
                    label: "Agent 升级",
                    icon: "upgrades" as IconName,
                    group: "system",
                  } as const,
                ]
              : []),
            {
              id: "access",
              label: "访问控制",
              icon: "access" as IconName,
              group: "system",
            } as const,
            {
              id: "settings",
              label: "系统设置",
              icon: "settings" as IconName,
              group: "system",
            } as const,
          ]
        : []),
      ...(user.value && !user.value.api_token_id
        ? [
            {
              id: "api",
              label: "个人账号",
              icon: "api" as IconName,
              group: "system",
            } as const,
          ]
        : []),
    ] as const,
);
const navigationGroups = computed(() => {
  const groups = [
    { id: "overview", label: "" },
    { id: "workspace", label: "全局工作区" },
    { id: "system", label: "平台与治理" },
  ] as const;
  return groups
    .map((group) => ({
      ...group,
      items: navigation.value.filter((item) => item.group === group.id),
    }))
    .filter((group) => group.items.length > 0);
});
const titles = {
  docker: ["容器与部署", "跨设备管理 Compose 服务栈、容器与私有镜像仓库"],
  certificates: ["证书中心", "管理业务域名证书、自动续签与设备分发"],
  alerts: ["告警中心", "定位异常设备，跟踪处理进度和恢复情况"],
  api: ["个人账号", "管理 API Token 与登录安全"],
  access: ["访问控制", "组织人员、分配操作权限，管理设备的普通连接授权"],
  devices: ["设备总览", "连接状态清晰可见，每一次操作都有记录"],
  tasks: ["任务中心", "从授权到真实结果，追踪每条命令的生命周期"],
  audit: ["操作审计", "平台内操作、授权与输出查看的持久化记录"],
  terminals: ["终端会话", "查看连接记录与会话回放"],
  settings: ["系统设置", "查看平台运行方式，管理接入与证书设置"],
  upgrades: ["Agent 升级", "批量更新，跟踪每台设备的真实升级结果"],
};
let deviceSearchTimer: ReturnType<typeof setTimeout> | undefined;
let settingDeviceListState = false;
function setDeviceListState(state: DeviceListState = defaultDeviceListState) {
  settingDeviceListState = true;
  clearTimeout(deviceSearchTimer);
  devicePageNumber.value = state.page;
  devicePageLimit.value = state.limit;
  search.value = state.q;
  appliedDeviceSearch.value = state.q;
  deviceGroupFilter.value = state.group;
  settingDeviceListState = false;
}
function saveDeviceListState() {
  if (!user.value || !hasPermission(user.value, "devices.read")) return;
  const q = search.value.trim();
  writeDeviceListState(user.value, {
    // Save a pending search immediately, including when a reload beats debounce.
    page: q === appliedDeviceSearch.value ? devicePageNumber.value : 1,
    limit: devicePageLimit.value,
    q,
    group: deviceGroupFilter.value,
  });
}
function applyDeviceFilters() {
  if (settingDeviceListState) return;
  clearTimeout(deviceSearchTimer);
  appliedDeviceSearch.value = search.value.trim();
  devicePageNumber.value = 1;
  saveDeviceListState();
  pagedDevices.reset();
  if (
    user.value &&
    !user.value.must_change_password &&
    view.value === "devices" &&
    !detailDeviceId.value &&
    hasPermission(user.value, "devices.read")
  )
    void pagedDevices.load();
}
watch(
  search,
  () => {
    if (settingDeviceListState) return;
    clearTimeout(deviceSearchTimer);
    saveDeviceListState();
    deviceSearchTimer = setTimeout(applyDeviceFilters, 300);
  },
  { flush: "sync" },
);
watch([deviceGroupFilter, devicePageLimit], applyDeviceFilters, {
  flush: "sync",
});
function changeDevicePage(number: number) {
  if (pagedDevices.loading.value) return;
  devicePageNumber.value = number;
  saveDeviceListState();
  pagedDevices.reset();
  void pagedDevices.load();
}
const filteredDevices = pagedDevices.items;
const visibleDeviceIds = computed(() => filteredDevices.value.map((d) => d.id));
const allVisibleSelected = computed(
  () =>
    visibleDeviceIds.value.length > 0 &&
    visibleDeviceIds.value.every((id) => selectedDeviceIds.value.includes(id)),
);
const someVisibleSelected = computed(() =>
  visibleDeviceIds.value.some((id) => selectedDeviceIds.value.includes(id)),
);
function toggleVisibleDevices(selected: boolean) {
  selectedDeviceIds.value = selected
    ? [...new Set([...selectedDeviceIds.value, ...visibleDeviceIds.value])]
    : selectedDeviceIds.value.filter(
        (id) => !visibleDeviceIds.value.includes(id),
      );
}
function refreshDeviceTags() {
  void pagedDevices.load();
}
const filteredTasks = tasks;
const filteredAudit = audit;
const filteredSessions = terminalSessions;
const onlineCount = computed(
  () =>
    filteredDevices.value.filter((d) => d.control_online && !d.revoked_at)
      .length,
);
const activeCount = computed(() => overviewTaskList.data.value?.active ?? 0);
const unknownCount = computed(() => overviewTaskList.data.value?.unknown ?? 0);
const isExecAllowed = computed(
  () => agentEnabled.value && canExecute(user.value),
);

const logoutBusy = ref(false);
function mayLeaveFiles() {
  return (
    detailTab.value !== "files" ||
    !user.value ||
    !hasPermission(
      user.value,
      "files.read",
      detailDeviceId.value ?? undefined,
    ) ||
    window.dispatchEvent(
      new Event("farhelm:leaving-files", { cancelable: true }),
    )
  );
}
async function logout() {
  if (logoutBusy.value || !mayLeaveFiles()) return;
  logoutBusy.value = true;
  const generation = sessionGeneration;
  try {
    await api.request("/logout", { method: "POST", body: { v: 1 } });
    if (generation === sessionGeneration) clearSession();
  } catch {
    if (generation === sessionGeneration)
      error.value = "未能确认服务端注销，请重试退出登录。";
  } finally {
    logoutBusy.value = false;
  }
}
function clearSession(message = "", preserveSaved = false) {
  navigationReady = false;
  restoreAttempt++;
  restorePending.value = false;
  restoreBusy.value = false;
  restoreError.value = "";
  if (!preserveSaved) {
    writeTabSession(null);
    clearDeviceListState();
  }
  sessionGeneration++;
  taskGeneration++;
  resetFiles();
  api.setToken(null);
  user.value = null;
  alertId.value = undefined;
  passwordOpen.value = false;
  backToLogin();
  loginNotice.value = "";
  view.value = "devices";
  password.value = "";
  for (const list of Object.values(lists)) list.reset();
  setDeviceListState();
  deviceGroupOptions.value = [];
  overviewTaskList.reset();
  detailResource.reset();
  taskHistory.reset();
  auditHistory.reset();
  sessionHistory.reset();
  selectedDeviceIds.value = [];
  deviceGroupFilter.value = "";
  selectedTask.value = null;
  terminalTarget.value = null;
  authorizationDevice.value = undefined;
  connectionTab.value = "endpoint";
  healthTarget.value = null;
  networkTarget.value = null;
  detailDeviceId.value = null;
  initialAuditQuery.value = undefined;
  commandHistoryJump.value = 0;
  mobileNavOpen.value = false;
  networkRouteTarget.value = null;
  connectionTarget.value = undefined;
  connectionOpen.value = false;
  addDeviceOpen.value = false;
  sshTarget.value = null;
  enrollOpen.value = false;
  installTarget.value = undefined;
  execOpen.value = false;
  sessionError.value = undefined;
  sessionUpdatedAt.value = null;
  sessionLoading.value = false;
  userRefresh = undefined;
  error.value = "";
  loginError.value = message;
  loadingTask.value = false;
  search.value = "";
  if (refreshTimer) clearInterval(refreshTimer);
}
api.onUnauthorized = () =>
  clearSession(
    "登录已失效，请重新登录。若此前命令提交结果不明，请先核对任务中心",
  );
function passwordChanged() {
  clearSession();
  loginNotice.value = "密码修改成功，请使用新密码重新登录。";
}
function passwordUnconfirmed() {
  clearSession(
    "未能确认密码是否已修改，请先尝试用新密码登录；若失败，再使用原密码。请勿重复提交修改请求。",
  );
}
async function establishSession(
  verified: User,
  token: string,
  preferredView?: string,
) {
  if (
    !verified?.id ||
    !["admin", "ops", "business", "auditor"].includes(verified.role)
  )
    throw new ApiError("登录身份无效，请重新登录", 401);
  navigationReady = false;
  user.value = verified;
  if (hasPermission(verified, "devices.read") && !verified.must_change_password)
    setDeviceListState(readDeviceListState(verified));
  else {
    clearDeviceListState();
    setDeviceListState();
  }
  const requested = readAppRoute();
  const target =
    navigation.value.find(
      (item) => item.id === (requested?.view ?? preferredView),
    )?.id ??
    navigation.value[0]?.id ??
    "devices";
  navigateTo(
    {
      view: target,
      tab: requested?.tab,
      section: requested?.view === target ? requested.section : undefined,
      alertId: target === "alerts" ? requested?.alertId : undefined,
      deviceId:
        target === "devices" && requested?.view === "devices"
          ? requested.deviceId
          : null,
    },
    true,
  );
  sessionStorageAvailable.value = writeTabSession({ token, view: view.value });
  sessionGeneration++;
  if (verified.must_change_password) return;
  await refresh();
  if (user.value) {
    navigationReady = true;
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (!document.hidden && user.value && !refreshing.value) void refresh();
    }, 10_000);
  }
}
async function restoreLogin() {
  if (restoreBusy.value) return;
  const saved = readTabSession();
  if (!saved) {
    restorePending.value = false;
    return;
  }
  const attempt = ++restoreAttempt;
  restoreBusy.value = true;
  restoreError.value = "";
  api.setToken(saved.token);
  try {
    const verified = await api.request<User>("/me");
    if (attempt !== restoreAttempt) return;
    await establishSession(verified, saved.token, saved.view);
    if (attempt === restoreAttempt) restorePending.value = false;
  } catch (e) {
    if (attempt !== restoreAttempt) return;
    if (e instanceof ApiError && e.status === 401)
      clearSession("登录已失效，请重新登录。");
    else
      restoreError.value = "暂时无法校验登录状态，请检查网络或服务端后重试。";
  } finally {
    if (attempt === restoreAttempt) restoreBusy.value = false;
  }
}
watch([view, detailDeviceId], ([page]) => {
  const saved = user.value ? readTabSession() : null;
  if (saved)
    sessionStorageAvailable.value = writeTabSession({ ...saved, view: page });
  if (user.value && navigationReady) void refresh();
});
onMounted(() => {
  if ("scrollRestoration" in window.history)
    window.history.scrollRestoration = "manual";
  window.addEventListener("scroll", trackPosition, { passive: true });
  window.addEventListener("popstate", restoreRoute);
  window.addEventListener("hashchange", restoreRoute);
  document.addEventListener("visibilitychange", refreshVisible);
  if (restorePending.value) void restoreLogin();
});
async function login() {
  if (loginBusy.value) return;
  loginBusy.value = true;
  const generation = sessionGeneration;
  loginError.value = "";
  loginNotice.value = "";
  try {
    type Login =
      | { access_token: string; user: User }
      | { mfa_required: true; challenge_token: string; expires_at: number };
    const response = challenge.value
      ? await api.request<Login>("/login/totp", {
          method: "POST",
          body: {
            v: 1,
            challenge_token: challenge.value,
            code: mfaCode.value.trim(),
          },
        })
      : await api.request<Login>("/login", {
          method: "POST",
          body: { username: username.value, password: password.value },
        });
    if (generation !== sessionGeneration) return;
    if ("mfa_required" in response) {
      if (!response.challenge_token) throw new Error("登录响应格式错误");
      challenge.value = response.challenge_token;
      return;
    }
    backToLogin();
    if (!response.access_token || !response.user?.id)
      throw new Error("登录响应格式错误");
    api.setToken(response.access_token);
    const verified = await api.request<User>("/me");
    if (generation !== sessionGeneration) return;
    await establishSession(verified, response.access_token);
  } catch (e) {
    if (generation !== sessionGeneration) return;
    if (
      challenge.value &&
      !(e instanceof ApiError && e.code === "MFA_CHALLENGE_EXPIRED")
    )
      loginError.value =
        e instanceof ApiError && e.code === "INVALID_TOTP_CODE"
          ? "动态码或恢复码无效，已使用的验证码不能再次使用。"
          : e instanceof Error
            ? e.message
            : "验证失败";
    else clearSession(e instanceof Error ? e.message : "登录失败");
  } finally {
    mfaCode.value = password.value = "";
    loginBusy.value = false;
    await nextTick();
    mfaInput.value?.focus();
  }
}
async function closeTerminalSession(session: TerminalSession) {
  if (closingSession.value) return;
  closingSession.value = session.id;
  try {
    await api.request(
      `/terminal-sessions/${encodeURIComponent(session.id)}/close`,
      { method: "POST", body: { v: 1 } },
    );
    await refresh();
  } catch (e) {
    error.value = e instanceof Error ? e.message : "关闭会话失败";
  } finally {
    closingSession.value = null;
  }
}
let userRefresh: Promise<void> | undefined;
function refreshTargets() {
  const targets = [];
  if (hasPermission(user.value, "devices.read")) {
    if (
      view.value === "devices" &&
      (!detailDeviceId.value ||
        hasPermission(user.value, "devices.read", detailDeviceId.value))
    )
      targets.push(detailDeviceId.value ? detailResource : pagedDevices);
  }
  if (hasPermission(user.value, "tasks.read")) {
    if (view.value === "devices" && !detailDeviceId.value)
      targets.push(overviewTaskList);
    if (view.value === "tasks") targets.push(taskList);
  }
  if (view.value === "audit" && hasPermission(user.value, "audit.read"))
    targets.push(auditList);
  if (
    view.value === "terminals" &&
    hasPermission(user.value, "recordings.read")
  )
    targets.push(sessionList);
  return targets;
}
function refreshUser() {
  if (userRefresh) return userRefresh;
  const generation = sessionGeneration;
  sessionLoading.value = true;
  userRefresh = (async () => {
    try {
      const freshUser = await api.request<User>("/me");
      if (generation !== sessionGeneration) return;
      const scopeChanged =
        !user.value ||
        deviceListAuthorization(user.value) !==
          deviceListAuthorization(freshUser);
      if (scopeChanged) {
        taskHistory.reset();
        auditHistory.reset();
        sessionHistory.reset();
        selectedTask.value = null;
        taskGeneration++;
        loadingTask.value = false;
        execOpen.value = false;
        overviewTaskList.reset();
        pagedDevices.reset();
        clearDeviceListState();
        setDeviceListState();
        deviceGroupOptions.value = [];
        selectedDeviceIds.value = [];
        detailResource.reset();
      }
      user.value = freshUser;
      if (
        detailDeviceId.value &&
        !hasPermission(freshUser, "devices.read", detailDeviceId.value)
      ) {
        detailResource.reset();
        detailResource.error.value = "设备不存在或无权查看";
      }
      sessionError.value = undefined;
      sessionUpdatedAt.value = Date.now();
      const permissions = {
        devices: "devices.read",
        tasks: "tasks.read",
        audit: "audit.read",
        terminals: "recordings.read",
      } as const;
      for (const key of Object.keys(lists) as (keyof typeof lists)[])
        if (!hasPermission(freshUser, permissions[key])) lists[key].reset();
      if (!hasPermission(freshUser, "tasks.read")) overviewTaskList.reset();
      if (!navigation.value.some((item) => item.id === view.value))
        navigateTo(
          { view: navigation.value[0]?.id ?? "devices", deviceId: null },
          true,
        );
    } catch (e) {
      if (generation === sessionGeneration)
        sessionError.value = e instanceof Error ? e : Error("身份校验失败");
    } finally {
      if (generation === sessionGeneration) {
        sessionLoading.value = false;
        userRefresh = undefined;
      }
    }
  })();
  return userRefresh;
}
function refreshVisible() {
  if (!document.hidden && user.value && navigationReady && !refreshing.value)
    void refresh();
}
async function refresh() {
  if (!user.value || user.value.must_change_password) return;
  const generation = sessionGeneration;
  await refreshUser();
  if (
    generation !== sessionGeneration ||
    !user.value ||
    user.value.must_change_password ||
    sessionError.value
  )
    return;
  await Promise.all(refreshTargets().map((list) => list.load()));
  if (generation === sessionGeneration) {
    if (view.value === "tasks" && selectedTask.value && !loadingTask.value)
      await selectTask(selectedTask.value.task_id, true);
  }
}
function serviceAudit(id: string) {
  if (!detailDevice.value || !hasPermission(user.value, "audit.read")) return;
  openDevice(detailDevice.value.id, "activity");
  initialAuditQuery.value = id;
}
async function selectTask(id: string, quiet = false) {
  const generation = ++taskGeneration;
  const session = sessionGeneration;
  if (!quiet) {
    loadingTask.value = true;
    if (view.value !== "tasks") switchView("tasks");
  }
  try {
    const task = await api.request<Task>(`/tasks/${encodeURIComponent(id)}`);
    if (generation === taskGeneration && session === sessionGeneration)
      selectedTask.value = task;
  } catch (e) {
    if (session === sessionGeneration && generation === taskGeneration)
      error.value = e instanceof Error ? e.message : "任务读取失败";
  } finally {
    if (generation === taskGeneration) loadingTask.value = false;
  }
}
function openExec(id = "") {
  execDevice.value = id;
  execOpen.value = true;
}
async function onCreated(id: string) {
  navigateTo({ view: "tasks", deviceId: null });
  await refresh();
  await selectTask(id);
}
function navigateTo(route: AppRoute, replace = false) {
  if (
    (route.deviceId !== detailDeviceId.value ||
      route.tab !== detailTab.value) &&
    !mayLeaveFiles()
  ) {
    const current = routeHash({
      view: view.value,
      deviceId: detailDeviceId.value,
      tab: detailTab.value,
    });
    if (window.location.hash !== current)
      window.history.replaceState(null, "", current);
    return;
  }
  mobileNavOpen.value = false;
  if (route.deviceId !== detailDeviceId.value || route.tab !== "activity") {
    commandHistoryJump.value = 0;
    initialAuditQuery.value = undefined;
  }
  alertId.value = route.view === "alerts" ? route.alertId : undefined;
  alertHint.value = undefined;
  routeSection.value = route.section;
  if (route.view === "api") accountTab.value = route.section ?? "tokens";
  if (route.view === "settings")
    activeSettingSection.value =
      settingSections.value.find((s) => s.visible && s.id === route.section)
        ?.id ?? (user.value?.api_token_id ? "status" : "security");
  view.value = route.view;
  detailDeviceId.value = route.deviceId;
  detailTab.value = route.deviceId ? route.tab : undefined;
  if (!route.deviceId) {
    resourcePeriod.value = { range: "1h" };
    mountPeriod.value = { range: "7d" };
  }
  const hash = routeHash(route);
  const changed = window.location.hash !== hash;
  const saved = replace ? window.history.state?.scrollY : undefined;
  if (changed && !replace) savePosition();
  if (changed)
    window.history[replace ? "replaceState" : "pushState"](
      null,
      "",
      window.location.pathname + window.location.search + hash,
    );
  positionPage(
    replace && typeof saved === "number" ? saved : 0,
    route.view === "settings" && route.section && !saved
      ? activeSettingSection.value
      : undefined,
  );
}
function restoreRoute(event: Event) {
  if (
    event.type === "hashchange" &&
    readAppRoute()?.section === routeSection.value &&
    window.location.hash ===
      routeHash({
        view: view.value,
        tab: detailTab.value,
        deviceId: detailDeviceId.value,
        section: routeSection.value,
        alertId: alertId.value,
      })
  )
    return;
  const requested = readAppRoute() ?? { view: "devices", deviceId: null };
  const route: AppRoute =
    user.value && !navigation.value.some((item) => item.id === requested.view)
      ? { view: navigation.value[0]?.id ?? "devices", deviceId: null }
      : requested;
  navigateTo(route, true);
}
function openDevice(id: string, tab?: DetailPage, section?: string) {
  navigateTo({ view: "devices", deviceId: id, tab, section });
}
function switchView(id: View) {
  mobileNavOpen.value = false;
  if (!navigation.value.some((item) => item.id === id)) return;
  const unchanged = view.value === id && !detailDeviceId.value;
  navigateTo({ view: id, deviceId: null });
  if (id !== "access") authorizationDevice.value = undefined;
  error.value = "";
  if (unchanged) void refresh();
}
function openAccountSecurity() {
  if (!user.value || user.value.api_token_id) return;
  mobileNavOpen.value = false;
  navigateTo({ view: "api", deviceId: null, section: "security" });
}
function selectDeviceAccess(kind: "ssh" | "agent") {
  addDeviceOpen.value = false;
  if (kind === "ssh") {
    connectionTarget.value = undefined;
    connectionTab.value = "endpoint";
    connectionOpen.value = true;
  } else {
    installTarget.value = undefined;
    enrollOpen.value = true;
  }
}
async function revoke(device: Device) {
  if (
    user.value?.role !== "admin" ||
    revokeBusy.value ||
    !window.confirm(
      `撤销设备「${device.name}」的访问权限？旧连接将被关闭，后续认证被拒绝。此操作不会证明正在运行的命令已停止。`,
    )
  )
    return;
  revokeBusy.value = device.id;
  try {
    await api.request(`/devices/${encodeURIComponent(device.id)}/revoke`, {
      method: "POST",
      body: { v: 1 },
    });
    await refresh();
  } catch (e) {
    error.value = e instanceof Error ? e.message : "撤销失败";
  } finally {
    revokeBusy.value = null;
  }
}
function handleDeviceAction(kind: string, device: Device) {
  switch (kind) {
    case "command-history":
      openDevice(device.id, "activity");
      initialAuditQuery.value = undefined;
      commandHistoryJump.value++;
      break;
    case "terminal":
      terminalTarget.value = {
        id: device.id,
        name: device.name,
      };
      break;
    case "connection":
      connectionTab.value = "endpoint";
      connectionTarget.value = device;
      connectionOpen.value = true;
      break;
    case "install":
      installTarget.value = device;
      enrollOpen.value = true;
      break;
    case "network":
      networkTarget.value = device;
      break;
    case "health":
      healthTarget.value = device;
      break;
    case "ssh":
      sshTarget.value = device;
      break;
    case "exec":
      openExec(device.id);
      break;
    case "revoke":
      void revoke(device);
      break;
  }
}
function deviceName(id: string) {
  return devices.value.find((d) => d.id === id)?.name ?? id;
}
onBeforeUnmount(() => {
  clearTimeout(deviceSearchTimer);
  stopPositioning();
  window.removeEventListener("scroll", trackPosition);
  window.removeEventListener("popstate", restoreRoute);
  window.removeEventListener("hashchange", restoreRoute);
  document.removeEventListener("visibilitychange", refreshVisible);
  clearSession("", true);
  api.onUnauthorized = undefined;
});
</script>
<template>
  <div v-if="!user" class="login-shell">
    <section class="login-story">
      <a class="brand" href="/" aria-label="Farhelm 遥舵首页"
        ><span class="brand-mark">f<span>•</span></span
        ><span>Farhelm<small>遥舵 · 设备管理控制台</small></span></a
      >
      <div class="story-main">
        <div class="eyebrow">CONNECTED. CONTROLLED. ACCOUNTABLE.</div>
        <h1>分散设备<br />一处掌控<span>。</span></h1>
        <p>
          主动连接，授权执行，结果留痕。<br />为每一台 Linux
          设备建立清晰的操作记录。
        </p>
        <div class="connection-art" aria-hidden="true">
          <span class="art-node">01</span><span class="art-line"></span
          ><span class="art-core">F</span><span class="art-line"></span
          ><span class="art-node">02</span>
        </div>
      </div>
      <div class="story-foot">
        <span class="dot"></span>集中接入 · 权限隔离 · 全链路审计
      </div>
    </section>
    <main class="login-main">
      <div class="login-card">
        <div class="eyebrow">FARHELM CONSOLE</div>
        <div v-if="restorePending" class="session-restore" aria-live="polite">
          <h2>{{ restoreBusy ? "正在恢复登录…" : "恢复登录" }}</h2>
          <p v-if="!restoreError" class="muted">正在校验会话，请稍候</p>
          <p v-else class="notice danger" role="alert">{{ restoreError }}</p>
          <button
            v-if="restoreError"
            class="button primary"
            :disabled="restoreBusy"
            @click="restoreLogin"
          >
            重试恢复登录
          </button>
        </div>
        <template v-else>
          <h2>{{ challenge ? "两步验证" : "登录控制台" }}</h2>
          <p class="muted">
            {{
              challenge
                ? "请输入验证器中的 6 位动态码或一次性恢复码。"
                : "使用管理员配置的平台账号继续"
            }}
          </p>
          <form @submit.prevent="login">
            <label v-if="challenge"
              >动态码或恢复码<input
                ref="mfaInput"
                v-model="mfaCode"
                name="code"
                autocomplete="one-time-code"
                autocapitalize="characters"
                spellcheck="false"
                required
                maxlength="9"
                placeholder="123456 或 XXXX-XXXX"
                :disabled="loginBusy"
            /></label>
            <template v-else>
              <label
                >账号<input
                  v-model="username"
                  name="username"
                  autocomplete="username"
                  required
                  maxlength="128"
                  autofocus
                  placeholder="输入平台账号" /></label
              ><label
                >密码<input
                  v-model="password"
                  name="password"
                  type="password"
                  autocomplete="current-password"
                  required
                  maxlength="1024"
                  placeholder="输入密码"
              /></label>
            </template>
            <div v-if="loginNotice" class="notice" role="status">
              {{ loginNotice }}
            </div>
            <div v-if="loginError" class="notice danger" role="alert">
              {{ loginError }}
            </div>
            <button class="button primary login-button" :disabled="loginBusy">
              {{
                loginBusy ? "正在验证…" : challenge ? "验证并登录" : "登录 →"
              }}
            </button>
            <button
              v-if="challenge"
              type="button"
              class="text-button back-to-login"
              :disabled="loginBusy"
              @click="backToLogin"
            >
              返回重新登录
            </button>
          </form>
          <p class="login-note">
            当前标签页刷新后可恢复登录，会话过期需重新登录。不会保存账号密码
          </p>
        </template>
        <div class="login-footer">
          <span>{{ pageUsesHttps ? "HTTPS / WSS" : "HTTP / WS" }}</span
          ><span>身份与设备范围校验</span>
        </div>
      </div>
    </main>
  </div>
  <main v-else-if="user.must_change_password" class="first-password-screen">
    <ChangePasswordPanel
      :username="user.username"
      required
      :logout-busy="logoutBusy"
      @logout="logout"
      @changed="passwordChanged"
      @unconfirmed="passwordUnconfirmed"
    >
      <p v-if="error" class="notice danger" role="alert">{{ error }}</p>
    </ChangePasswordPanel>
  </main>
  <div
    v-else
    class="app-shell"
    :class="{
      'sidebar-collapsed': !narrow && effectiveSidebarCollapsed,
      'mobile-nav-open': mobileNavOpen,
    }"
  >
    <div
      class="sidebar-backdrop"
      aria-hidden="true"
      @click="mobileNavOpen = false"
    />
    <ChangePasswordPanel
      v-if="passwordOpen"
      :username="user.username"
      @close="passwordOpen = false"
      @changed="passwordChanged"
      @unconfirmed="passwordUnconfirmed"
    />
    <aside class="sidebar">
      <div class="sidebar-header">
        <button
          v-if="deviceMode"
          type="button"
          class="device-back"
          aria-label="← 返回设备列表"
          title="← 返回设备列表"
          @click="switchView('devices')"
        >
          ← <span class="nav-text">返回设备列表</span>
        </button>
        <div v-else class="brand">
          <span class="brand-mark">f<span>•</span></span
          ><span>Farhelm<small>遥舵控制台</small></span>
        </div>
        <button
          class="icon-button sidebar-toggle"
          type="button"
          :aria-label="effectiveSidebarCollapsed ? '展开侧边栏' : '收起侧边栏'"
          :title="effectiveSidebarCollapsed ? '展开侧边栏' : '收起侧边栏'"
          @click="effectiveSidebarCollapsed = !effectiveSidebarCollapsed"
        >
          <AppIcon name="panel-left" :size="16" />
        </button>
      </div>
      <DeviceContext
        v-if="deviceMode && detailDevice && !mobileControls"
        :key="detailDevice.id"
        :device="detailDevice"
        @select="switchDevice"
      />
      <div
        :key="'pages-' + detailDevice?.id"
        ref="sidebarScroll"
        class="sidebar-scroll"
      >
        <nav
          v-if="deviceMode && detailDevice"
          class="device-pages"
          aria-label="设备页面"
        >
          <div
            v-for="group in deviceGroups"
            :key="group.label"
            class="nav-group"
          >
            <div class="nav-label">{{ group.label }}</div>
            <button
              v-for="item in group.items"
              :key="item.label"
              type="button"
              :class="{ active: activePage === item.id }"
              :aria-current="activePage === item.id ? 'page' : undefined"
              :title="item.label"
              @click="openDevice(detailDevice.id, item.id)"
            >
              <span class="nav-icon" aria-hidden="true"
                ><AppIcon :name="item.icon" :size="17"
              /></span>
              <span class="nav-text">{{ item.label }}</span>
            </button>
          </div>
        </nav>
        <nav v-else aria-label="主导航">
          <div
            v-for="group in navigationGroups"
            :key="group.id"
            class="nav-group"
          >
            <div v-if="group.label" class="nav-label">{{ group.label }}</div>
            <button
              v-for="item in group.items"
              :key="item.id"
              :class="{ active: view === item.id }"
              :aria-current="view === item.id ? 'page' : undefined"
              :title="item.label"
              @click="switchView(item.id)"
            >
              <span class="nav-icon" aria-hidden="true"
                ><AppIcon :name="item.icon" :size="17" /></span
              ><span class="nav-text"
                >{{ item.label
                }}<template v-if="item.id === 'api'">
                  · API Token</template
                ></span
              ><span
                v-if="item.id === 'tasks' && tasksReady && activeCount"
                class="nav-count"
                >{{ activeCount }}</span
              ><span
                v-if="item.id === 'alerts' && alertCount"
                class="nav-count"
                title="未确认告警"
                >{{ alertCount }}</span
              >
            </button>
          </div>
        </nav>
      </div>
      <div class="sidebar-footer account">
        <button
          type="button"
          class="account-profile"
          :disabled="!!user.api_token_id"
          :title="user.api_token_id ? user.username : '账号安全与 2FA'"
          :aria-label="
            user.api_token_id
              ? user.username
              : user.username + '，账号安全与 2FA'
          "
          @click="openAccountSecurity"
        >
          <span class="avatar">
            {{ user.username.slice(0, 1).toUpperCase() }}
            <span
              v-if="!user.totp_enabled && !user.api_token_id"
              class="totp-dot"
              title="建议开启两步验证"
            ></span>
          </span>
          <span class="account-meta">
            <strong>{{ user.username }}</strong>
            <small>{{
              user.role_names?.join(" / ") || roleLabels[user.role]
            }}</small>
          </span>
        </button>
        <button
          class="icon-button account-password"
          aria-label="修改密码"
          title="修改密码"
          @click="passwordOpen = true"
        >
          <AppIcon name="lock" :size="16" />
        </button>
        <button
          class="icon-button"
          aria-label="退出登录"
          title="退出登录"
          @click="logout()"
          :disabled="logoutBusy"
        >
          <AppIcon name="logout" :size="16" />
        </button>
      </div>
    </aside>
    <div class="workspace">
      <header class="topbar">
        <div class="topbar-left">
          <button
            type="button"
            class="icon-button mobile-menu-btn"
            aria-label="打开导航菜单"
            :aria-expanded="mobileNavOpen"
            @click="mobileNavOpen = !mobileNavOpen"
          >
            <AppIcon name="menu" :size="18" />
          </button>
          <div v-if="view === 'devices' && detailDeviceId" class="breadcrumb">
            <button
              type="button"
              class="text-button"
              @click="switchView('devices')"
            >
              设备总览
            </button>
            <span>/</span>
            <strong class="topbar-title">{{
              detailDevice?.name ?? "设备详情"
            }}</strong>
          </div>
          <div v-else class="topbar-title-group">
            <h1 class="topbar-title">{{ titles[view][0] }}</h1>
            <span class="topbar-subtitle">{{ titles[view][1] }}</span>
          </div>
        </div>
        <div class="topbar-right">
          <AlertBell
            v-if="hasPermission(user, 'alerts.read')"
            :key="authorizationKey"
            :refresh="alertRefresh"
            @count="alertCount = $event"
            @open="openAlert"
          />
          <HealthBadge
            :value="currentReady ? true : null"
            :good="
              detailDeviceId
                ? '设备已更新'
                : currentList
                  ? '列表已更新'
                  : '会话有效'
            "
          /><span class="muted small">{{
            lastUpdated ? `更新于 ${formatTime(lastUpdated)}` : "尚未获取数据"
          }}</span
          ><button
            v-if="
              view !== 'settings' &&
              view !== 'upgrades' &&
              view !== 'access' &&
              view !== 'docker' &&
              view !== 'certificates' &&
              view !== 'alerts' &&
              view !== 'api'
            "
            class="button secondary small"
            :disabled="refreshing"
            :title="detailDeviceId ? '刷新设备状态' : undefined"
            @click="refresh()"
          >
            <AppIcon name="refresh" :size="14" />
            <template v-if="refreshing">刷新中…</template>
            <template v-else><span class="sr-only">↻ </span>刷新</template>
          </button>
          <div class="heading-actions">
            <button
              v-if="
                user.role === 'admin' && view === 'devices' && !detailDeviceId
              "
              class="button primary small"
              :disabled="connectionOpen || addDeviceOpen || enrollOpen"
              @click="addDeviceOpen = true"
            >
              ＋ 添加设备
            </button>
            <button
              v-if="isExecAllowed && view === 'tasks'"
              class="button primary small"
              :disabled="execOpen"
              @click="openExec()"
            >
              新建命令任务
            </button>
          </div>
        </div>
      </header>
      <main class="main-content">
        <div v-if="!sessionStorageAvailable" class="notice" role="status">
          浏览器未允许保存标签页会话，本次登录可正常使用，刷新后需重新登录。
        </div>
        <div v-if="sessionAlert" class="notice danger" role="alert">
          身份校验刷新失败：{{ sessionAlert }}。当前数据可能已过期，请重试刷新。
        </div>
        <div v-if="listError" class="notice danger" role="alert">
          {{ detailDeviceId ? "设备详情读取失败" : "当前列表刷新失败" }}：{{
            listError
          }}<span v-if="lastUpdated">。保留上次成功读取的数据</span>。
          <span v-if="view === 'devices'">当前设备状态未知。</span>
        </div>
        <div
          v-if="
            ['tasks', 'audit', 'terminals', 'access', 'api'].includes(view) &&
            deviceError
          "
          class="notice danger"
          role="alert"
        >
          设备信息刷新失败：{{
            deviceError
          }}。设备名称可能已过期，当前页面的独立查询仍可继续。
        </div>
        <div
          v-if="view === 'devices' && !detailDeviceId && taskError"
          class="notice danger"
          role="alert"
        >
          任务概况刷新失败：{{ taskError }}。设备连接状态与操作不受此错误影响。
        </div>
        <div v-if="error" class="notice danger" role="alert">
          {{ error }}
          <button class="text-button" @click="error = ''">关闭提示</button>
        </div>
        <section
          v-if="view === 'devices' && navigation.length && !detailDeviceId"
          class="metric-grid"
          aria-label="设备概况"
        >
          <div class="metric">
            <span>授权范围内设备</span
            ><strong
              >{{
                lastUpdated
                  ? (pagedDevices.page.value?.visible_total ??
                    filteredDevices.length)
                  : "—"
              }}<small>台</small></strong
            >
            <p>全部授权设备，含其他页</p>
          </div>
          <div class="metric">
            <span><span class="dot green"></span>本页 Agent 在线</span
            ><strong
              >{{ apiReady ? onlineCount : "—" }}<small>台</small></strong
            >
            <p>按心跳统计，不含 SSH</p>
          </div>
          <div class="metric">
            <span>全部可见 · 任务进行中</span
            ><strong
              >{{ tasksReady ? activeCount : "—" }}<small>条</small></strong
            >
            <p>全部可见任务，含排队中</p>
          </div>
          <div class="metric">
            <span>全部可见 · 任务待核对</span
            ><strong :class="unknownCount ? 'text-warning' : ''"
              >{{ tasksReady ? unknownCount : "—" }}<small>条</small></strong
            >
            <p>结果未确认，不自动重跑</p>
          </div>
        </section>
        <p v-if="!navigation.length" class="notice">
          当前账号尚未分配操作权限，请联系管理员配置角色和设备范围。
        </p>
        <DockerHubPanel
          v-if="view === 'docker' && hasPermission(user, 'docker.read')"
          :key="authorizationKey"
          :user="user"
          @device="openDevice($event, 'docker')"
          @task="selectTask($event)"
        />
        <CertCenterPanel
          v-if="view === 'certificates' && canManageCertificates"
          :key="authorizationKey"
          :user="user"
          @task="selectTask($event)"
        />
        <AlertCenter
          v-if="view === 'alerts' && hasPermission(user, 'alerts.read')"
          :key="authorizationKey"
          :state="alertState"
          :section="alertId ? alertState.mode : (routeSection ?? 'overview')"
          @section="switchSection"
          :selected="alertId"
          :user="user"
          @open="openAlert"
          @health="healthAlert"
          @locate="locateAlert"
          @changed="alertRefresh++"
        />
        <template v-if="view === 'api' && !user.api_token_id">
          <AppTabs
            :model-value="accountTab"
            @update:model-value="switchSection"
            class="account-tabs"
            :items="accountTabs"
            label="个人账号"
          />
          <ApiTokensPanel
            v-if="accountTab === 'tokens'"
            :key="authorizationKey"
            :current-user-id="user.id"
            :device-scope="user.device_scope"
            :devices="devices"
          >
            <template #permission-help>
              <span
                v-if="user.permissions?.length === 0"
                class="mobile-account-notice"
              >
                <span
                  >当前账号尚未分配操作权限，请联系管理员配置角色和设备范围。</span
                >
                <button class="text-button" @click="passwordOpen = true">
                  修改密码
                </button>
              </span>
            </template>
          </ApiTokensPanel>
          <TotpSettingsPanel
            v-else
            embedded
            :username="user.username"
            @changed="user.totp_enabled = $event"
            @password="passwordOpen = true"
          />
        </template>
        <AccessControlPanel
          v-if="view === 'access' && user.role === 'admin'"
          :key="authorizationKey"
          :current-user-id="user.id"
          :devices="devices"
          :device-id="authorizationDevice"
          @clear-device="authorizationDevice = undefined"
          @self-reset="clearSession('两步验证已重置，请重新登录。')"
        />
        <div
          v-if="view === 'settings' && user.role === 'admin'"
          class="settings-layout"
        >
          <aside class="settings-nav panel" aria-label="系统设置目录">
            <div class="settings-nav-label">设置分类</div>
            <button
              v-for="section in settingSections.filter((s) => s.visible)"
              :key="section.id"
              type="button"
              class="settings-nav-item"
              :aria-current="
                activeSettingSection === section.id ? 'location' : undefined
              "
              @click="jumpToSettingSection(section.id)"
            >
              {{ section.label }}
            </button>
          </aside>
          <div class="settings-sections">
            <div
              v-if="!user.api_token_id"
              id="settings-section-security"
              class="settings-section-anchor"
            >
              <div class="panel panel-heading">
                <div>
                  <h2>个人账号安全</h2>
                  <p class="field-hint">
                    密码、两步验证与恢复码在个人账号中管理。
                  </p>
                </div>
                <button class="button secondary" @click="openAccountSecurity">
                  前往账号安全
                </button>
              </div>
            </div>
            <div id="settings-section-status" class="settings-section-anchor">
              <PlatformStatusPanel :key="user.id" />
            </div>
            <div
              v-if="!user.api_token_id"
              id="settings-section-upgrade"
              class="settings-section-anchor"
            >
              <SystemUpgradePanel
                :totp-enabled="!!user.totp_enabled"
                @reconnecting="upgradeConnectionChanged"
              />
            </div>
            <div
              v-if="user.runtime"
              id="settings-section-deployment"
              class="settings-section-anchor"
            >
              <DeploymentPanel :runtime="user.runtime" @saved="refresh" />
            </div>
            <div
              v-if="agentEnabled"
              id="settings-section-agent"
              class="settings-section-anchor"
            >
              <SystemSettingsPanel @saved="refresh" />
            </div>
            <div id="settings-section-limits" class="settings-section-anchor">
              <ConnectionLimitsPanel />
            </div>
            <div id="settings-section-network" class="settings-section-anchor">
              <NetworkSettingsPanel @saved="refresh" />
            </div>
            <div
              v-if="httpsEnabled"
              id="settings-section-certificates"
              class="settings-section-anchor"
            >
              <CertificateSettingsPanel
                :agent-enabled="agentEnabled"
                :show-cert-center="canManageCertificates"
              />
            </div>
          </div>
        </div>
        <AgentUpgradePanel
          v-if="view === 'upgrades' && user.role === 'admin'"
        />
        <section
          v-if="view === 'devices' && detailDeviceId && !detailDevice"
          class="panel detail-unavailable"
        >
          <button class="button secondary" @click="switchView('devices')">
            ← 返回设备列表
          </button>
          <p>
            {{
              detailResource.loading.value
                ? "正在读取设备详情…"
                : "无法显示设备详情，可返回设备列表或刷新重试。"
            }}
          </p>
        </section>
        <DeviceDetail
          v-if="view === 'devices' && detailDevice"
          :key="detailDevice.id"
          :alert-hint="alertHint"
          @terminal="openConfigTerminal"
          @alert-changed="alertRefresh++"
          :device="detailDevice"
          :tab="detailTab"
          :section="routeSection"
          @section="switchSection"
          v-model:period="resourcePeriod"
          v-model:mount-period="mountPeriod"
          @navigate="
            (tab, section) => openDevice(detailDevice!.id, tab, section)
          "
          @task="selectTask($event)"
          @install="handleDeviceAction('install', detailDevice!)"
          @health="handleDeviceAction('health', detailDevice!)"
          @audit="serviceAudit"
          :user="user"
          :ready="currentReady"
          @changed="refresh"
        >
          <template #status>
            <button
              v-if="!detailTab && hasPermission(user, 'audit.read')"
              type="button"
              class="text-button small"
              @click="switchView('audit')"
            >
              全局操作审计
            </button>
            <DeviceAlertCount
              v-if="
                !detailDevice.revoked_at &&
                hasPermission(user, 'alerts.read', detailDevice.id)
              "
              :key="authorizationKey"
              :ready="currentReady"
              :id="detailDevice.id"
              @click="openDevice(detailDevice.id, 'alerts')"
            />
            <BusinessHealth
              v-if="agentEnabled"
              :device="detailDevice"
              :ready="currentReady"
              single
              :revision="healthRevision"
              @open="handleDeviceAction('health', detailDevice)"
            />
          </template>
          <template #mobile-controls>
            <DeviceContext
              v-if="mobileControls"
              compact
              :device="detailDevice"
              @back="switchView('devices')"
              @select="switchDevice"
            />
          </template>
          <template #actions="{ network }">
            <DeviceActions
              detail
              :device="detailDevice"
              :user="user"
              :ready="currentReady"
              :agent-enabled="agentEnabled"
              :revoking="revokeBusy === detailDevice.id"
              :busy="{
                terminal: !!terminalTarget,
                connection: connectionOpen,
                install: enrollOpen,
                network: !!networkTarget,
                health: !!healthTarget,
                ssh: !!sshTarget,
                exec: execOpen,
                revoke: !!revokeBusy,
              }"
              @action="handleDeviceAction($event, detailDevice)"
            />
            <button
              v-if="
                !network &&
                agentEnabled &&
                detailDevice.connection_kind !== 'ssh'
              "
              class="button secondary small"
              :disabled="!currentReady"
              @click="openDevice(detailDevice.id, 'network-records')"
            >
              事件记录
            </button>
          </template>
          <template #activity>
            <DeviceActivityPanel
              :key="detailDevice.id + authorizationKey"
              :user="user"
              :device-id="detailDevice.id"
              :device-name="detailDevice.name"
              :jump-key="commandHistoryJump"
              :initial-tab="initialAuditQuery ? 'audit' : undefined"
              :initial-audit-query="initialAuditQuery"
              @task="selectTask($event)"
              @replay="
                (session, seq) => {
                  terminalTarget = {
                    id: detailDevice!.id,
                    name: detailDevice!.name,
                    recording: session,
                    recordingStartSeq: seq,
                  };
                }
              "
            />
          </template>
        </DeviceDetail>
        <div
          v-if="
            navigation.length &&
            !(view === 'devices' && detailDeviceId) &&
            view !== 'settings' &&
            view !== 'upgrades' &&
            view !== 'access' &&
            view !== 'docker' &&
            view !== 'certificates' &&
            view !== 'alerts' &&
            view !== 'api'
          "
          class="content-grid"
        >
          <div class="content-primary">
            <section class="panel list-panel">
              <div v-if="view !== 'devices'" class="list-toolbar">
                <div>
                  <h2>
                    {{
                      view === "tasks"
                        ? "执行历史"
                        : view === "terminals"
                          ? "终端会话"
                          : "审计记录"
                    }}<span class="count"
                      >本页
                      {{
                        view === "tasks"
                          ? tasks.length
                          : view === "terminals"
                            ? terminalSessions.length
                            : audit.length
                      }}
                      条</span
                    >
                  </h2>
                  <p v-if="view === 'tasks'" class="field-hint">
                    {{
                      hasPermission(user, "tasks.read_all")
                        ? "可查看授权设备上所有用户的任务及输出"
                        : "仅展示本人在授权设备上的任务及输出"
                    }}
                  </p>
                  <p v-else-if="view === 'terminals'" class="field-hint">
                    {{
                      user.role === "admin" ||
                      hasPermission(user, "recordings.read_all")
                        ? "可查看授权设备上所有用户的会话与录制"
                        : "仅展示本人在授权设备上的会话与录制"
                    }}
                  </p>
                  <p v-else-if="view === 'audit'" class="field-hint">
                    {{
                      hasPermission(user, "audit.read_all")
                        ? "可查看本人及授权范围内其他用户的操作审计"
                        : "仅展示本人的操作审计"
                    }}
                  </p>
                </div>
              </div>
              <HistoryFilters
                v-if="currentHistory"
                :key="historyState.kind + authorizationKey"
                :kind="historyState.kind"
                :filters="historyState.filters"
                :devices="devices"
                @apply="applyHistoryFilters"
              />
              <div v-if="view === 'devices'" class="device-list-filters">
                <DeviceGroupTools
                  :key="
                    user.id +
                    JSON.stringify([
                      user.role,
                      user.device_scope,
                      user.permissions,
                    ])
                  "
                  :devices="filteredDevices"
                  :group-options="deviceGroupOptions"
                  paged
                  :admin="user.role === 'admin'"
                  v-model:filter="deviceGroupFilter"
                  v-model:selected-ids="selectedDeviceIds"
                  :visible-ids="visibleDeviceIds"
                  @changed="refreshDeviceTags"
                />
                <label class="search-label"
                  ><span class="sr-only">筛选当前列表</span
                  ><input
                    v-model="search"
                    type="search"
                    placeholder="搜索名称、ID、IP、版本或组名"
                    maxlength="256"
                    @keydown.enter="applyDeviceFilters"
                    aria-label="筛选当前列表"
                /></label>
              </div>
              <div v-if="!lastUpdated" class="empty-state">
                <span class="empty-icon"
                  ><AppIcon name="refresh" :size="20"
                /></span>
                <h3>{{ refreshing ? "正在连接服务端" : "尚未读取到数据" }}</h3>
                <p>
                  {{
                    refreshing
                      ? "获取授权范围内的真实设备与任务"
                      : "请检查 API 服务与同源代理配置后刷新"
                  }}
                </p>
              </div>
              <template v-else-if="view === 'devices'"
                ><div v-if="!filteredDevices.length" class="empty-state">
                  <span class="empty-icon"
                    ><AppIcon name="devices" :size="20"
                  /></span>
                  <h3>
                    {{
                      search || deviceGroupFilter
                        ? "没有匹配的设备"
                        : "还没有已授权设备"
                    }}
                  </h3>
                  <p>
                    {{
                      search || deviceGroupFilter
                        ? "尝试其他设备组、名称或设备 ID"
                        : user.role === "admin"
                          ? agentEnabled
                            ? "点击“添加设备”，选择 SSH 或 Agent 接入"
                            : "点击“添加设备”，配置 SSH 接入"
                          : "请联系管理员完成设备注册与范围授权"
                    }}
                  </p>
                </div>
                <div v-else class="table-scroll">
                  <label
                    v-if="user.role === 'admin'"
                    class="mobile-device-selection"
                  >
                    <input
                      type="checkbox"
                      :checked="allVisibleSelected"
                      :indeterminate="
                        someVisibleSelected && !allVisibleSelected
                      "
                      @change="
                        toggleVisibleDevices(
                          ($event.target as HTMLInputElement).checked,
                        )
                      "
                    />选择当前页设备
                  </label>
                  <table
                    class="device-table"
                    :class="{ 'has-selection': user.role === 'admin' }"
                  >
                    <thead>
                      <tr>
                        <th
                          v-if="user.role === 'admin'"
                          class="device-selection"
                        >
                          <input
                            type="checkbox"
                            aria-label="选择当前页设备"
                            :checked="allVisibleSelected"
                            :indeterminate="
                              someVisibleSelected && !allVisibleSelected
                            "
                            @change="
                              toggleVisibleDevices(
                                ($event.target as HTMLInputElement).checked,
                              )
                            "
                          />
                        </th>
                        <th>设备</th>
                        <th>连接与通道</th>
                        <th v-if="hasPermission(user, 'metrics.read')">
                          服务器资源
                        </th>
                        <th>健康与磁盘</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="device in filteredDevices" :key="device.id">
                        <td
                          v-if="user.role === 'admin'"
                          class="device-selection"
                        >
                          <input
                            v-model="selectedDeviceIds"
                            type="checkbox"
                            :value="device.id"
                            :aria-label="`选择设备 ${device.name}`"
                          />
                        </td>
                        <td class="device-primary">
                          <div class="device-name">
                            <span class="device-icon" aria-hidden="true"
                              ><AppIcon name="server" :size="15"
                            /></span>
                            <div class="device-name-body">
                              <div class="device-title-row">
                                <button
                                  class="device-detail-link"
                                  :aria-label="`查看设备详情：${device.name}`"
                                  @click="openDevice(device.id)"
                                >
                                  {{ device.name }}
                                </button>
                                <span v-if="device.revoked_at" class="revoked"
                                  >访问已撤销</span
                                >
                              </div>
                              <small class="device-meta-row" :title="device.id">
                                <span>{{
                                  device.device_groups
                                    ?.map((g) => g.name)
                                    .join("、") || "未分组"
                                }}</span>
                                <span
                                  v-if="
                                    agentEnabled &&
                                    device.connection_kind !== 'ssh'
                                  "
                                  class="mono"
                                  :title="
                                    (device.ip_addresses ?? []).join(', ')
                                  "
                                >
                                  ·
                                  {{ device.ip_addresses?.[0] ?? "IP 尚未上报"
                                  }}{{
                                    (device.ip_addresses?.length ?? 0) > 1
                                      ? ` +${device.ip_addresses!.length - 1}`
                                      : ""
                                  }}
                                </span>
                                <span class="mono">
                                  ·
                                  {{
                                    !agentEnabled
                                      ? device.ssh_configured ||
                                        device.connection_kind === "ssh"
                                        ? "SSH 接入"
                                        : "尚未配置 SSH"
                                      : device.connection_kind === "ssh"
                                        ? "SSH 接入"
                                        : (device.ssh_configured
                                            ? "Agent + 备用 SSH · "
                                            : "Agent · ") +
                                          (device.agent_version ?? "版本未知")
                                  }}
                                </span>
                              </small>
                            </div>
                          </div>
                        </td>
                        <td data-label="连接与通道" class="small device-route">
                          <div class="device-status-row">
                            <div
                              v-if="
                                !agentEnabled ||
                                device.connection_kind === 'ssh'
                              "
                              class="small"
                            >
                              <span>按需连接</span> ·
                              <span class="muted">{{
                                device.ssh_status === "connected"
                                  ? "上次连接成功"
                                  : device.ssh_status === "failed"
                                    ? "上次连接失败"
                                    : "尚未测试"
                              }}</span>
                            </div>
                            <HealthBadge
                              v-else
                              :value="
                                apiReady
                                  ? device.control_online && !device.revoked_at
                                  : null
                              "
                              good="在线"
                              bad="离线"
                            />
                            <span
                              class="muted device-heartbeat-inline"
                              :title="
                                '最近心跳 / 检查：' +
                                formatTime(
                                  !agentEnabled ||
                                    device.connection_kind === 'ssh'
                                    ? (device.ssh_checked_at ?? null)
                                    : device.last_seen,
                                )
                              "
                            >
                              {{
                                formatTime(
                                  !agentEnabled ||
                                    device.connection_kind === "ssh"
                                    ? (device.ssh_checked_at ?? null)
                                    : device.last_seen,
                                )
                              }}
                            </span>
                          </div>
                          <small
                            v-if="
                              agentEnabled &&
                              device.connection_kind === 'agent' &&
                              device.ssh_configured
                            "
                            class="muted device-connection-note"
                          >
                            {{
                              device.terminal_backend === "ssh"
                                ? "终端将尝试备用 SSH"
                                : "已配置备用 SSH"
                            }}
                          </small>
                          <div class="device-route-row">
                            <template v-if="device.network_route">
                              <span
                                v-if="device.connection_kind !== 'ssh'"
                                class="muted"
                                >Agent
                                {{
                                  device.network_route.agent?.connected
                                    ? "当前"
                                    : "最近"
                                }}：{{
                                  routeDescription(device.network_route.agent)
                                }}</span
                              >
                              <span
                                v-else-if="
                                  device.connection_kind === 'ssh' ||
                                  device.ssh_configured
                                "
                                class="muted"
                                >SSH 最近：{{
                                  routeDescription(device.network_route.ssh)
                                }}</span
                              >
                              <small
                                v-if="device.network_route.agent?.reason"
                                class="muted block"
                                >{{
                                  routeReasons[
                                    device.network_route.agent.reason
                                  ] ?? device.network_route.agent.reason
                                }}</small
                              >
                              <small
                                v-if="device.network_route.ssh?.reason"
                                class="muted block"
                                >{{
                                  routeReasons[
                                    device.network_route.ssh.reason
                                  ] ?? device.network_route.ssh.reason
                                }}</small
                              >
                            </template>
                            <button
                              class="text-button"
                              :disabled="!apiReady"
                              @click="networkRouteTarget = device"
                            >
                              {{
                                user.role === "admin" ? "内网地址" : "网络详情"
                              }}
                            </button>
                          </div>
                        </td>
                        <td
                          v-if="hasPermission(user, 'metrics.read')"
                          class="device-resources"
                          data-label="服务器资源"
                        >
                          <HostResources
                            v-if="
                              apiReady &&
                              device.host &&
                              !device.revoked_at &&
                              hasPermission(user, 'metrics.read', device.id)
                            "
                            :device-id="device.id"
                            :host="device.host"
                            compact
                          />
                          <span v-else class="muted">—</span>
                          <button
                            v-if="
                              apiReady &&
                              !device.revoked_at &&
                              device.host?.status === 'current' &&
                              (device.host.metrics?.cpu_percent ?? 0) >= 85 &&
                              hasPermission(user, 'metrics.read', device.id)
                            "
                            class="text-button"
                            @click="openDevice(device.id, 'performance')"
                          >
                            CPU 偏高 · 查看趋势
                          </button>
                          <button
                            v-if="
                              apiReady &&
                              device.mount_risk &&
                              !device.revoked_at &&
                              hasPermission(user, 'metrics.read', device.id)
                            "
                            class="text-button risk-link"
                            @click="openDevice(device.id, 'disks')"
                          >
                            {{ device.mount_risk.name }}
                            {{
                              device.mount_risk.metric === "inode"
                                ? "inode"
                                : "容量"
                            }}
                            {{ device.mount_risk.percent.toFixed(1) }}% ·
                            {{ device.disk_usage?.stale ? "已过期 · " : ""
                            }}{{
                              formatTime(device.disk_usage?.checked_at ?? null)
                            }}
                          </button>
                        </td>
                        <td data-label="健康与磁盘" class="device-health-disk">
                          <BusinessHealth
                            :device="device"
                            :ready="apiReady"
                            :single="filteredDevices.length === 1"
                            :revision="healthRevision"
                            @open="handleDeviceAction('health', device)"
                          />
                          <div class="device-disk-inline">
                            <button
                              class="device-detail-link small"
                              :title="
                                device.disk_usage
                                  ? `最近采集 ${formatTime(device.disk_usage.checked_at)}`
                                  : '查看设备详情后采集'
                              "
                              @click="openDevice(device.id, 'disks')"
                            >
                              磁盘
                              {{
                                device.disk_usage
                                  ? `${diskPercent(device.disk_usage.used_bytes, device.disk_usage.total_bytes)}%`
                                  : "—"
                              }}
                            </button>
                            <small v-if="device.disk_usage?.stale" class="muted"
                              >旧数据</small
                            >
                          </div>
                        </td>
                        <td class="device-actions-cell">
                          <DeviceActions
                            :device="device"
                            :user="user"
                            :ready="apiReady"
                            :agent-enabled="agentEnabled"
                            :revoking="revokeBusy === device.id"
                            :busy="{
                              terminal: !!terminalTarget,
                              connection: connectionOpen,
                              install: enrollOpen,
                              network: !!networkTarget,
                              health: !!healthTarget,
                              ssh: !!sshTarget,
                              exec: execOpen,
                              revoke: !!revokeBusy,
                            }"
                            @action="handleDeviceAction($event, device)"
                          />
                        </td>
                      </tr>
                    </tbody>
                  </table></div
              ></template>
              <template v-else-if="view === 'tasks'"
                ><div v-if="!filteredTasks.length" class="empty-state">
                  <span class="empty-icon"
                    ><AppIcon name="tasks" :size="20"
                  /></span>
                  <h3>
                    {{
                      historyState.filtered ? "没有匹配的任务" : "暂无执行记录"
                    }}
                  </h3>
                  <p>授权执行后，真实任务与持久化结果将在这里显示</p>
                </div>
                <div v-else class="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>任务 / 命令</th>
                        <th>设备 / 操作人</th>
                        <th>状态</th>
                        <th>审计</th>
                        <th>创建时间</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="task in filteredTasks"
                        :key="task.task_id"
                        :class="{
                          selected: selectedTask?.task_id === task.task_id,
                        }"
                      >
                        <td>
                          <button
                            class="task-link"
                            @click="selectTask(task.task_id)"
                          >
                            <strong class="mono">{{ taskTitle(task) }}</strong
                            ><small class="mono">{{ task.task_id }}</small>
                          </button>
                        </td>
                        <td>
                          <strong class="small">{{
                            task.device_name ?? deviceName(task.device_id)
                          }}</strong
                          ><small class="muted block"
                            ><ActorIdentity
                              :id="task.actor_id"
                              :username="task.actor_username"
                          /></small>
                        </td>
                        <td>
                          <StatusBadge :status="task.status" />
                          <small
                            v-if="
                              task.action === 'docker.compose' && task.result
                            "
                            class="block muted"
                          >
                            {{
                              task.status === "UNKNOWN"
                                ? "请核对服务栈状态"
                                : task.result.exit_code != null
                                  ? "退出码 " + task.result.exit_code
                                  : task.result.reason
                            }}
                          </small>
                          <small
                            v-if="
                              task.action === 'docker.container' && task.result
                            "
                            class="block muted"
                            >{{
                              task.status === "UNKNOWN"
                                ? "请核对容器状态"
                                : dockerOutcome(task)
                            }}</small
                          >
                          <small
                            v-if="
                              task.cancel_requested &&
                              !terminalStates.has(task.status)
                            "
                            class="block muted"
                            >已请求取消</small
                          >
                        </td>
                        <td>
                          <span
                            class="small"
                            :class="
                              task.result?.audit_complete === false
                                ? 'text-danger'
                                : 'muted'
                            "
                            >{{
                              !task.result
                                ? "待完成"
                                : task.result.audit_complete
                                  ? "完整"
                                  : "不完整"
                            }}</span
                          >
                        </td>
                        <td class="small muted">
                          {{ formatTime(task.created_at) }}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div></template
              >
              <template v-else-if="view === 'terminals'">
                <div v-if="!filteredSessions.length" class="empty-state">
                  <span class="empty-icon"
                    ><AppIcon name="terminals" :size="20"
                  /></span>
                  <h3>
                    {{
                      historyState.filtered ? "没有匹配的会话" : "暂无终端会话"
                    }}
                  </h3>
                  <p>在设备页点击“连接终端”即可开始操作</p>
                </div>
                <div v-else class="table-scroll">
                  <table class="sessions-table">
                    <thead>
                      <tr>
                        <th>设备 / 会话</th>
                        <th>操作人</th>
                        <th>连接时间</th>
                        <th>录制时长</th>
                        <th>连接方式</th>
                        <th>状态</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="session in filteredSessions" :key="session.id">
                        <td>
                          <strong>{{
                            session.device_name ?? deviceName(session.device_id)
                          }}</strong
                          ><small class="mono muted block"
                            >{{ session.id.slice(0, 12) }}…</small
                          >
                        </td>
                        <td class="small">
                          <ActorIdentity
                            :id="session.actor_id"
                            :username="session.actor_username"
                          />
                        </td>
                        <td class="small muted">
                          {{ formatTime(session.created_at) }}
                        </td>
                        <td class="small">
                          <SessionDuration :session="session" />
                        </td>
                        <td>
                          <span>{{
                            session.transport === "ssh" ? "SSH" : "网页"
                          }}</span>
                          <small class="muted">
                            →
                            {{
                              session.backend === "ssh" ? "SSH 主机" : "Agent"
                            }}</small
                          >
                        </td>
                        <td>
                          <span
                            :class="
                              session.status === 'INTERRUPTED'
                                ? 'text-warning'
                                : 'muted'
                            "
                            >{{
                              session.status === "OPEN"
                                ? "已连接"
                                : session.status === "OPENING"
                                  ? "连接中"
                                  : session.status === "CLOSED"
                                    ? "已结束"
                                    : "已中断"
                            }}</span
                          >
                        </td>
                        <td>
                          <button
                            class="text-button"
                            :disabled="!session.ended_at || !!terminalTarget"
                            @click="
                              terminalTarget = {
                                id: session.device_id,
                                name:
                                  session.device_name ??
                                  deviceName(session.device_id),
                                recording: session,
                              }
                            "
                          >
                            查看回放
                          </button>
                          <button
                            v-if="
                              !session.ended_at &&
                              (user.role === 'admin' ||
                                user.id === session.actor_id)
                            "
                            class="text-button"
                            :disabled="!!closingSession"
                            @click="closeTerminalSession(session)"
                          >
                            {{
                              closingSession === session.id
                                ? "正在结束…"
                                : "结束会话"
                            }}
                          </button>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </template>
              <template v-else
                ><div v-if="!filteredAudit.length" class="empty-state">
                  <span class="empty-icon"
                    ><AppIcon name="audit" :size="20"
                  /></span>
                  <h3>
                    {{
                      historyState.filtered
                        ? "没有匹配的记录"
                        : "暂无可见审计记录"
                    }}
                  </h3>
                  <p>平台操作、授权决定和输出查看会在此留痕</p>
                </div>
                <div v-else class="table-scroll">
                  <table class="audit-table">
                    <thead>
                      <tr>
                        <th>时间 / 事件</th>
                        <th>操作人 / 来源</th>
                        <th>操作对象</th>
                        <th>结果 / 详情</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="entry in filteredAudit" :key="entry.id">
                        <td>
                          <strong class="small">{{
                            auditActionLabels[entry.action] ?? entry.action
                          }}</strong
                          ><small class="muted block">{{
                            formatTime(entry.at)
                          }}</small>
                        </td>
                        <td class="small">
                          <AuditActor :entry="entry" />
                        </td>
                        <td class="small">
                          <strong>{{
                            entry.target_name ||
                            entry.device_name ||
                            (entry.device_id
                              ? deviceName(entry.device_id)
                              : "平台 / 账号")
                          }}</strong>
                          <button
                            v-if="entry.task_id"
                            class="text-button mono block"
                            @click="selectTask(entry.task_id)"
                          >
                            {{ entry.task_id.slice(0, 12) }}…
                          </button>
                        </td>
                        <td>
                          <span class="audit-outcome">{{
                            auditOutcome(entry)
                          }}</span
                          ><AuditDetails :entry="entry" />
                        </td>
                      </tr>
                    </tbody>
                  </table></div
              ></template>
              <div class="table-footer">
                <template v-if="currentHistory">
                  <span role="status"
                    >第 {{ historyState.number }} 页 · 本页
                    {{ historyState.count }} 条 · 每页 50 条</span
                  >
                  <div class="history-pagination" aria-label="历史分页">
                    <button
                      class="button secondary small"
                      :disabled="
                        historyState.loading || historyState.number === 1
                      "
                      @click="currentHistory.first()"
                    >
                      返回首页
                    </button>
                    <button
                      class="button secondary small"
                      :disabled="
                        historyState.loading || historyState.number === 1
                      "
                      @click="currentHistory.back()"
                    >
                      上一页
                    </button>
                    <button
                      class="button secondary small"
                      :disabled="historyState.loading || !historyState.hasMore"
                      @click="currentHistory.next()"
                    >
                      下一页
                    </button>
                  </div>
                </template>
                <template v-else-if="view === 'devices'">
                  <span role="status"
                    >第 {{ devicePageNumber }} /
                    {{ pagedDevices.page.value?.pages ?? devicePageNumber }} 页
                    · 共
                    {{
                      pagedDevices.page.value?.total ?? filteredDevices.length
                    }}
                    台 · 已选 {{ selectedDeviceIds.length }} 台</span
                  >
                  <div class="history-pagination" aria-label="设备分页">
                    <label
                      >每页
                      <select v-model="devicePageLimit" aria-label="每页设备数">
                        <option :value="25">25 台</option>
                        <option :value="50">50 台</option>
                        <option :value="100">100 台</option>
                      </select></label
                    >
                    <button
                      class="button secondary small"
                      :disabled="
                        pagedDevices.loading.value || devicePageNumber === 1
                      "
                      @click="changeDevicePage(1)"
                    >
                      首页
                    </button>
                    <button
                      class="button secondary small"
                      :disabled="
                        pagedDevices.loading.value || devicePageNumber === 1
                      "
                      @click="changeDevicePage(devicePageNumber - 1)"
                    >
                      上一页
                    </button>
                    <button
                      class="button secondary small"
                      :disabled="
                        pagedDevices.loading.value ||
                        !pagedDevices.page.value ||
                        devicePageNumber >= pagedDevices.page.value.pages
                      "
                      @click="changeDevicePage(devicePageNumber + 1)"
                    >
                      下一页
                    </button>
                  </div>
                </template>
                <span v-else>仅显示当前账号可见设备</span
                ><span
                  >10 秒自动刷新 ·
                  {{ Intl.DateTimeFormat().resolvedOptions().timeZone }}</span
                >
              </div>
            </section>
            <p v-if="loadingTask" class="muted">正在读取任务详情…</p>
            <TaskDetail
              v-if="view === 'tasks' && selectedTask"
              :key="selectedTask.task_id"
              :task="selectedTask"
              :user="user"
              @refresh="refresh"
              @close="
                selectedTask = null;
                taskGeneration++;
              "
            />
          </div>
        </div>
        <AppOverlay
          v-if="execOpen"
          variant="drawer"
          size="sm"
          label="执行单条命令"
          :dismissible="false"
        >
          <ExecForm
            :key="execDevice + authorizationKey"
            :devices="detailDevice ? [detailDevice] : devices"
            :user="user"
            :initial-device="execDevice"
            @close="execOpen = false"
            @created="onCreated"
          />
        </AppOverlay>
        <footer class="page-footer">
          <span>FARHELM <span class="footer-dot">·</span> 遥舵控制台</span
          ><span>只审计经过平台的操作</span>
        </footer>
      </main>
      <TerminalPanel
        v-if="terminalTarget"
        :key="
          (terminalTarget.recording?.id ?? terminalTarget.id) +
          ':' +
          (terminalTarget.recordingStartSeq ?? 0)
        "
        :initial-command="terminalTarget.initialCommand"
        :device-id="terminalTarget.id"
        :device-name="terminalTarget.name"
        :recording="terminalTarget.recording"
        :recording-start-seq="terminalTarget.recordingStartSeq"
        @close="
          terminalTarget = null;
          refresh();
        "
        @changed="refresh"
      />
      <AddDevicePanel
        v-if="addDeviceOpen && user?.role === 'admin'"
        :agent-enabled="agentEnabled"
        @close="addDeviceOpen = false"
        @select="selectDeviceAccess"
      />
      <AgentInstallPanel
        v-if="enrollOpen && user?.role === 'admin'"
        :key="installTarget?.id ?? 'new'"
        :device="installTarget"
        @close="
          enrollOpen = false;
          installTarget = undefined;
        "
        @added="refresh"
        @settings="
          enrollOpen = false;
          installTarget = undefined;
          switchView('settings');
        "
      />
      <DeviceConnectionPanel
        v-if="connectionOpen && user?.role === 'admin'"
        :key="connectionTarget?.id ?? 'new'"
        :device="connectionTarget"
        :agent-enabled="agentEnabled"
        :user-id="user.id"
        :initial-tab="connectionTab"
        @close="
          connectionOpen = false;
          connectionTarget = undefined;
        "
        @changed="refresh"
      />
      <SshConnectionPanel
        v-if="sshTarget && user"
        :key="sshTarget.id"
        :device="sshTarget"
        :user="user"
        @close="sshTarget = null"
      />
      <NetworkRoutePanel
        v-if="networkRouteTarget && user"
        :device="networkRouteTarget"
        :admin="user.role === 'admin'"
        @close="networkRouteTarget = null"
        @settings="
          networkRouteTarget = null;
          switchView('settings');
        "
        @changed="refresh()"
      />
      <DeviceNetworkPanel
        v-if="networkTarget && user"
        :key="networkTarget.id"
        :device="networkTarget"
        :user="user"
        @close="networkTarget = null"
      />
      <HealthChecksPanel
        v-if="healthTarget && user"
        :key="healthTarget.id"
        :device="healthTarget"
        :user="user"
        @close="
          healthTarget = null;
          healthRevision++;
          refresh();
        "
        @changed="refresh"
      />
    </div>
  </div>
</template>

<style scoped>
.back-to-login {
  margin-top: 14px;
}
.account-tabs {
  margin-bottom: 16px;
}

.detail-unavailable {
  display: grid;
  gap: 16px;
  justify-items: start;
  padding: 24px;
}
.settings-layout {
  display: grid;
  grid-template-columns: 204px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}
.settings-nav {
  position: sticky;
  top: calc(var(--topbar-height, 56px) + 16px);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.settings-nav-label {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-muted);
  padding: 2px 8px 8px;
  letter-spacing: 0.04em;
}
.settings-nav-item {
  width: 100%;
  text-align: left;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  padding: 8px 10px;
  font-size: var(--text-sm);
  font-weight: 500;
}
.settings-nav-item:hover {
  background: var(--surface-hover);
  color: var(--text-primary);
}
.settings-nav-item[aria-current="location"] {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.settings-sections {
  display: flex;
  flex-direction: column;
  gap: 20px;
  min-width: 0;
}
.settings-section-anchor {
  scroll-margin-top: calc(var(--topbar-height, 56px) + 16px);
}
.settings-section-anchor > :deep(*) {
  margin-top: 0 !important;
  margin-bottom: 0 !important;
}
@media (max-width: 1024px) {
  .settings-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .settings-nav {
    position: static;
    flex-direction: row;
    flex-wrap: wrap;
    gap: 6px;
    padding: 10px;
  }
  .settings-nav-label {
    display: none;
  }
  .settings-nav-item {
    width: auto;
    padding: 6px 10px;
  }
}
.device-detail-link {
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--accent);
  font: inherit;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.device-detail-link:hover {
  text-decoration: underline;
}
.device-detail-link:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 3px;
}
@media (min-width: 801px) {
  .device-table th,
  .device-table td {
    padding-inline: 12px;
  }
  .device-table .device-route {
    white-space: normal;
    min-width: 170px;
    max-width: 240px;
    overflow-wrap: anywhere;
  }
  .device-table .device-primary {
    white-space: normal;
    min-width: 210px;
    max-width: 300px;
    overflow-wrap: anywhere;
  }
  .device-table .device-health-disk {
    white-space: normal;
    min-width: 108px;
  }
  .device-table .device-actions-cell,
  .device-table th:last-child {
    position: sticky;
    right: 0;
    background: inherit;
    box-shadow: -8px 0 12px -6px rgba(15, 23, 42, 0.08);
  }
  .device-table th:last-child {
    background: var(--surface-subtle);
  }
}
.device-name-body {
  min-width: 0;
}
.device-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.device-meta-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  line-height: 1.5;
}
.device-status-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
}
.device-heartbeat-inline {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.device-route-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  margin-top: 4px;
  font-size: 12px;
}
.device-disk-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 5px;
}
.device-connection-note {
  display: block;
  margin-top: 4px;
  line-height: 1.45;
}
.audit-table td {
  vertical-align: top;
}
@media (max-width: 800px) {
  .audit-table,
  .audit-table tbody {
    display: block;
    width: 100%;
    min-width: 0;
  }
  .audit-table thead {
    display: none;
  }
  .audit-table tr {
    display: block;
    padding: 14px 16px;
    border-bottom: 1px solid var(--border);
  }
  .audit-table td {
    display: block;
    padding: 6px 0;
    border: 0;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .audit-table td:nth-child(2)::before {
    content: "操作人 / 来源";
  }
  .audit-table td:nth-child(3)::before {
    content: "操作对象";
  }
  .audit-table td:nth-child(4)::before {
    content: "结果 / 详情";
  }
  .audit-table td::before {
    display: block;
    margin-bottom: 4px;
    color: var(--muted);
    font-size: var(--text-xs);
  }
  .audit-table :deep(.audit-details) {
    min-width: 0;
    max-width: 100%;
  }
}

.audit-outcome {
  display: inline-block;
  margin-bottom: 6px;
  font-size: 12px;
  font-weight: 600;
}
.device-selection {
  width: 42px;
  min-width: 42px;
  padding-right: 4px;
}
.device-selection input {
  width: 16px;
  height: 16px;
  min-width: 16px;
  margin: 0;
  cursor: pointer;
}
.device-table .device-name small {
  font-size: var(--text-xs);
}
.mobile-device-selection {
  display: none;
}
.history-pagination label {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
}
.history-pagination select {
  width: auto;
  min-height: 32px;
  margin: 0;
  padding-block: 4px;
  padding-left: 8px;
}
.history-pagination {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
@media (max-width: 800px) {
  .mobile-device-selection {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 14px 12px;
  }
  .mobile-device-selection input {
    width: 16px;
    height: 16px;
    margin: 0;
  }
  .device-table,
  .device-table tbody {
    display: block;
  }
  .device-table thead {
    display: none;
  }
  .device-table tbody {
    padding: 0 12px;
  }
  .device-table tbody tr {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    position: relative;
    margin-bottom: 12px;
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
  }
  .device-table td {
    display: block;
    min-width: 0;
    border: 0;
    padding: 10px 14px;
    white-space: normal;
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .device-table td[data-label]::before {
    content: attr(data-label);
    display: block;
    color: #72808e;
    font-size: 12px;
    margin-bottom: 4px;
  }
  .device-table .device-primary,
  .device-table .device-resources,
  .device-table .device-heartbeat,
  .device-table .device-actions-cell {
    grid-column: 1 / -1;
  }
  .device-table.has-selection .device-primary {
    padding-left: 44px;
  }
  .device-table .device-selection {
    position: absolute;
    top: 16px;
    left: 14px;
    padding: 0;
    width: 16px;
    min-width: 16px;
  }
  .device-table .device-name {
    align-items: flex-start;
  }
  .device-table .device-name > div {
    min-width: 0;
  }
  .device-table .device-actions-cell {
    border-top: 1px solid var(--border);
  }
  .device-table :deep(.health) {
    font-size: 12px;
  }
}
@media (max-width: 760px) {
  .sessions-table,
  .sessions-table tbody {
    display: block;
    min-width: 0;
    width: 100%;
  }
  .sessions-table thead {
    display: none;
  }
  .sessions-table tr {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    padding: 10px;
    border-bottom: 1px solid var(--border);
  }
  .sessions-table td {
    border: 0;
    padding: 4px;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .sessions-table td:last-child {
    grid-column: 1/-1;
  }
  .sessions-table td:nth-child(2)::before {
    content: "操作人 ";
  }
  .sessions-table td:nth-child(4)::before {
    content: "时长 ";
  }
}
</style>
