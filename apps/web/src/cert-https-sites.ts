import { api, ApiError } from "./api/client";
import type { Device } from "./api/types";
import {
  certError,
  inProgress,
  type CertificateSummary,
  type Deployment,
} from "./cert-center";
import type { Container } from "./docker";
import type { Folder } from "./files";

export const sitesPath = "/cert-center/sites";
export const sitePath = (id: string) =>
  sitesPath + "/" + encodeURIComponent(id);
export const gatewayPath = (deviceId: string) =>
  "/cert-center/gateways/" + encodeURIComponent(deviceId);

export interface HttpsSite {
  id: string;
  device_id: string;
  device_name: string;
  cert_id: string;
  cert_name: string;
  cert_status: CertificateSummary["status"];
  deployment_id: string | null;
  deployment_status: Deployment["last_status"] | null;
  domain: string;
  upstream: string;
  enabled: boolean;
  gateway_stack_id: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
}
export interface GatewayConfig {
  bind_address: string;
  http_port: number;
  https_port: number;
}
export interface HttpsGateway extends GatewayConfig {
  device_id: string;
  stack_id: string | null;
  root_id: string;
  root_path: string;
  certs_subdir: string;
  certs_host_dir: string;
  site_count: number;
  revision: number;
  created_at: number;
  updated_at: number;
}
export interface SiteList {
  v: 1;
  items: HttpsSite[];
  gateways: HttpsGateway[];
}
export interface GatewayResult {
  v: 1;
  gateway: HttpsGateway;
  task_id: string;
}
export interface SiteResult extends GatewayResult {
  site: HttpsSite;
  deployment: Deployment;
}
export type DeleteResult =
  | { v: 1; task_id: string; gateway_synced: boolean }
  | { v: 1; task_id: null; gateway_synced: false };

// The write waits for Agent file receipts before the asynchronous Compose task exists.
export function changeSite<T>(
  path: string,
  method: "POST" | "PUT" | "DELETE",
  fields: object,
) {
  return api.request<T>(path, {
    method,
    body: { v: 1, ...fields },
    timeoutMs: 300000,
  });
}
export function siteChangeError(e: unknown) {
  return e instanceof ApiError && e.status === 0
    ? "连接中断或超时，提交结果尚未确认。请先刷新列表并核对任务记录，避免重复提交。"
    : certError(e);
}
export function canBindSite(cert: CertificateSummary) {
  return (
    !!cert.fingerprint &&
    (cert.status === "valid" || cert.status === "expiring") &&
    !inProgress(cert)
  );
}
export function activeAgent(device: Device) {
  return device.connection_kind === "agent" && device.revoked_at == null;
}
export function gatewayConfig(gateway?: GatewayConfig): GatewayConfig {
  return {
    bind_address: gateway?.bind_address ?? "0.0.0.0",
    http_port: gateway?.http_port ?? 80,
    https_port: gateway?.https_port ?? 443,
  };
}
export function firstGatewayOptions(
  root: Folder | undefined,
  subdir: string,
  config: GatewayConfig,
) {
  if (!root) return;
  const defaults = gatewayConfig();
  if (
    root.builtin &&
    !subdir &&
    config.bind_address === defaults.bind_address &&
    config.http_port === defaults.http_port &&
    config.https_port === defaults.https_port
  )
    return;
  return {
    ...(!root.builtin && { root_id: root.id }),
    ...(subdir && { certs_subdir: subdir }),
    ...config,
  };
}
export function gatewayAddress(config: GatewayConfig) {
  const ip = config.bind_address;
  return (
    (ip.includes(":") ? "[" + ip + "]" : ip) +
    ":" +
    config.http_port +
    " / " +
    config.https_port
  );
}

function port(value: number) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}
function ipv4(host: string) {
  const parts = host.split(".");
  return (
    parts.length === 4 &&
    parts.every(
      (part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255,
    )
  );
}
function ipv6(host: string) {
  // Use the browser's IPv6 parser only for literals, without a zone or brackets.
  if (!/^[a-fA-F0-9:.]+$/.test(host) || !host.includes(":")) return false;
  try {
    new URL("http://[" + host + "]/");
    return true;
  } catch {
    return false;
  }
}
export function validGatewayRoot(path: string) {
  return (
    path.startsWith("/") && !/[:$\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(path)
  );
}
export function validGateway(config: GatewayConfig) {
  return (
    (ipv4(config.bind_address) || ipv6(config.bind_address)) &&
    port(config.http_port) &&
    port(config.https_port) &&
    config.http_port !== config.https_port
  );
}
function validHostname(domain: string) {
  const labels = domain.split(".");
  return (
    domain.length <= 253 &&
    !/^\d+$/.test(labels.at(-1)!) &&
    labels.every((label) =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
    )
  );
}
export function validSiteDomain(domain: string) {
  return domain.includes(".") && validHostname(domain);
}
export function validSiteUpstream(value: string) {
  if (value.length > 267) return false;
  const parts =
    /^(?:(?:https?:\/\/)?([a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\]):)?(\d{1,5})$/.exec(
      value,
    );
  if (!parts || !port(Number(parts[2]))) return false;
  const host = parts[1];
  if (!host) return true;
  if (host.startsWith("[")) return ipv6(host.slice(1, -1));
  return ipv4(host) || validHostname(host.toLowerCase());
}
export function siteUrl(site: HttpsSite, gateway?: HttpsGateway) {
  if (
    !site.enabled ||
    !gateway?.stack_id ||
    site.gateway_stack_id !== gateway.stack_id ||
    site.device_id !== gateway.device_id ||
    !port(gateway.https_port) ||
    !validSiteDomain(site.domain)
  )
    return;
  return (
    "https://" +
    site.domain +
    (gateway.https_port === 443 ? "" : ":" + gateway.https_port)
  );
}

export async function publishedPorts(deviceId: string) {
  const { items } = await api.request<{ items: Container[] }>(
    "/devices/" + encodeURIComponent(deviceId) + "/docker/containers",
  );
  const ports = new Map<string, string>();
  for (const item of items) {
    if (item.state !== "running" || item.compose_service === "caddy-gateway")
      continue;
    for (const mapping of item.ports) {
      // Only the published TCP port in host:8080->80/tcp is a host upstream.
      const hostPort = /(?:^|:)(\d{1,5})->\d+\/tcp$/.exec(mapping)?.[1];
      if (hostPort && port(Number(hostPort))) ports.set(hostPort, item.name);
    }
  }
  return Array.from(ports, ([port, name]) => ({ port, name }));
}
