import type { Device, User } from "./api/types";
import { hasPermission } from "./model";

export type ConfigCommand = {
  title: string;
  command: string;
  warning?: string;
};

export function canOpenTerminal(user: User | null, device: Device) {
  return (
    !device.revoked_at && hasPermission(user, "terminal.connect", device.id)
  );
}

export function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// Keep the job's errexit and EXIT traps separate from publishing its result.
const worker = [
  'trap "" HUP PIPE',
  "dir=$1",
  "shift",
  "code=0",
  'sh -eu -c "$@" || code=$?',
  'printf "%s\\n" "$code" > "$dir/exit.tmp"',
  'mv -- "$dir/exit.tmp" "$dir/exit.code"',
].join("; ");

const launcher = [
  "umask 077",
  "dir=$(mktemp -d /tmp/farhelm-config.XXXXXXXXXX)",
  'log="$dir/output.log"',
  ': > "$log"',
  "worker=$1",
  "shift",
  // Only setsid escapes the Agent's same-session cleanup. nohup covers HUP only.
  "if command -v setsid >/dev/null 2>&1; then run=setsid; else run=nohup; fi",
  '"$run" sh -eu -c "$worker" sh "$dir" "$@" </dev/null >>"$log" 2>&1 & pid=$!',
  'printf "配置日志目录：%s\\n" "$dir"',
  // One open descriptor keeps the read offset across polls, including partial lines.
  'exec 3<"$log"',
  'while [ ! -f "$dir/exit.code" ] && kill -0 "$pid" 2>/dev/null; do cat <&3; sleep 1; done',
  'wait "$pid" || { cat <&3; exit 1; }',
  "cat <&3",
  'read -r code < "$dir/exit.code"',
  'if [ "$code" -eq 0 ]; then rm -f -- "$log" "$dir/exit.code"; rmdir -- "$dir"; fi',
  'exit "$code"',
].join("; ");

export function resilientShellCommand(
  sudo: boolean,
  script: string,
  args: string[],
) {
  const words = [launcher, "sh", worker, script, "sh", ...args];
  if (words.some((word) => /[\p{Cc}\u2028\u2029]/u.test(word)))
    throw new Error("命令不能包含换行或控制字符。");
  return `${sudo ? "sudo " : ""}sh -eu -c ${words.map(shellQuote).join(" ")}`;
}

export function safeAbsolutePath(path: string) {
  return (
    /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(path) &&
    !path.includes("..") &&
    !path.split("/").includes(".") &&
    path.length < 4096
  );
}
