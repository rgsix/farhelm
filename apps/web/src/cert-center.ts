import { ref, watchEffect } from "vue";
import { api, ApiError } from "./api/client";
import { stackError } from "./docker-stacks";

export const certificatesPath = "/cert-center/certificates";
export const providersPath = "/cert-center/dns-providers";
export const certificatePath = (id: string) =>
  certificatesPath + "/" + encodeURIComponent(id);
export const deploymentPath = (id: string, targetId?: string) =>
  certificatePath(id) +
  "/deployments" +
  (targetId ? "/" + encodeURIComponent(targetId) : "");

export const providerLabels = {
  cloudflare: "Cloudflare",
  aliyun: "阿里云 DNS",
  tencent: "腾讯云 DNSPod",
};
export const sourceLabels = {
  acme_dns: "Let's Encrypt DNS-01",
  manual: "手动上传 PEM",
};
export const certificateLabels = {
  pending: "待签发",
  issuing: "签发中",
  renewing: "续签中",
  valid: "有效",
  expiring: "即将到期",
  expired: "已过期",
  error: "签发失败",
};
export const deploymentLabels = {
  idle: "待分发",
  deploying: "分发中",
  succeeded: "分发成功",
  partial: "部分成功",
  failed: "分发失败",
};
export const reloadLabels = {
  none: "不重载",
  docker_container: "Docker 容器",
  docker_stack: "Docker 服务栈",
  systemd_service: "系统服务",
};

interface Versioned {
  id: string;
  revision: number;
  created_at: number;
  updated_at: number;
}
export type ProviderKind = keyof typeof providerLabels;
export interface DnsProvider extends Versioned {
  name: string;
  provider: ProviderKind;
  credential_summary: string;
}
export const credentialLabels = {
  cloudflare: { api_token: "API Token" },
  aliyun: {
    access_key_id: "AccessKey ID",
    access_key_secret: "AccessKey Secret",
  },
  tencent: { secret_id: "SecretId", secret_key: "SecretKey" },
};
export type CertificateSource = keyof typeof sourceLabels;
export interface CertificateSummary extends Versioned {
  name: string;
  source: CertificateSource;
  domains: string[];
  dns_provider_id: string | null;
  acme_email: string | null;
  auto_renew: boolean;
  renew_before_days: number;
  status: keyof typeof certificateLabels;
  issuer: string | null;
  subject: string | null;
  fingerprint: string | null;
  valid_from: number | null;
  expires_at: number | null;
  days_remaining: number | null;
  last_error: string | null;
  last_attempt_at: number | null;
  next_attempt_at: number | null;
  retry_allowed_at: number | null;
  deployment_count: number;
  deployment_status: keyof typeof deploymentLabels;
}
export type ReloadKind = keyof typeof reloadLabels;
export type ReloadAction = "reload" | "restart";
export interface DeploymentConfig {
  device_id: string;
  root_id?: string;
  target_dir?: string;
  cert_filename: string;
  key_filename: string;
  auto_deploy: boolean;
  reload_kind: ReloadKind;
  reload_target: string | null;
  reload_action: ReloadAction | null;
}
export interface Deployment extends Versioned, Required<DeploymentConfig> {
  cert_id: string;
  last_status: keyof typeof deploymentLabels;
  last_error: string | null;
  last_deployed_at: number | null;
  last_task_id: string | null;
  last_cert_fingerprint: string | null;
}
export interface CertificateDetail extends CertificateSummary {
  cert_pem: string | null;
  deployments: Deployment[];
}
export type CertificateResponse = { v: 1; certificate: CertificateDetail };

export function inProgress(row: CertificateSummary) {
  return (
    row.status === "issuing" ||
    row.status === "renewing" ||
    row.deployment_status === "deploying"
  );
}
export function triggerCertificate(
  row: CertificateSummary,
  action: "issue" | "deploy",
  target?: Deployment,
) {
  const path = target
    ? deploymentPath(row.id, target.id)
    : certificatePath(row.id);
  return api.request<CertificateResponse>(path + "/" + action, {
    method: "POST",
    body: { v: 1, revision: (target ?? row).revision },
  });
}

const dateTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
export const certTime = (at: number | null) =>
  at == null ? "—" : dateTime.format(at);

// Wake up only when the next retry becomes available, even on an otherwise idle page.
export function useRetryClock(rows: () => CertificateSummary[]) {
  const now = ref(Date.now());
  watchEffect((cleanup) => {
    now.value = Date.now();
    const next = Math.min(
      ...rows()
        .map((row) => row.retry_allowed_at ?? 0)
        .filter((at) => at > now.value),
    );
    if (Number.isFinite(next)) {
      const timer = window.setTimeout(() => {
        now.value = Date.now();
      }, next - now.value);
      cleanup(() => window.clearTimeout(timer));
    }
  });
  return (row: CertificateSummary) => (row.retry_allowed_at ?? 0) > now.value;
}

