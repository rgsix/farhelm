import type { Point } from "./processes";
export const actionLabels = {
  start: "启动",
  stop: "停止",
  restart: "重启",
  reload: "重载",
};
export type Action = keyof typeof actionLabels;
export const serviceStates: Record<string, string> = {
  all: "全部",
  failed: "失败",
  active: "运行中",
  exited: "已退出",
  inactive: "已停止",
  changing: "切换中",
  masked: "已屏蔽",
  other: "其他",
};
export const checkLabels: Record<string, string> = {
  none: "未关联",
  healthy: "健康",
  unhealthy: "异常",
  stale: "关联失效",
  unknown: "待探测",
};
export const blockedReason: Record<string, string> = {
  alias: "别名或服务模板，仅供查看",
  protected: "基础服务或 Agent 自身，受保护",
  unverified: "一次性、临时服务或无法核实配置，仅供查看",
  busy: "状态正在切换，请稍后刷新",
  ssh: "纯 SSH 设备只支持手动查看",
};
type Row = {
  unit: string;
  description: string;
  load: string;
  active: string;
  sub: string;
  file: string;
  pid: number | null;
  started_at: number | null;
  memory: number | null;
  restarts: number | null;
};
export type ServicePage = {
  checked_at: number;
  snapshot: string;
  total: number;
  partial: boolean;
  files: string[];
  counts: Record<string, number>;
  items: (Row & {
    favorite: boolean;
    state: string;
    health: string;
    operable: boolean;
  })[];
};
export type ServiceDetail = Row & {
  checked_at: number;
  kind: string;
  user: string;
  group: string;
  path: string;
  restart: string;
  result: string;
  exit_status: number | null;
  exit_code: number | null;
  invocation: string | null;
  cpu_usec: number | null;
  memory_peak: number | null;
  memory_max: number | null;
  threads: number | null;
  tasks_max: number | null;
  processes: number | null;
  revision: string | null;
  blocked: string;
  actions: Action[];
  favorite: boolean;
  can_logs: boolean;
  binding: {
    revision: number;
    health_revision: number;
    ids: string[];
    stale: boolean;
  };
};
export function observe(
  points: Point[],
  prev: ServiceDetail | undefined,
  next: ServiceDetail,
  seconds: number,
) {
  const at = next.checked_at,
    dt = at - (prev?.checked_at ?? at);
  const same =
    prev &&
    prev.unit === next.unit &&
    prev.invocation &&
    prev.invocation === next.invocation;
  if (same && dt <= 0) return points;
  const gap = !same || dt > Math.max(seconds, 5) * 2500 || !seconds;
  const cpu =
    gap ||
    prev?.cpu_usec == null ||
    next.cpu_usec === null ||
    next.cpu_usec < prev.cpu_usec
      ? null
      : (next.cpu_usec - prev.cpu_usec) / (10 * dt);
  return [
    ...(same ? points.filter((p) => p.at >= at - 300000) : []),
    { at, gap, cpu, rss: next.memory },
  ].slice(-300);
}
export const newServiceFilters = () => ({
  q: "",
  state: "",
  file: "",
  favorite: false,
  operable: false,
  sort: "priority",
  limit: 50,
});
export type ServiceFilters = ReturnType<typeof newServiceFilters>;
