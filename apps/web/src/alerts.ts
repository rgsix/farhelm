import { healthReasons } from "./health-reasons";
import { ApiError } from "./api/client";
import type { DetailPage } from "./navigation";
export interface Rule {
  id: string;
  revision: number;
  name: string;
  kind: string;
  scope: "all" | "device" | "group";
  target: string;
  subject: string;
  priority: number;
  enabled: boolean;
  warning: number;
  critical: number | null;
  recover: number;
  trigger_for: number;
  recover_for: number;
  level: string;
  notify_recovery: boolean;
  repeat_minutes: number;
}
export interface Template {
  title: string;
  unit: string;
  warning: number;
  critical: number | null;
  recover: number;
  trigger: number;
  recovery: number;
  enabled: boolean;
  low: boolean;
  target: string;
  severe: boolean;
  mode: string;
}
export type Options = {
  devices: {
    id: string;
    name: string;
    connection_kind: string;
    available?: string[];
    pending?: string[];
    groups: string[];
  }[];
  groups: { id: string; name: string }[];
  templates: Record<string, Template>;
};
export const dispositions = [
  "recovered",
  "resolved",
  "rule_changed",
  "target_removed",
] as const;
type Disposition = (typeof dispositions)[number];
export type Alert = {
  id: string;
  revision: number;
  device_id: string;
  device_name: string;
  kind: string;
  label: string;
  subject: string;
  first_at: number;
  opened_at: number;
  last_at: number;
  last_bad_at: number;
  closed_at: number | null;
  ack_by: string | null;
  muted: boolean;
  severity: string;
  status: "active" | "observing" | Disposition;
  disposition: Disposition | null;
  fresh: boolean;
  value: number;
  peak: number;
  reason: string;
  samples: number;
  rule: Rule;
};
export type EventRow = {
  id: number;
  at: number;
  actor: string | null;
  event: string;
  note: string;
  severity: string;
  value: number;
};
export type Notice = {
  id: number;
  alert_id: string;
  at: number;
  event: string;
  kind: string;
  label: string;
  device_name: string;
  seen: number;
  severity: string;
};
export type Overview = {
  active: number;
  devices: number;
  critical: number;
  recovered: number;
  recent: Notice[];
  buckets: { at: number; opened: number; recovered: number }[];
  kinds: { kind: string; n: number }[];
  devicesList: { device_id: string; name: string; n: number }[];
  degraded: boolean;
};
export const words: Record<string, string> = {
  active: "告警中",
  observing: "恢复观察中",
  relapsed: "恢复条件中断",
  escalated: "升级为严重",
  opened: "触发",
  recovered: "已恢复",
  resolved: "已解决",
  target_removed: "对象或检查变更",
  rule_changed: "规则变更",
  acknowledged: "已确认",
  comment: "处理备注",
  muted: "静默中",
  unmuted: "静默结束",
  repeat: "持续异常",
  critical: "严重",
  warning: "警告",
};
export const spans = [
  [15, "15 分钟"],
  [30, "30 分钟"],
  [60, "1 小时"],
  [240, "4 小时"],
  [1440, "24 小时"],
] as const;
export const label = (s: string) => words[s] ?? s;
export function duration(a: Alert) {
  const minutes = Math.floor(
    ((a.closed_at ?? Date.now()) - a.first_at) / 60000,
  );
  return minutes < 1
    ? "不足 1 分钟"
    : [
        minutes >= 1440 ? Math.floor(minutes / 1440) + " 天" : "",
        minutes >= 60 ? Math.floor((minutes % 1440) / 60) + " 时" : "",
        (minutes % 60) + " 分",
      ]
        .filter(Boolean)
        .join(" ");
}
export const measure = (v: number, t?: Template) =>
  t?.unit ? Number(v.toFixed(2)) + " " + t.unit : v ? "异常" : "正常";
export function threshold(r: Rule, t?: Template) {
  if (!t || t.mode === "source") return "沿用来源的失败与恢复条件";
  const span = (n: number) =>
    t.mode === "samples" ? n + " 次" : n ? n + " 秒" : "即时";
  return (
    (t.unit
      ? (t.low ? "≤ " : "≥ ") +
        r.warning +
        (r.critical !== null ? " / " + r.critical : "") +
        " " +
        t.unit +
        " · "
      : "") +
    span(r.trigger_for) +
    "，恢复 " +
    (t.unit ? (t.low ? "> " : "< ") + r.recover + " " + t.unit + " · " : "") +
    span(r.recover_for)
  );
}
export function issue(e: unknown) {
  const codes: Record<string, string> = {
    ALERT_CHANGED: "数据已被更新，请刷新后再试。",
    ALERT_NOT_FOUND: "记录不存在或无权访问。",
    ALERT_RULE_CONFLICT: "范围内已有同优先级规则，请修改原规则或优先级。",
    ALERT_HEALTH_EXISTS:
      "此服务已有 systemd 健康检查，请直接使用该检查的告警。",
    ALERT_SERVICE_LIMIT: "每台设备最多监控 32 个单元。",
    INVALID_ALERT_RULE:
      "请核对阈值、范围和持续条件，恢复与触发阈值需要留出间隔。",
    INVALID_INTEGER: "请检查数值范围和维护起止时间。",
    PERMISSION_DENIED: "当前授权不足，请重新核对权限。",
  };
  return (
    (e instanceof ApiError && e.code && codes[e.code]) ||
    (e instanceof Error ? e.message : "请求未完成")
  );
}
const reasons: Record<string, string> = {
  ...healthReasons,
  active: "服务正在运行",
  failed: "服务运行失败",
  inactive: "服务已停止",
  unknown: "未能读取服务状态",
  changing: "服务正在切换状态",
  targets_unreachable: "所有探测目标均不可达",
  partial_unreachable: "部分探测目标不可达",
  healthy: "探测成功",
  agent: "Agent 容量快照",
  ssh: "SSH 容量快照",
};
export const reasonText = (reason: string) => reasons[reason] ?? reason;
export function locate(kind: string): [DetailPage, string, string] {
  if (["capacity", "free", "inode"].includes(kind))
    return [
      "disks",
      "查看磁盘",
      "核对挂载点、剩余空间与 inode。可在磁盘页刷新容量或浏览授权目录。",
    ];
  if (["service", "restarts", "service_gap"].includes(kind))
    return ["services", "查看服务", "核对单元状态、重启记录、日志与关联业务。"];
  if (["cpu", "memory", "swap", "load", "gap"].includes(kind))
    return [
      "performance",
      "查看性能",
      "对照异常时段的资源趋势和当前进程，核对采样是否连续。",
    ];
  if (["offline", "flaps"].includes(kind))
    return [
      "network-records",
      "网络记录",
      "检查最近心跳、连接路径和断线期间的探测记录。",
    ];
  if (["drops", "rx", "tx"].includes(kind))
    return ["interfaces", "查看网卡", "对照接口速率、丢弃和错误计数。"];
  return [
    "diagnostics",
    "网络诊断",
    "检查目标的周期结果、监听和连接路径。即时诊断只提供排查依据。",
  ];
}
export function alertFilters() {
  return {
    device: "",
    group: "",
    severity: "",
    kind: "",
    ack: "",
    muted: "",
    fresh: "",
    q: "",
    duration: "",
    range: "",
    disposition: "",
    event: "",
    from: "",
    to: "",
  };
}
export function alertView(device?: string, service?: string) {
  return {
    mode: service ? "rules" : device ? "current" : "overview",
    page: 1,
    range: "24h",
    filters: alertFilters(),
  };
}