const errors: Record<string, string> = {
  UNSUPPORTED_VERSION: "请求版本不受支持，请刷新页面。",
  UNKNOWN_FIELD: "含有不支持的字段，请刷新页面。",
  INVALID_BODY: "请求内容无效，请检查输入。",
  INVALID_STRING: "文本长度或格式不正确。",
  INVALID_INTEGER: "请输入范围内的整数。",
  INVALID_NAME: "请填写 1 至 80 个字符的名称。",
  INVALID_DNS_PROVIDER: "请选择支持的 DNS 服务商。",
  INVALID_DNS_CREDENTIALS: "DNS 凭据无效，请检查并完整填写。",
  INVALID_CERT_SOURCE: "请选择有效的证书来源。",
  INVALID_CERT_STATUS: "证书状态无效，请重新筛选。",
  INVALID_CERT_DOMAINS:
    "请填写 1 至 32 个不重复的有效域名，通配符只能放在最左侧。",
  INVALID_ACME_EMAIL: "请填写有效的联系邮箱。",
  INVALID_CERT_PEM: "证书链无效，请从叶证书开始按顺序提供 PEM 证书。",
  INVALID_KEY_PEM: "私钥无效，请提供未加密的 PEM 私钥。",
  CERT_KEY_MISMATCH: "证书与私钥不匹配，请重新选择配套的私钥。",
  INVALID_SITE_DOMAIN:
    "请输入完整的站点域名，不含通配符、IP、协议、端口或路径。",
  CERT_DOMAIN_MISMATCH:
    "所选证书未覆盖该域名，通配符只能匹配最左侧的一层子域名。",
  INVALID_SITE_UPSTREAM:
    "请输入 1–65535 的端口或主机名加端口，可带 http:// 或 https://，不含路径或凭据。",
  INVALID_GATEWAY_CONFIG:
    "请核对网关 IP 和两个不同的监听端口（1–65535）。证书目录不能包含冒号或 $，已有网关不能更换根目录。",
  INVALID_COMPOSE_YAML: "生成的网关配置无效或过大，请检查该设备的站点配置。",
  COMPOSE_BUNDLE_TOO_LARGE: "网关部署配置过大，请精简该设备的站点配置。",
  SITE_NOT_FOUND: "HTTPS 站点不存在，请刷新列表。",
  GATEWAY_NOT_FOUND: "该设备的 HTTPS 网关不存在，请刷新列表。",
  SITE_DOMAIN_EXISTS: "此设备已绑定该域名，请编辑已有站点或更换域名。",
  CERT_SITE_IN_USE:
    "该证书仍被 HTTPS 站点引用，已停用的站点也会保留引用。请先在「HTTPS 站点」中更换绑定证书或删除相关站点。",
  DOCKER_COMPOSE_AGENT_UPDATE_REQUIRED:
    "请升级到支持 Docker Compose 的 Agent 后重试。",
  DOCKER_STACK_BUSY: "服务栈仍有任务在执行，请等待任务回执后再操作。",
  DOCKER_STACK_EXISTS:
    "设备已有同名服务栈，请先核对并处理名称冲突。网关不会接管已有的非托管栈。",
  INVALID_CERT_ROOT: "文件根目录无效，请重新选择。",
  INVALID_CERT_FILENAME:
    "文件名必须不同，以字母或数字开头，仅可包含英文、数字、点、下划线和短横线，不能包含连续的点。",
  INVALID_CERT_RELOAD: "重载配置无效，请重新选择目标和操作。",
  FILE_PROTECTED: "路径受保护或不合法，请检查相对目录和文件名。",
  INVALID_CONTAINER_ID: "容器 ID 无效，请重新选择。",
  INVALID_SERVICE_UNIT: "系统服务名称无效，请重新选择。",
  ADMIN_REQUIRED: "仅管理员可以管理业务证书。",
  INTERACTIVE_LOGIN_REQUIRED: "请通过网页登录后管理业务证书。",
  PERMISSION_DENIED: "当前账号无权执行此操作，请检查授权。",
  CERT_ROOT_PERMISSION_DENIED:
    "缺少根目录的浏览、修改、上传或改权权限，请检查文件授权。",
  DNS_PROVIDER_NOT_FOUND: "DNS 服务商不存在，请刷新后重新选择。",
  CERT_NOT_FOUND: "证书不存在，请刷新列表。",
  CERT_DEPLOYMENT_NOT_FOUND: "分发目标不存在，请刷新证书详情。",
  DEVICE_NOT_FOUND: "设备不存在，请重新选择。",
  DOCKER_STACK_NOT_FOUND: "Docker 服务栈不存在，请重新选择。",
  REVISION_CONFLICT: "版本冲突，配置已变更，请刷新后重新操作。",
  DNS_PROVIDER_NAME_EXISTS: "DNS 服务商名称已存在，请更换名称。",
  DNS_PROVIDER_IN_USE: "该 DNS 服务商仍被证书引用，请先更换关联证书的服务商。",
  CERT_BUSY: "证书正在签发、续签或分发，请稍后再试。",
  CERT_RETRY_LATER: "未到可重试时间，请查看证书详情。",
  CERT_NOT_ACME: "仅 DNS-01 证书支持在线签发或续签。",
  CERT_NOT_READY: "证书尚未就绪，暂时无法分发。",
  CERT_NO_DEPLOYMENTS: "请先添加分发目标。",
  CERT_PATH_IN_USE: "文件路径已被其他分发目标占用，请更换目录或文件名。",
  DEVICE_REVOKED: "设备已撤销，请重新选择。",
  FILE_AGENT_REQUIRED: "仅支持已接入 Agent 的设备。",
  RATE_LIMIT: "请求过于频繁，请稍后再试。",
  DNS_ZONE_NOT_FOUND: "未找到匹配的 DNS 托管域，请检查域名和凭据授权。",
  DNS_REQUEST_FAILED: "DNS 服务商请求失败，请检查凭据及 TXT 记录权限。",
  DNS_CLEANUP_FAILED:
    "DNS 验证记录清理失败，请检查 DNS 控制台中遗留的 TXT 记录。",
  ACME_CHALLENGE_FAILED: "DNS-01 验证失败，请检查 TXT 记录及 DNS 生效时间。",
  ACME_REQUEST_FAILED: "证书签发请求失败，请检查网络和域名配置。",
  ACME_RATE_LIMITED: "证书颁发机构已限流，请等待下次重试。",
  ACME_CERT_INVALID: "签发结果未通过证书校验。",
  ACME_INTERRUPTED: "签发过程被中断，请等待重试。",
  AGENT_OFFLINE: "Agent 离线，请等待设备上线。",
  FILE_AGENT_UPDATE_REQUIRED: "当前 Agent 不支持所需文件操作，请升级 Agent。",
  FILE_CHANGED: "文件或授权已变更，请刷新后核对。",
  FILE_BUSY: "设备正在升级或文件操作繁忙，请稍后再试。",
  FILE_ACCESS_DENIED: "主机拒绝访问，请核对 Agent 账号权限。",
  FILE_OWNER: "Agent 账号没有修改权限，请检查文件所有者。",
  FILE_NOT_FOUND: "文件或目录不存在。",
  FILE_WRITE_UNAVAILABLE: "无法安全写入，请检查目录权限和文件系统。",
  FILE_OVERLAP:
    "目录与已有授权范围重叠或已达到目录上限，请选用已有目录或独立的专用目录。",
  INVALID_FILE_GRANT: "目录授权无效，请检查授权对象、权限及授权数量。",
  FILE_HTTPS_REQUIRED: "请通过 HTTPS 访问管理页面后再操作文件。",
  FILE_UNSUPPORTED: "设备不支持所需的安全文件操作，请检查系统与 Agent 版本。",
  FILE_VAULT_MOUNT: "目标与备份区不在同一挂载点，请配置同盘私有存储。",
  FILE_VAULT_UNSAFE: "请确保备份区由 Agent 账号独占，目录权限为 0700。",
  FILE_ATTRIBUTES: "无法保留文件权限、ACL 或扩展属性，已停止写入。",
  FILE_LIMIT: "文件或请求超过限制，请检查证书大小和目录层级。",
  FILE_NO_SPACE: "写入空间不足，请检查磁盘、inode 和配额。",
  FILE_QUOTA: "备份配额不足，请先清理过期内容。",
  FILE_INTEGRITY: "文件大小或校验值不符，已中止写入。",
  FILE_UNKNOWN: "文件变更结果未知，请先核实原任务。",
  SERVICE_PERMISSION_DENIED: "缺少系统服务操作权限，请检查服务授权。",
  SERVICE_NOT_FOUND: "系统服务不存在，请重新选择。",
  SERVICE_CHANGED: "系统服务或授权已变更，请重新核对。",
  SERVICE_PROTECTED: "系统服务受保护，无法执行重载。",
  SERVICE_CONTROL_UNAVAILABLE: "当前设备暂不支持系统服务操作。",
  CERT_WRITE_FAILED: "证书文件写入失败，请检查设备目录和权限。",
  CERT_RELOAD_NOT_SENT: "文件已写入，重载任务未发出，请检查设备状态。",
  CERT_RELOAD_FAILED: "文件已写入，重载失败，请检查任务回执。",
  CERT_RELOAD_UNKNOWN: "文件已写入，重载结果未知，请核对原任务，避免重复操作。",
  CERT_DEPLOY_INTERRUPTED: "分发被中断，请核对设备文件和任务回执。",
};
export function certError(error: unknown): string {
  const code =
    error instanceof ApiError && error.code
      ? error.code
      : error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : "";
  if (code && Object.hasOwn(errors, code)) return errors[code];
  if (code?.startsWith("DOCKER_"))
    return stackError(new ApiError(code, 400, code));
  if (error instanceof Error)
    return error.message.includes(code ?? "")
      ? error.message
      : error.message + "（" + code + "）";
  return code || "证书中心请求失败，请刷新后重试。";
}
