export type ProcessRow = {
  ref: string;
  pid: number;
  ppid: number;
  name: string;
  state: string;
  user: string;
  uid: number | null;
  service: string | null;
  threads: number;
  started_at: number;
  cpu: number | null;
  rss: number | null;
  virtual_bytes: number | null;
  blocked: string | null;
};
export type ProcessPage = {
  device_id: string;
  source: "agent" | "ssh";
  snapshot: string;
  checked_at: number;
  cores: number;
  memory: number | null;
  visible: number;
  total: number;
  counts: Record<string, number>;
  baseline: boolean;
  partial: boolean;
  items: ProcessRow[];
  parent: ProcessRow | null;
  children: ProcessRow[];
  more_children: boolean;
};
export const states: Record<string, string> = {
  R: "运行",
  S: "休眠",
  D: "不可中断等待",
  T: "暂停",
  Z: "僵尸",
};
export const stateName = (s: string) =>
  states[s] ?? ({ I: "空闲", t: "跟踪暂停" } as Record<string, string>)[s] ?? s;
export const blocked: Record<string, string> = {
  init: "系统初始化进程受保护。",
  agent: "Agent、执行任务和交互终端受保护，请使用对应的任务或会话入口。",
  zombie: "进程已经退出，等待父进程回收。请检查父进程。",
  other_user: "进程与 Agent 的 Linux 运行账号不同。",
  service: "受保护的服务进程，请通过服务管理处理。",
  unverified: "无法核实身份或关联关系。",
  unsupported: "当前 Agent 已禁用执行，或系统不支持安全的进程操作。",
  ssh: "纯 SSH 设备仅支持手动采集。",
};
export function elapsed(start: number, end: number) {
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  return seconds >= 86400
    ? Math.floor(seconds / 86400) +
        " 天 " +
        Math.floor((seconds / 3600) % 24) +
        " 时"
    : seconds >= 3600
      ? Math.floor(seconds / 3600) +
        " 时 " +
        Math.floor((seconds / 60) % 60) +
        " 分"
      : seconds >= 60
        ? Math.floor(seconds / 60) + " 分"
        : seconds + " 秒";
}
export type Point = {
  at: number;
  cpu: number | null;
  rss: number | null;
  gap: boolean;
};
export function historyPath(points: Point[], field: "cpu" | "rss") {
  const first = points.at(0)?.at ?? 0,
    span = Math.max(1, (points.at(-1)?.at ?? 0) - first);
  const scale = Math.max(1, ...points.map((p) => p[field] ?? 0));
  let pen = false,
    path = "";
  for (const point of points) {
    const n = point[field];
    if (n === null) {
      pen = false;
      continue;
    }
    path +=
      (pen && !point.gap ? "L" : "M") +
      (((point.at - first) / span) * 200).toFixed(1) +
      " " +
      (38 - (n / scale) * 35).toFixed(1) +
      " ";
    pen = true;
  }
  return path;
}

export const outcomeLabels = {
  exited: "已核验原进程退出",
  running: "信号已发送，5 秒后原进程仍在运行",
  not_sent: "未发送信号，目标已变化、确认已过期或操作受限",
  unknown: "结果不确定，请勿重复操作",
};
export type ProcessOutcome = keyof typeof outcomeLabels;
