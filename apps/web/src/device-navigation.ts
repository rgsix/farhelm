import type { Device, Permission, User } from "./api/types";
import type { IconName } from "./components/ui/AppIcon.vue";
import { hasPermission } from "./model";
import type { DetailPage } from "./navigation";

const activityTabs = [
  { id: "audit", label: "本机审计", permission: "audit.read" },
  { id: "tasks", label: "本机任务", permission: "tasks.read" },
  { id: "commands", label: "终端命令历史", permission: "recordings.read" },
] as const;
export type ActivityTab = (typeof activityTabs)[number]["id"];
export function deviceActivityTabs(user: User) {
  return activityTabs.filter(({ permission }) =>
    hasPermission(user, permission),
  );
}

export function activeDevicePage(tab?: DetailPage) {
  switch (tab) {
    case "disk-io":
      return "disks";
    case "interfaces":
    case "listeners":
    case "connections":
    case "diagnostics":
    case "network-records":
    case "network-probes":
      return "network";
    default:
      return tab;
  }
}

export function deviceStatus(device: Device) {
  if (device.revoked_at) return { label: "访问已撤销", tone: "danger" };
  if (device.connection_kind === "ssh")
    return { label: "SSH 按需连接", tone: "neutral" };
  return device.control_online
    ? { label: "Agent 在线", tone: "ok" }
    : { label: "Agent 离线", tone: "danger" };
}

type Page = {
  id: ReturnType<typeof activeDevicePage>;
  label: string;
  icon: IconName;
  visible: boolean;
};

export function deviceNavigation(user: User, device: Device) {
  const allowed = (permission: Permission) =>
    !device.revoked_at && hasPermission(user, permission, device.id);
  const read = (permission: Permission) =>
    allowed("devices.read") && allowed(permission);
  const metrics = read("metrics.read");
  const groups: { label: string; items: Page[] }[] = [
    {
      label: "概览与健康",
      items: [
        { id: undefined, label: "概览", icon: "overview", visible: true },
        {
          id: "alerts",
          label: "告警",
          icon: "alerts",
          visible: allowed("alerts.read"),
        },
      ],
    },
    {
      label: "资源与系统",
      items: [
        {
          id: "performance",
          label: "性能",
          icon: "performance",
          visible: metrics,
        },
        { id: "disks", label: "磁盘", icon: "disks", visible: true },
        {
          id: "network",
          label: "网络",
          icon: "network",
          visible: allowed("devices.read"),
        },
        {
          id: "processes",
          label: "进程",
          icon: "processes",
          visible: read("processes.read"),
        },
        {
          id: "host-config",
          label: "主机配置",
          icon: "settings",
          visible: metrics,
        },
      ],
    },
    {
      label: "运行与应用",
      items: [
        {
          id: "services",
          label: "服务",
          icon: "services",
          visible: read("services.read"),
        },
        {
          id: "docker",
          label: "Docker",
          icon: "container",
          visible: read("docker.read"),
        },
      ],
    },
    {
      label: "操作与审计",
      items: [
        {
          id: "files",
          label: "文件",
          icon: "files",
          visible: read("files.read"),
        },
        {
          id: "workbench",
          label: "操作台",
          icon: "workbench",
          visible: allowed("scripts.manage") || allowed("scripts.run"),
        },
        {
          id: "activity",
          label: "活动与审计",
          icon: "activity",
          visible: deviceActivityTabs(user).length > 0,
        },
      ],
    },
  ];
  return groups
    .map(({ label, items }) => ({
      label,
      items: items.filter((page) => page.visible),
    }))
    .filter((group) => group.items.length);
}
