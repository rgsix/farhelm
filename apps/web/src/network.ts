import { watch, type ShallowRef } from "vue";
import type { Device, HealthCheck, NetworkProbeResponse } from "./api/types";
import { ApiError } from "./api/client";
export type Link = {
  name: string;
  index: number;
  addresses: string[];
  mac: string | null;
  speed_mbps: number | null;
  duplex: string | null;
};
export type Links = {
  status: string;
  details: null | {
    checked_at: number;
    partial: boolean;
    links: Link[];
    routes_partial: boolean;
    source: string | null;
    routes: {
      index: number;
      family: number;
      gateway: string | null;
      metric: number;
      table: number;
    }[];
    stats: Record<string, string | null>;
  };
};
export type Owner = {
  pid: number;
  ref: string;
  name: string;
  service: string | null;
  user: string;
};
export type Counts = Record<string, number>;
export type Listener = {
  ref: string;
  address: string;
  family: number;
  protocol: string;
  port: number;
  scope: string;
  state: string;
  queued: number | null;
  backlog: number | null;
  owners: Owner[];
  ownership: string;
  services: string[];
  states: Counts;
  count: number;
};
export type Sockets = {
  snapshot: string;
  checked_at: number;
  elapsed_ms: number;
  observed: number;
  truncated: boolean;
  failed: string[];
  owners_partial: boolean;
  tcp_listen: number;
  udp_bound: number;
  endpoints: number;
  counts: Counts;
  total: number;
  items: Listener[];
  ranked: {
    protocol: string;
    label: string;
    port: number;
    states: Counts;
    count: number;
    owner?: Owner;
  }[];
};
export function expireSshSnapshot(
  data: ShallowRef<Sockets | undefined>,
  expired: () => void,
) {
  watch(data, (s, _, cleanup) => {
    if (!s) return;
    const timer = window.setTimeout(
      () => {
        data.value = undefined;
        expired();
      },
      Math.max(0, Math.min(300000, s.checked_at + 300000 - Date.now())),
    );
    cleanup(() => window.clearTimeout(timer));
  });
}
export type Mapping = {
  name: string;
  listen_host: string;
  listen_port: number;
  target_host: string;
  target_port: number;
  status: string;
  connections: number;
};
export type Stage = {
  stage: string;
  expires_at?: number;
  duration_ms: number;
  ok: boolean;
  reason: string;
  status: number | null;
};
export type Run = {
  id: string;
  kind: string;
  target: string;
  revision: number;
  started_at: number;
  finished_at: number | null;
  state: string;
  stages: Stage[];
};
export type Runs = { supported: boolean; items: Run[] };
export const statuses: Record<string, string> = {
  current: "实时",
  offline: "Agent 离线",
  stale: "数据已过期",
  waiting: "等待采样",
  unsupported: "需升级 Agent",
  on_demand: "SSH 按需采集",
  healthy: "正常",
  unhealthy: "异常",
  disabled: "已停用",
  unknown: "未知",
  checking: "等待连续确认",
  platform_unreachable: "平台不可达",
  partial_unreachable: "部分不可达",
  targets_unreachable: "目标异常",
  suspected_offline: "疑似离线",
  p2p: "P2P 直连",
  relay: "中继",
  not_detected: "未检测到",
  public: "公网",
  vpn: "内网",
  configured: "配置路径",
  listening: "监听中",
  error: "异常",
  deleted: "已删除",
  connection_lost: "连接中断",
  connection_failed: "连接失败",
  agent_restart: "Agent 重启",
};
export function networkError(e: unknown) {
  const codes: Record<string, string> = {
    NETWORK_AGENT_UPDATE_REQUIRED: "当前 Agent 不支持此功能，请升级至 v0.3.6。",
    NETWORK_COLLECT_REQUIRED: "请手动采集 SSH 快照。",
    NETWORK_BUSY: "设备正在采集，稍后刷新即可。",
    NETWORK_SNAPSHOT_EXPIRED: "当前快照已过期，请刷新后重新查看。",
    NETWORK_CONFIG_CHANGED: "目标配置已变更，请刷新后再试。",
    AGENT_OFFLINE: "Agent 离线，无法获取当前数据。",
    NETWORK_TIMEOUT: "采集超时，请稍后重试。",
  };
  return (
    (e instanceof ApiError && e.code && codes[e.code]) ||
    (e instanceof Error ? e.message : "读取网络信息失败")
  );
}
export function probeStatus(p?: NetworkProbeResponse) {
  return !p
    ? "暂无数据"
    : !p.config.enabled
      ? "已停用"
      : !p.result_fresh
        ? "暂无新结果"
        : (statuses[p.result?.status ?? ""] ?? "未知");
}
export function localTarget(host: string, device: Device, links?: Links) {
  const name = host.replace(/^\[|\]$/g, "");
  return (
    name === "localhost" ||
    name === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(name) ||
    !!device.ip_addresses?.includes(name) ||
    !!(
      links?.status === "current" &&
      links.details?.links.some((l) =>
        l.addresses.some((a) => a.split("/")[0] === name),
      )
    )
  );
}
export function localPort(check: HealthCheck, device: Device, links?: Links) {
  const p = check.probe;
  if (p.kind === "tcp")
    return localTarget(p.host, device, links) ? p.port : null;
  if (p.kind === "http")
    try {
      const u = new URL(p.url);
      if (localTarget(u.hostname, device, links))
        return Number(u.port || (u.protocol === "https:" ? 443 : 80));
    } catch {
      return null;
    }
  return null;
}
export function endpoint(a: string, port: number) {
  return (a.includes(":") ? "[" + a + "]" : a) + ":" + port;
}
export function conclusion(run: Run) {
  const fail = run.stages.find((s) => !s.ok),
    code = run.stages.find((s) => s.status)?.status;
  if (run.state === "running") return "诊断执行中，等待设备返回。";
  if (run.state === "changed")
    return "目标配置已变更，本次结果已作废。请核对当前版本。";
  if (run.state === "unavailable") return "设备未能完成诊断，后续阶段未验证。";
  if (run.state !== "complete")
    return run.state === "timeout"
      ? "预算内未完成，后续阶段未验证。"
      : "执行结果未确认，未自动重试。";
  if (fail?.stage === "dns")
    return "解析失败。核对目标域名和此设备的 DNS 配置。";
  if (fail?.stage === "tcp")
    return "TCP 未建立。核对目标监听地址、路径及访问策略。";
  if (fail?.stage === "tls")
    return "TLS 握手或校验失败。核对证书、域名、设备时钟与信任链。";
  if (fail?.stage === "http")
    return "没有收到 HTTP 响应，请核对协议和上游服务。";
  if (fail?.stage === "health")
    return "已收到 HTTP 响应，未满足业务预期。请核对检查规则和服务日志。";
  if (run.kind === "probe" && code && code >= 400)
    return "已收到 HTTP 响应。请核对业务预期、服务日志与上游依赖。";
  return run.kind === "health"
    ? "本次业务复检通过。"
    : "已验证目标可达，业务状态请查看健康检查。";
}

