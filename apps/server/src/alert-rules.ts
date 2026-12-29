import { hasPermission, type Permission } from "./permissions.js";
import { serviceUnit } from "./service-session.js";
import type { User } from "./types.js";
import { fail, integer, keys, object, str } from "./util.js";

export type Rule = {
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
  level: "warning" | "critical";
  notify_recovery: boolean;
  repeat_minutes: number;
};
function template(
  title: string,
  unit: string,
  warning: number,
  critical: number | null,
  recover: number,
  trigger = 0,
  recovery = 0,
  enabled = true,
  permission: Permission = "metrics.read",
  mode: "seconds" | "samples" | "source" = "seconds",
  target: "host" | "service" | "mount" | "interface" | "check" = "host",
  severe = false,
) {
  return {
    title,
    unit,
    warning,
    critical,
    recover,
    trigger,
    recovery,
    enabled,
    permission,
    mode,
    target,
    severe,
    low: recover > warning,
  };
}
export const templates: Record<string, ReturnType<typeof template>> = {
  cpu: template("CPU 使用率", "%", 90, 98, 80, 300, 120),
  memory: template("可用内存比例", "%", 10, 5, 15, 300, 120),
  swap: template("Swap 使用率", "%", 80, 95, 70, 600, 300, false),
  load: template("5 分钟负载 / 核数", "倍", 1.5, 2, 1, 300, 300, false),
  capacity: template(
    "挂载点空间使用率",
    "%",
    90,
    95,
    85,
    1,
    1,
    true,
    "metrics.read",
    "samples",
    "mount",
  ),
  inode: template(
    "inode 使用率",
    "%",
    90,
    95,
    85,
    1,
    1,
    true,
    "metrics.read",
    "samples",
    "mount",
  ),
  free: template(
    "挂载点剩余空间",
    "GB",
    10,
    5,
    15,
    1,
    1,
    false,
    "metrics.read",
    "samples",
    "mount",
  ),
  offline: template(
    "Agent 离线",
    "",
    1,
    null,
    0.5,
    120,
    0,
    true,
    "devices.read",
    "seconds",
    "host",
    true,
  ),
  gap: template("资源采集中断", "", 1, null, 0.5, 180),
  flaps: template(
    "15 分钟断连次数",
    "次",
    3,
    null,
    1,
    0,
    0,
    false,
    "devices.read",
  ),
  health: template(
    "业务检查异常",
    "",
    1,
    null,
    0.5,
    1,
    1,
    true,
    "devices.read",
    "source",
    "check",
    true,
  ),
  probes: template(
    "网络探测目标全部失败",
    "",
    1,
    null,
    0.5,
    1,
    1,
    true,
    "devices.read",
    "source",
  ),
  partial: template(
    "部分探测目标不可达",
    "",
    1,
    null,
    0.5,
    3,
    1,
    false,
    "devices.read",
    "samples",
  ),
  service: template(
    "服务异常或意外停止",
    "",
    1,
    null,
    0.5,
    3,
    2,
    true,
    "services.read",
    "samples",
    "service",
    true,
  ),
  restarts: template(
    "15 分钟服务重启次数",
    "次",
    3,
    null,
    1,
    1,
    2,
    false,
    "services.read",
    "samples",
    "service",
  ),
  service_gap: template(
    "服务状态采集异常",
    "",
    1,
    null,
    0.5,
    3,
    1,
    false,
    "services.read",
    "samples",
    "service",
  ),
  drops: template(
    "网卡区间丢弃比例",
    "%",
    1,
    5,
    0.5,
    180,
    60,
    false,
    "metrics.read",
    "seconds",
    "interface",
  ),
  rx: template(
    "网卡接收速率",
    "MiB/s",
    100,
    null,
    80,
    180,
    60,
    false,
    "metrics.read",
    "seconds",
    "interface",
  ),
  tx: template(
    "网卡发送速率",
    "MiB/s",
    100,
    null,
    80,
    180,
    60,
    false,
    "metrics.read",
    "seconds",
    "interface",
  ),
  retransmits: template(
    "TCP 重传速率",
    "段/s",
    50,
    null,
    10,
    180,
    60,
    false,
    "network.inspect",
  ),
};
export function spec(kind: string) {
  if (!Object.hasOwn(templates, kind)) fail(400, "INVALID_ALERT_RULE");
  return templates[kind]!;
}
export function canView(user: User, kind: string) {
  return (
    hasPermission(user, "devices.read") &&
    hasPermission(user, "alerts.read") &&
    hasPermission(user, spec(kind).permission)
  );
}
export function defaultRule(kind: string): Rule {
  const t = spec(kind);
  return {
    id: "default-" + kind,
    revision: 1,
    name: t.title,
    kind,
    scope: "all",
    target: "",
    subject: "",
    priority: 0,
    enabled: t.enabled,
    warning: t.warning,
    critical: t.critical,
    recover: t.recover,
    trigger_for: t.trigger,
    recover_for: t.recovery,
    level: t.severe ? "critical" : "warning",
    notify_recovery: true,
    repeat_minutes: 0,
  };
}
export function textField(input: unknown, max: number, required = false) {
  const s = str(input, required ? 1 : 0, max).trim();
  if ((required && !s) || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(s))
    fail(400, "INVALID_ALERT_TEXT");
  return s;
}
export function parseRule(raw: unknown, id: string, prev?: Rule): Rule {
  const b = object(raw);
  const kind = str(b.kind, 1, 32),
    t = spec(kind),
    base = defaultRule(kind);
  keys(
    b,
    Object.keys(base).filter((k) => k !== "id"),
  );
  const bad = (): never => fail(400, "INVALID_ALERT_RULE");
  if (b.revision !== (prev?.revision ?? 0)) fail(409, "ALERT_CHANGED");
  if (
    (prev && kind !== prev.kind) ||
    !["all", "group", "device"].includes(b.scope)
  )
    bad();
  const target = textField(b.target, 128),
    subject = textField(b.subject, 200);
  if (
    (b.scope === "all") !== !target ||
    (subject && b.scope !== "device") ||
    (prev?.id.startsWith("default-") && b.scope !== "all")
  )
    bad();
  if (t.target === "service") {
    if (b.scope !== "device") bad();
    serviceUnit(subject);
  } else if (
    subject &&
    (t.target === "host" || !/^[\w.-]{1,100}$/.test(subject))
  )
    bad();
  const n = (x: unknown) =>
    typeof x === "number" &&
    Number.isFinite(x) &&
    x >= 0 &&
    x <= (t.unit === "%" ? 100 : 1e9)
      ? x
      : bad();
  const warning = n(b.warning),
    critical = b.critical === null ? null : n(b.critical),
    recover = n(b.recover);
  if (
    (t.low
      ? recover <= warning || (critical !== null && critical >= warning)
      : recover >= warning || (critical !== null && critical <= warning)) ||
    (!t.unit &&
      (warning !== base.warning ||
        critical !== null ||
        recover !== base.recover)) ||
    typeof b.enabled !== "boolean" ||
    typeof b.notify_recovery !== "boolean" ||
    !["warning", "critical"].includes(b.level)
  )
    bad();
  const count = (v: unknown) =>
    t.mode === "seconds"
      ? integer(v, 0, 86400)
      : integer(v, 1, t.mode === "samples" ? 100 : 1);
  const minutes = integer(b.repeat_minutes, 0, 10080);
  if (minutes && minutes < 5) bad();
  return {
    id,
    revision: b.revision + 1,
    kind,
    name: textField(b.name, 80, true),
    target,
    subject,
    scope: b.scope,
    priority: integer(b.priority, 0, 100),
    enabled: b.enabled,
    warning,
    critical,
    recover,
    trigger_for: count(b.trigger_for),
    recover_for: count(b.recover_for),
    level: b.level,
    notify_recovery: b.notify_recovery,
    repeat_minutes: minutes,
  };
}
// A disabled override suppresses the inherited rule for its scope.
export function precedence(r: Rule) {
  return r.scope === "device"
    ? r.subject
      ? 301
      : 300
    : r.scope === "group"
      ? 100 + r.priority
      : 0;
}
export function applies(
  r: Rule,
  device: string,
  groups: Set<string>,
  subject: string,
) {
  return (
    (!r.subject || r.subject === subject) &&
    (r.scope === "all" ||
      (r.scope === "device" ? r.target === device : groups.has(r.target)))
  );
}
