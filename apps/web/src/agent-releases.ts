export interface AgentRelease {
  arch: "aarch64" | "x86_64";
  version: string;
  sha256: string;
  size: number;
  enabled: boolean;
  source: "upload" | "directory" | "sync";
  created_at: number;
}

export interface AgentReleases {
  v: 1;
  releases: AgentRelease[];
  sync: {
    enabled: boolean;
    state: "idle" | "syncing" | "up_to_date" | "error";
    last_checked_at: number | null;
    last_synced_at: number | null;
    latest_remote_version: string | null;
    retry_after: number | null;
    last_error: string | null;
  };
}

export const syncPollInterval = 2000;

export function syncErrorText(code: string | null | undefined) {
  switch (code) {
    case "AGENT_SYNC_RATE_LIMITED":
      return "官方下载服务限流";
    case "AGENT_SYNC_ASSET_MISSING":
      return "正式版缺少安装包";
    case "AGENT_SYNC_CHECKSUM_MISMATCH":
      return "安装包校验失败";
    case "AGENT_SYNC_UNTRUSTED_REDIRECT":
      return "下载地址不受信任";
    case "AGENT_SYNC_FAILED":
    default:
      return "同步失败，请稍后重试";
  }
}