export type NicSample = {
  status: string;
  truncated: boolean;
  checked_at: number | null;
  items: {
    id: string;
    name: string;
    rx_dropped: number | null;
    tx_dropped: number | null;
  }[];
};
type Observation = { at: number; values: Record<string, number> };
// Keep three consecutive, complete observations in this page only. Re-reading
// a pinned snapshot must never count as a second occurrence.
export function observe(
  previous: Observation[],
  at: number,
  values: Record<string, number>,
) {
  const last = previous.at(-1);
  if (last?.at === at) return previous;
  const next = { at, values };
  if (!last || at < last.at || at - last.at > 35000) return [next];
  return [...previous.slice(-2), next];
}
export function repeated(samples: Observation[], key: string, rising = false) {
  if (samples.length !== 3) return false;
  const values = samples.map((s) => s.values[key]);
  return values.every(
    (n, i) => n != null && (rising ? i === 0 || n > values[i - 1]! : n > 0),
  );
}
export function literalHost(url: string) {
  try {
    const host = new URL(url).hostname;
    return host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}
export function diagnosticSummary(r: Run) {
  return [
    new Date(r.started_at).toISOString() +
      " · " +
      (r.kind === "probe" ? "网络探测" : "业务检查") +
      " · v" +
      r.revision,
    ...r.stages.map((s) =>
      [
        s.stage,
        s.reason,
        s.status,
        s.duration_ms + " ms",
        s.expires_at ? new Date(s.expires_at).toISOString() : null,
      ]
        .filter((x) => x != null)
        .join(" "),
    ),
    conclusion(r),
  ].join("\n");
}
