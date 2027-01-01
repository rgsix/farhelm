import { ApiError } from "./api/client";
import {
  resilientShellCommand,
  safeAbsolutePath,
  shellQuote,
} from "./config-command";

export type SwapEntry = {
  filename: string;
  kind: "file" | "partition";
  size_bytes: number;
  used_bytes: number;
  priority: number;
};
export type HostConfigResponse = {
  v: 1;
  hostname: { current: string; static_name: string | null };
  time: {
    server_time_ms: number;
    timezone: string | null;
    utc_offset_seconds: number;
    ntp_synchronized: boolean | null;
    ntp_enabled: boolean | null;
    ntp_service: "systemd-timesyncd" | "chrony" | "ntpd" | null;
    ntp_servers: string[];
  };
  swap: {
    total_bytes: number;
    free_bytes: number;
    used_bytes: number;
    swappiness: number | null;
    root_available_bytes: number | null;
    entries: SwapEntry[];
  };
};
const errors: Record<string, string> = {
  HOST_CONFIG_AGENT_REQUIRED:
    "纯 SSH 设备仅显示已有快照。接入 Agent 后可查看完整 NTP 和 Swap 明细，仍可生成配置命令。",
  AGENT_OFFLINE: "Agent 离线，请在重新连接后刷新。",
  HOST_CONFIG_AGENT_UPDATE_REQUIRED:
    "当前 Agent 版本较旧。升级 Agent 后可查看完整 NTP 和 Swap 明细，仍可生成配置命令。",
  HOST_CONFIG_BUSY: "主机配置正在采集，请稍后刷新。",
  HOST_CONFIG_TIMEOUT: "读取主机配置超时，请稍后重试。",
  INVALID_HOST_CONFIG_DATA: "主机配置数据异常，请检查 Agent 版本。",
};
export function hostConfigError(e: unknown) {
  if (e instanceof ApiError && e.code && Object.hasOwn(errors, e.code))
    return errors[e.code];
  return e instanceof Error ? e.message : "读取主机配置失败，请刷新重试。";
}

export const timezones = [
  "Asia/Shanghai",
  "UTC",
  "Asia/Hong_Kong",
  "Asia/Tokyo",
  "Asia/Singapore",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
];
export function hostnameCommand(name: string) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name))
    throw new Error("请输入 1–63 位小写字母、数字或连字符，两端不能是连字符。");
  return `sudo hostnamectl set-hostname -- ${shellQuote(name)} && hostnamectl --static`;
}
export function timezoneCommand(zone: string) {
  if (
    !/^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/.test(zone) ||
    zone.includes("..")
  )
    throw new Error("请输入合法的时区名称，如 Asia/Shanghai。");
  return `sudo timedatectl set-timezone -- ${shellQuote(zone)} && timedatectl status`;
}
export const syncCommand =
  "sudo timedatectl set-ntp true && (command -v chronyc >/dev/null 2>&1 && sudo chronyc -a makestep || sudo systemctl restart systemd-timesyncd) && timedatectl status";

export type SwapOptions = {
  path: string;
  size: number;
  unit: "MB" | "GB";
  persist: boolean;
  swappiness?: number;
};
export function swapMegabytes({ size, unit }: SwapOptions) {
  const mb = unit === "GB" ? size * 1024 : size;
  if (
    !["MB", "GB"].includes(unit) ||
    !Number.isInteger(size) ||
    mb < 256 ||
    mb > 65536
  )
    throw new Error("Swap 大小必须为整数，范围 256 MB 至 64 GB。");
  return mb;
}

// Run in one shell so a failed guard aborts the remaining privileged steps.
// Only replace an active swap file in a root-controlled directory, never an unrelated file.
function swapScript(path: string, steps: string[]) {
  if (!safeAbsolutePath(path))
    throw new Error("请使用安全的绝对文件路径，不能包含 .. 或特殊字符。");
  const script = [
    "p=$1",
    'd=$(dirname -- "$p")',
    'test "$(realpath -m -- "$p")" = "$p"',
    'while [ "$d" != / ]; do test "$(stat -c %u -- "$d")" = 0; mode=$(stat -c %a -- "$d"); test "$((0$mode & 022))" -eq 0; d=$(dirname -- "$d"); done',
    'test ! -L "$p"',
    'active() { test -f "$p" && test "$(stat -c %h -- "$p")" = 1 && awk -v p="$p" \'$1==p && $2=="file"{found=1} END{exit !found}\' /proc/swaps; }',
    "umask 077",
    ...steps,
    "swapon --show && free -h",
  ].join("; ");
  return resilientShellCommand(true, script, [path]);
}
function fstab(enable: boolean) {
  return [
    "test -f /etc/fstab && test ! -L /etc/fstab || exit 1",
    'bak="/etc/fstab.bak.$(date +%Y%m%d%H%M%S)"',
    'test ! -e "$bak" && test ! -L "$bak" || exit 1',
    'cp -p /etc/fstab "$bak"',
    "f=$(mktemp /etc/.fstab.XXXXXX)",
    "trap 'rm -f -- \"$f\"' EXIT",
    'cp -p /etc/fstab "$f"',
    'awk -v p="$p" \'$1!=p || $3!="swap"\' /etc/fstab > "$f"',
    ...(enable ? ['printf "%s none swap sw 0 0\\n" "$p" >> "$f"'] : []),
    'mv -fT -- "$f" /etc/fstab',
    "trap - EXIT",
  ];
}
export function swapCommand(options: SwapOptions) {
  const mb = swapMegabytes(options);
  const value = options.swappiness;
  if (
    value !== undefined &&
    (!Number.isInteger(value) || value < 0 || value > 100)
  )
    throw new Error("vm.swappiness 必须为 0–100 的整数。");
  return swapScript(options.path, [
    'avail=$(df -Pk -- "$(dirname -- "$p")" | awk \'NR==2{print $4}\')',
    `test "$avail" -ge ${mb * 1024} || { echo "Insufficient disk space" >&2; exit 1; }`,
    'if [ -e "$p" ]; then active || { echo "Not an active swap file" >&2; exit 1; }; swapoff -- "$p"; fi',
    't=$(mktemp -- "$p.XXXXXX")',
    "trap 'rm -f -- \"$t\"' EXIT",
    `fallocate -l ${mb}M "$t" || dd if=/dev/zero of="$t" bs=1M count=${mb}`,
    'chmod 600 "$t"',
    'mkswap "$t"',
    'mv -fT -- "$t" "$p"',
    "trap - EXIT",
    'swapon -- "$p"',
    ...(options.persist ? fstab(true) : []),
    ...(value === undefined
      ? []
      : [
          "s=/etc/sysctl.d/99-farhelm-swap.conf",
          'test ! -L "$s"',
          "t=$(mktemp /etc/sysctl.d/.farhelm.XXXXXX)",
          "trap 'rm -f -- \"$t\"' EXIT",
          `printf "%s\\n" "vm.swappiness=${value}" > "$t"`,
          'chmod 0644 "$t"',
          'mv -fT -- "$t" "$s"',
          "trap - EXIT",
          'sysctl -p "$s"',
        ]),
  ]);
}
export function removeSwapCommand(entry: SwapEntry) {
  if (entry.kind !== "file")
    throw new Error("仅可移除 Swap 文件，禁止删除分区。");
  return swapScript(entry.filename, [
    "active || exit 1",
    'swapoff -- "$p"',
    ...fstab(false),
    'rm -f -- "$p"',
  ]);
}
