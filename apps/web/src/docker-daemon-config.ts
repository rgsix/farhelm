import { safeAbsolutePath, shellQuote } from "./config-command";

export type DockerDaemonConfig = {
  v: 1;
  device_id: string;
  path: string;
  exists: boolean;
  readable: boolean;
  content: string | null;
  valid_json: boolean | null;
  size_bytes: number | null;
  masked: boolean;
  error: string | null;
};
export type ApplyMode = "reload" | "restart" | "write-only";
export type DaemonObject = Record<string, unknown>;
export const maskedWarning =
  "检测到配置文件包含已脱敏的凭据或敏感字段，为避免将真实凭据覆盖为 ******，已锁定直接覆盖。请在网页终端手动编辑该文件。";
const rootPath = "/etc/docker/daemon.json";
const encoder = new TextEncoder();
const limit = 64 * 1024;
function object(value: unknown): value is DaemonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function checkSize(text: string) {
  if (encoder.encode(text).length > limit)
    throw new Error("JSON 内容不能超过 64 KiB（UTF-8）。");
}
export function parseDaemon(text: string): DaemonObject {
  checkSize(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (_key, value) => {
      if (
        typeof value === "number" &&
        (!Number.isFinite(value) ||
          (Number.isInteger(value) && !Number.isSafeInteger(value)))
      )
        throw new RangeError();
      return value;
    });
  } catch (e) {
    throw new Error(
      e instanceof RangeError
        ? "JSON 嵌套过深或数字超出安全范围，请在终端手动编辑。"
        : "JSON 语法错误，请检查引号、逗号和括号。",
    );
  }
  if (!object(parsed))
    throw new Error("配置必须是 JSON 对象，不能为数组或空值。");
  return parsed;
}
export function daemonLock(config: DockerDaemonConfig) {
  if (config.masked !== false) return maskedWarning;
  if (
    config.error !== null ||
    config.readable !== true ||
    typeof config.exists !== "boolean" ||
    (!config.exists && config.content !== null)
  )
    return "无法读取现有配置，已锁定覆盖。请在终端排查。";
  if (
    !safeAbsolutePath(config.path) ||
    !config.path.endsWith("/docker/daemon.json")
  )
    return "配置文件路径不安全，请在终端手动排查。";
  if (config.exists) {
    if (config.valid_json !== true || typeof config.content !== "string")
      return "现有文件不是有效的 JSON 配置，已锁定覆盖。请在终端手动修复。";
    try {
      parseDaemon(config.content);
    } catch (e) {
      return (e as Error).message;
    }
  }
  return "";
}
export function formatDaemon(data: DaemonObject) {
  return JSON.stringify(data, null, 2);
}
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  if (!object(a) || !object(b)) return false;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]))
  );
}
export function daemonChanges(before: DaemonObject, after: DaemonObject) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(
      (key) =>
        !Object.hasOwn(before, key) ||
        !Object.hasOwn(after, key) ||
        !equal(before[key], after[key]),
    )
    .map(
      (key) =>
        (!Object.hasOwn(before, key)
          ? "新增 "
          : !Object.hasOwn(after, key)
            ? "移除 "
            : "修改 ") + key,
    );
}
function validMirror(value: string) {
  if (!/^https?:\/\/[^/\s\\@?#]+(?:\/[^\s\\]*)?$/i.test(value)) return false;
  try {
    const url = new URL(value);
    return !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}
function validRegistry(value: string) {
  const match = /^([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?$/.exec(value);
  return (
    !!match &&
    match[1].length <= 253 &&
    match[1]
      .split(".")
      .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)) &&
    (!match[2] || (+match[2] > 0 && +match[2] <= 65535))
  );
}
export function validateDaemon(data: DaemonObject) {
  const mirrors = data["registry-mirrors"],
    registries = data["insecure-registries"],
    root = data["data-root"],
    opts = data["log-opts"];
  if (
    mirrors !== undefined &&
    (!Array.isArray(mirrors) ||
      !mirrors.every((v) => typeof v === "string" && validMirror(v)))
  )
    throw new Error("镜像加速地址须为 HTTP 或 HTTPS URL，且不能包含账号凭据。");
  if (
    registries !== undefined &&
    (!Array.isArray(registries) ||
      !registries.every((v) => typeof v === "string" && validRegistry(v)))
  )
    throw new Error("私有仓库须为 host 或 host:port，端口范围 1–65535。");
  if (
    root !== undefined &&
    (typeof root !== "string" || !safeAbsolutePath(root))
  )
    throw new Error("Docker 数据目录须为安全的绝对路径。");
  if (
    data["live-restore"] !== undefined &&
    typeof data["live-restore"] !== "boolean"
  )
    throw new Error("live-restore 必须为布尔值。");
  if (
    data["log-driver"] !== undefined &&
    typeof data["log-driver"] !== "string"
  )
    throw new Error("日志驱动必须为字符串。");
  if (opts !== undefined) {
    if (!object(opts)) throw new Error("log-opts 必须为 JSON 对象。");
    const size = opts["max-size"],
      count = opts["max-file"];
    if (
      size !== undefined &&
      (typeof size !== "string" || !/^(-1|[1-9][0-9]*[kmg]?)$/i.test(size))
    )
      throw new Error("max-size 须为大小字符串，如 10m。");
    if (
      count !== undefined &&
      (typeof count !== "string" || !/^[1-9][0-9]*$/.test(count))
    )
      throw new Error("max-file 须为正整数字符串。");
  }
  checkSize(formatDaemon(data));
}
export function quickFields(data: DaemonObject) {
  const list = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((v) => typeof v === "string").join("\n")
      : "";
  const str = (value: unknown) => (typeof value === "string" ? value : "");
  const opts = data["log-opts"];
  return {
    "registry-mirrors": list(data["registry-mirrors"]),
    "insecure-registries": list(data["insecure-registries"]),
    "data-root": str(data["data-root"]),
    "log-driver": str(data["log-driver"]),
    "max-size": object(opts) ? str(opts["max-size"]) : "",
    "max-file": object(opts) ? str(opts["max-file"]) : "",
    "live-restore": data["live-restore"] === true,
  };
}
export type QuickField = keyof ReturnType<typeof quickFields>;
export function patchDaemon(
  data: DaemonObject,
  key: QuickField,
  value: string | boolean,
) {
  const result = { ...data };
  if (key === "max-size" || key === "max-file") {
    const old = data["log-opts"];
    if (old !== undefined && !object(old))
      throw new Error("请先在源码中修正 log-opts。");
    const opts = { ...old };
    if (value) opts[key] = value;
    else delete opts[key];
    if (Object.keys(opts).length) result["log-opts"] = opts;
    else delete result["log-opts"];
  } else if (key === "registry-mirrors" || key === "insecure-registries") {
    const list = String(value)
      .split("\n")
      .map((v) => v.trim())
      .filter(Boolean);
    if (list.length) result[key] = list;
    else delete result[key];
  } else if (value === "") delete result[key];
  else result[key] = value;
  return result;
}
function base64(bytes: Uint8Array) {
  let raw = "";
  for (let i = 0; i < bytes.length; i += 8192)
    raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}
export function daemonCommand(
  config: DockerDaemonConfig,
  source: string,
  mode: ApplyMode,
) {
  const locked = daemonLock(config);
  if (locked) throw new Error(locked);
  if (!["reload", "restart", "write-only"].includes(mode))
    throw new Error("请选择有效的应用方式。");
  const data = parseDaemon(source);
  validateDaemon(data);
  if (!daemonChanges(parseDaemon(config.content ?? "{}"), data).length)
    throw new Error("配置没有实际变更。");
  const bytes = encoder.encode(formatDaemon(data));
  const root = config.path === rootPath;
  const sudo = root ? "sudo " : "";
  const systemctl = root ? "sudo systemctl" : "systemctl --user";
  const dir = config.path.slice(0, config.path.lastIndexOf("/"));
  // Keep the entire preview on a single line. Only validated paths and Base64 enter the shell.
  const steps = [
    "set -eu",
    `p=${shellQuote(config.path)}`,
    `d=${shellQuote(dir)}`,
    `test "$(${sudo}realpath -m -- "$p")" = "$p"`,
    `${sudo}mkdir -p -- "$d"`,
    `${sudo}test ! -L "$p"`,
    ...(config.exists
      ? [
          `${sudo}test -f "$p"`,
          `test "$(${sudo}stat -c %h -- "$p")" = 1`,
          'bak="$p.bak.$(date +%Y%m%d%H%M%S)"',
          `${sudo}test ! -e "$bak"`,
          `${sudo}test ! -L "$bak"`,
          `${sudo}cp -p -- "$p" "$bak"`,
        ]
      : [`${sudo}test ! -e "$p"`]),
    `tmp=$(${sudo}mktemp -- "$d/.daemon.json.XXXXXX")`,
    `trap '${sudo}rm -f -- "$tmp"' EXIT`,
    `printf '%s' '${base64(bytes)}' | base64 -d | ${sudo}tee "$tmp" >/dev/null`,
    `test "$(${sudo}stat -c %s -- "$tmp")" -eq ${bytes.length}`,
    `if command -v python3 >/dev/null 2>&1; then ${sudo}python3 -I -m json.tool "$tmp" >/dev/null; elif command -v jq >/dev/null 2>&1; then ${sudo}jq -e 'type == "object"' "$tmp" >/dev/null; fi`,
    `${sudo}chmod 0644 "$tmp"`,
    `${sudo}mv -fT -- "$tmp" "$p"`,
    "trap - EXIT",
    ...(mode === "write-only"
      ? []
      : [
          `${systemctl} ${mode} docker`,
          `${systemctl} is-active docker`,
          `${sudo}docker info`,
        ]),
  ];
  return "(" + steps.join("; ") + ")";
}
