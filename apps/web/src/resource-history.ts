import { diskBytes } from "./disk";
export const presets = {
  "15m": "15 分钟",
  "1h": "1 小时",
  "24h": "24 小时",
  "7d": "7 天",
};
export type Period =
  { range: keyof typeof presets } | { from: number; to: number };
export type Point = {
  at: number;
  avg: number;
  min: number;
  max: number;
  count: number;
  covered_ms: number;
  peak_at: number;
};
export type Series = Omit<Point, "at"> & {
  metric: string;
  last: number;
  last_at: number;
  delta?: number;
  bytes?: number;
  points: Point[];
};
export type HistoryData = {
  source: "agent" | "ssh" | "mixed" | null;
  from: number;
  to: number;
  step_ms: number;
  resolution_ms: number;
  storage: "ok" | "degraded";
  truncated: boolean;
  series: Series[];
};
export const paths = {
  host: "metrics",
  traffic: "metrics",
  network: "network",
  disks: "metrics/disks",
  interfaces: "metrics/interfaces",
  mounts: "disk/mounts",
};
export type Kind = keyof typeof paths;
export const chartGroups: Record<Kind, [string, string[]][]> = {
  traffic: [["网络吞吐", ["rx_bytes_per_sec", "tx_bytes_per_sec"]]],
  network: [
    ["TCP 当前值", ["curr_estab", "time_wait"]],
    [
      "TCP 每秒变化",
      ["active_opens", "passive_opens", "failures", "retransmits"],
    ],
    ["IPv4 UDP 每秒报文", ["udp_in", "udp_out", "udp_errors"]],
  ],
  host: [
    ["CPU 使用率", ["cpu_percent"]],
    ["内存与 Swap", ["memory_percent", "swap_percent"]],
    ["系统负载", ["load_1", "load_5", "load_15", "cpu_count"]],
    ["磁盘吞吐", ["read_bytes_per_sec", "write_bytes_per_sec"]],
    ["磁盘 IOPS", ["read_iops", "write_iops"]],
    ["网络吞吐", ["rx_bytes_per_sec", "tx_bytes_per_sec"]],
  ],
  disks: [
    ["吞吐", ["read_bytes_per_sec", "write_bytes_per_sec"]],
    ["IOPS", ["read_iops", "write_iops"]],
    ["平均请求耗时", ["read_ms", "write_ms"]],
    ["忙碌时间", ["busy_percent"]],
  ],
  mounts: [
    ["使用率", ["used_percent", "inode_percent"]],
    ["容量", ["used_bytes", "available_bytes", "total_bytes"]],
    ["inode", ["inode_used", "inode_free", "inode_total"]],
  ],
  interfaces: [
    ["吞吐", ["rx_bytes_per_sec", "tx_bytes_per_sec"]],
    ["包速率", ["rx_packets_per_sec", "tx_packets_per_sec"]],
    ["每次采样新增", ["rx_errors", "tx_errors", "rx_dropped", "tx_dropped"]],
  ],
};
export const names: Record<string, string> = {
  curr_estab: "ESTABLISHED + CLOSE_WAIT",
  time_wait: "TIME_WAIT",
  active_opens: "主动打开 /s",
  passive_opens: "被动打开 /s",
  failures: "连接失败 /s",
  retransmits: "重传 /s",
  udp_in: "接收 /s",
  udp_out: "发送 /s",
  udp_errors: "接收错误 /s",
  cpu_percent: "CPU",
  load_1: "1 分钟",
  load_5: "5 分钟",
  load_15: "15 分钟",
  cpu_count: "逻辑核数",
  memory_percent: "内存",
  swap_percent: "Swap",
  swap_used_bytes: "Swap 已用",
  memory_available_bytes: "可用内存",
  memory_used_bytes: "已用内存",
  read_bytes_per_sec: "读取",
  write_bytes_per_sec: "写入",
  read_iops: "读 IOPS",
  write_iops: "写 IOPS",
  read_ms: "读耗时",
  write_ms: "写耗时",
  busy_percent: "忙碌",
  rx_bytes_per_sec: "接收",
  tx_bytes_per_sec: "发送",
  rx_packets_per_sec: "收包",
  tx_packets_per_sec: "发包",
  rx_errors: "接收错误",
  tx_errors: "发送错误",
  rx_dropped: "接收丢弃",
  tx_dropped: "发送丢弃",
  used_percent: "容量",
  inode_percent: "inode",
  used_bytes: "已用",
  available_bytes: "可用",
  total_bytes: "总量",
  inode_used: "已用 inode",
  inode_free: "剩余 inode",
  inode_total: "总 inode",
};
export function display(key: string, value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return "—";
  if (key.includes("bytes"))
    return diskBytes(value) + (key.endsWith("_per_sec") ? "/s" : "");
  const unit = key.endsWith("_percent")
    ? "%"
    : key.endsWith("_ms")
      ? " ms"
      : key.endsWith("_per_sec")
        ? " 包/s"
        : "";
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + unit;
}
export function linePoints(points: Point[], step: number, mode: "avg" | "max") {
  const data: [number, number | null][] = [];
  let previous: number | undefined;
  for (const p of points) {
    if (previous !== undefined && step && p.at - previous > step)
      data.push([previous + step, null]);
    data.push([p.at, p[mode]]);
    previous = p.at;
  }
  return data;
}
export function historyPath(
  device: string,
  kind: Kind,
  id: string | undefined,
  period: Period,
) {
  const params = new URLSearchParams(
    "range" in period
      ? { range: period.range }
      : { from: String(period.from), to: String(period.to) },
  );
  if (kind === "traffic")
    params.set("metrics", "rx_bytes_per_sec,tx_bytes_per_sec");
  if (id) params.set("id", id);
  return `/devices/${encodeURIComponent(device)}/${paths[kind]}/history?${params}`;
}
