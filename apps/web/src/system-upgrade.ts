import { ApiError } from "./api/client";

export interface LatestRelease {
  tag: string;
  version: string;
  name: string;
  published_at: number;
  html_url: string;
  notes: string;
  checked_at: number;
  update_available: boolean;
}

export const upgradeSteps = {
  queued: "排队等待升级器接管",
  validating: "核验官方正式版",
  downloading: "下载正式版源码",
  building: "构建新版控制台",
  backing_up: "停服并离线备份数据库",
  restarting: "切换版本并重启，执行健康检查",
};

export interface UpgradeJob {
  v: 1;
  request_id: string;
  state: keyof typeof upgradeSteps | "succeeded" | "rolled_back" | "failed";
  from_version: string | null;
  target_tag: string | null;
  target_version: string | null;
  to_version: string | null;
  backup_dir: string | null;
  error: string | null;
  requested_at: number;
  updated_at: number;
  finished_at: number | null;
}

export interface UpgradeStatus {
  v: 1;
  current_version: string;
  deployment_mode: "native-systemd" | "other";
  web_upgrade_enabled: boolean;
  latest_release: LatestRelease | null;
  job: UpgradeJob | null;
  watcher_stale: boolean;
}

export type UpgradeCheck = Pick<
  UpgradeStatus,
  "v" | "current_version" | "latest_release"
> & { no_release: boolean };

export const upgradeDenials = {
  INVALID_CREDENTIALS: "当前管理员密码不正确",
  TOTP_CODE_REQUIRED: "缺少两步验证所需的 6 位动态码",
  INVALID_TOTP_CODE: "动态码无效或已使用",
};

export const upgradeErrors: Record<string, string> = {
  ...upgradeDenials,
  INVALID_TOTP_CODE: "动态码无效或已使用，请等待身份验证器显示新的动态码。",
  WEB_UPGRADE_DISABLED: "网页一键更新已禁用，请通过命令行更新。",
  UPGRADE_ALREADY_IN_PROGRESS: "已有升级任务正在进行，请等待任务结束。",
  INVALID_UPGRADE_TARGET: "升级目标必须是官方正式版，请重新检查更新。",
  UPGRADE_NOT_NEWER: "目标版本不高于当前版本，请重新检查更新。",
  UPGRADE_TARGET_MISMATCH: "官方最新正式版已变更，请重新检查更新。",
  RELEASE_CHECK_FAILED: "无法获取 GitHub 正式版信息，请检查服务器网络后重试。",
  RATE_LIMIT: "请求过于频繁，请稍后再试。",
  UPGRADE_STORAGE_FAILURE: "无法写入升级请求，请检查数据目录权限和磁盘空间。",
  AUDIT_STORAGE_FAILURE: "审计记录写入失败，升级请求已中止。",
  AUDIT_STORAGE_LOW: "审计存储空间不足，请清理磁盘后重试。",
  INTERACTIVE_LOGIN_REQUIRED: "请使用管理员账号登录网页后再操作。",
  REVISION_CONFLICT: "账号验证信息已变更，请刷新页面后重试。",
};

export function isUpgradeDisconnect(error: unknown) {
  return error instanceof ApiError
    ? [0, 502, 503, 504].includes(error.status)
    : error instanceof TypeError ||
        (error instanceof DOMException &&
          ["AbortError", "TimeoutError", "NetworkError"].includes(error.name));
}

// The API exposes the latest job, which may no longer be the one we submitted.
export function upgradeMismatch(
  { job, current_version }: UpgradeStatus,
  expected?: UpgradeJob | null,
) {
  if (expected && job?.request_id !== expected.request_id)
    return "升级请求编号已变化或记录缺失，无法确认原任务结果。请刷新页面核对。";
  if (!job) return "";
  if (
    (expected &&
      ((job.target_tag && job.target_tag !== expected.target_tag) ||
        (job.target_version &&
          job.target_version !== expected.target_version) ||
        (job.from_version && job.from_version !== expected.from_version))) ||
    (job.state === "succeeded" &&
      (job.to_version !== current_version ||
        job.to_version !== job.target_version ||
        job.target_tag !== "v" + current_version)) ||
    ((job.state === "rolled_back" || job.state === "failed") &&
      job.from_version &&
      job.from_version !== current_version)
  )
    return "升级记录与预期版本不一致，无法确认升级结果。请刷新页面核对。";
  return "";
}
