#!/usr/bin/env bash
# Native Linux systemd installations only. Keep root orchestration separate from
# unprivileged downloads, npm lifecycle scripts, SQLite and health checks.
set -Eeuo pipefail
umask 077
fail() { printf 'Farhelm: %s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'HELP'
Usage: sudo farhelm-upgrade [--ref TAG_OR_BRANCH | --source DIRECTORY]
                            [--agent-binary FILE] [--token-file FILE] [--skip-backup] [--no-web-upgrade]
       sudo farhelm-upgrade --rollback
       farhelm-upgrade --from-web-request  (systemd only)
Default ref: main. Only use trusted source and Agent releases.
--skip-backup discards the rescue snapshot AFTER success, disabling manual rollback.
--rollback restores the previous Server and data, losing changes since the upgrade.
HELP
}
source_dir="" ref="" token_file="" agent_binary="" rollback=0 skip=0
web=0 disable_web=0
for arg in "$@"; do
  if [[ $arg == --from-web-request && $# != 1 ]]; then fail "--from-web-request must be used alone"; fi
done
while (($#)); do
  case "$1" in
    --help|-h) usage; exit 0;;
    --rollback) rollback=1; shift;;
    --from-web-request) web=1; shift;;
    --no-web-upgrade) disable_web=1; shift;;
    --skip-backup) skip=1; shift;;
    --ref|--source|--token-file|--agent-binary)
      [[ -n ${2:-} && $2 != -* ]] || fail "Missing value for $1"
      case "$1" in
        --ref) ref=$2;; --source) source_dir=$2;;
        --token-file) token_file=$2;; --agent-binary) agent_binary=$2;;
      esac
      shift 2;;
    *) fail "Unknown option: $1";;
  esac
done
if ((rollback)) && [[ -n $source_dir$ref$token_file$agent_binary || $skip == 1 || $disable_web == 1 ]]; then fail "--rollback must be used alone"; fi
[[ -z $source_dir || -z $ref$token_file ]] || fail "--source conflicts with --ref and --token-file"
ref=${ref:-main}
[[ $ref =~ ^[a-zA-Z0-9_][a-zA-Z0-9._/-]*$ && $ref != *..* ]] || fail "Invalid --ref"
[[ -z $source_dir || -d $source_dir ]] || fail "Invalid --source directory"
[[ -z $token_file || -f $token_file ]] || fail "Invalid --token-file"
[[ -z $agent_binary || -f $agent_binary ]] || fail "Invalid --agent-binary"
[[ $(uname -s) == Linux && -d /run/systemd/system ]] || fail "Linux with systemd is required"
((EUID == 0)) || fail "Run with sudo"
prefix=/opt/farhelm
data=/var/lib/farhelm
config=/etc/farhelm/server.env
command_path=/usr/local/bin/farhelm-upgrade
current=$prefix/current
previous=$prefix/previous
metadata=$prefix/rollback.json
runtime=$prefix/runtime
agent=$prefix/agent/farhelm-agent
helpers=$prefix
if [[ $0 != "$command_path" && -f $(dirname -- "$0")/upgrade-backup.mjs ]]; then
  helpers=$(dirname -- "$0")
fi
helper=$helpers/upgrade-backup.mjs
web_helper=$helpers/upgrade-web.mjs
locked=1
exec 9>/run/lock/farhelm-install.lock
flock -n 9 || locked=0
((locked || web)) || fail "Another Farhelm install or upgrade is running"
[[ $(id -u farhelm) != 0 ]] || fail "farhelm must be unprivileged"
[[ -d $prefix ]] || fail "A native Farhelm installation is required"
work=$(mktemp -d "$prefix/.upgrade.XXXXXXXX")
chmod 711 "$work"
build=$work/build
node=$runtime/bin/node
state=preparing
name="" digest="" replace_runtime=0
request_id="" requested_at="" target="" version="" backup_dir=""
web_error="无法验证网页升级请求"
as_farhelm() {
  runuser -u farhelm -- env -i HOME="$work" PATH=/usr/bin:/bin FLEET_DATA_DIR="$data" "$@" 9>&-
}
web_status() {
  ((web)) || return 0
  as_farhelm "$node" "$web_helper" status "$1" "$request_id" "$version" "$target" "$requested_at" "$backup_dir" "${2:-}"
}
installed_version() {
  as_farhelm "$node" -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).version' "$1/apps/server/package.json"
}
snapshot() {
  as_farhelm "$node" "$backup_helper" "$1" "$data" "$name" "$digest"
}
entry_digest() {
  as_farhelm "$node" -e '
    const { readFileSync } = require("node:fs");
    const hash = require("node:crypto").createHash("sha256");
    for (const file of ["apps/server/package.json", "apps/server/dist/index.js",
      "apps/web/dist/index.html", "deploy/server/bootstrap.mjs", "deploy/server/healthcheck.mjs"]) {
      const bytes = readFileSync(process.argv[1] + "/" + file);
      hash.update(String(bytes.length) + ":").update(bytes);
    }
    console.log(hash.digest("hex"));
  ' "$1"
}
healthy() {
  # One deadline for the entire retry loop, including hanging requests.
  # shellcheck disable=SC2016
  as_farhelm timeout 30 bash -c '
    until "$1" "$2"; do sleep 1; done
  ' _ "$node" "$current/deploy/server/healthcheck.mjs" &&
    systemctl is-active --quiet farhelm.service
}
start_server() {
  systemctl reset-failed farhelm.service >/dev/null 2>&1 || true
  systemctl start farhelm.service && healthy
}
restore_server() {
  printf 'Restoring Server and offline snapshot %s...\n' "$name" >&2
  systemctl stop farhelm.service || return 1
  snapshot restore || return 1
  mv "$current" "$work/rejected" || return 1
  mv "$previous" "$current" || return 1
  if ((replace_runtime)); then
    mv "$runtime" "$work/rejected-runtime" || return 1
    mv "$prefix/runtime.previous" "$runtime" || return 1
  fi
  rm -f "$metadata" || return 1
  start_server || return 1
  snapshot prune || printf 'Warning: could not prune older backups.\n' >&2
  printf 'Previous Server and data restored and healthy. Backup: %s/backups/%s\n' "$data" "$name"
}
restart_agent() {
  systemctl reset-failed farhelm-agent.service >/dev/null 2>&1 || true
  systemctl restart farhelm-agent.service && sleep 2 && systemctl is-active --quiet farhelm-agent.service
}
resume_original() {
  # A failed backup or rename cannot have run the new program. Reverse only
  # moves that completed and preserve the last successful rollback pair.
  if [[ -d $prefix/runtime.previous && $replace_runtime == 1 ]]; then
    if [[ ! -d $work/runtime ]]; then mv "$runtime" "$work/runtime" || return 1; fi
    if [[ ! -d $runtime ]]; then mv "$prefix/runtime.previous" "$runtime" || return 1; fi
  fi
  node=$runtime/bin/node
  if [[ ! -d $build && -d $current ]]; then mv "$current" "$build" || return 1; fi
  if [[ ! -d $current ]]; then mv "$previous" "$current" || return 1; fi
  if [[ -d $work/older ]]; then mv "$work/older" "$previous" || return 1; fi
  if [[ -d $work/older-runtime ]]; then mv "$work/older-runtime" "$prefix/runtime.previous" || return 1; fi
  start_server
}
cleanup() {
  local result=$?
  trap - EXIT
  trap '' INT TERM HUP
  set +e
  local recovered=0 outcome=failed
  case $state in
    stopped) resume_original || recovered=1;;
    candidate)
      if restore_server; then outcome=rolled_back; web_error="新版启动或健康检查失败，已恢复原版本和数据"
      else recovered=1; fi;;
    restoring) recovered=1;;
    agent)
      printf 'Agent failed. Restoring previous binary. See journalctl -u farhelm-agent\n' >&2
      mv -f "$agent.previous" "$agent" && restart_agent || recovered=1;;
  esac
  if ((web)); then
    if ((recovered)); then web_error="自动恢复未完成，请检查服务日志和离线备份"; fi
    if ((result == 0)); then outcome=succeeded; web_error=""; fi
    if ! web_status "$outcome" "$web_error"; then
      printf 'Cannot persist final upgrade status.\n' >&2
      result=1
    fi
  fi
  if ((result != 0)); then printf 'Operation failed. Check journalctl -u farhelm\n' >&2; fi
  if ((recovered)); then
    printf 'Recovery incomplete. Inspect %s and %s/backups/%s before retrying.\n' "$work" "$data" "$name" >&2
    exit 1
  fi
  rm -rf -- "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
if ((web)); then
  unset GH_TOKEN GITHUB_TOKEN
  # Atomically detach the name before any parsing, lock/config rejection or
  # network access. Only the service UID touches paths under the data directory.
  # The shell owns the 0600 snapshot. The parser receives just its stdin.
  as_farhelm "$node" "$web_helper" take > "$work/request.json" || fail "Unsafe or unreadable upgrade request"
  version=$(installed_version "$current")
  record=$(as_farhelm "$node" "$web_helper" validate "$version" < "$work/request.json")
  read -r request_id target requested_at reason <<< "$record"
  [[ $request_id =~ ^[a-zA-Z0-9-]{8,64}$ && $requested_at =~ ^[0-9]{1,16}$ ]] || fail "Invalid request"
  if ((!locked)); then web_error="另一个安装或升级正在进行"; fail "Install lock busy"; fi
  if [[ ! -f $config || $(sed -n 's/^[[:space:]]*FLEET_WEB_UPGRADE_ENABLED[[:space:]]*=//p' "$config" | tail -1) != 1 ]]; then
    web_error="网页升级已禁用"; fail "Web upgrade disabled"
  fi
  case $reason in
    expired) web_error="请求已过期或时间戳无效"; fail "Expired request";;
    older) web_error="目标版本必须高于当前版本"; fail "Release is not newer";;
    ok) ;;
    *) fail "Invalid web request";;
  esac
  [[ $target =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Invalid release tag"
  web_status validating
fi
[[ -f $prefix/installed && -f $prefix/installer-owned && -f $config && -d $current && -f $helper ]] || fail "A completed native Farhelm installation is required"
# Do not accidentally protect a stale database after a custom data relocation.
if grep -Eq '^[[:space:]]*FLEET_DATA_DIR=' "$config"; then
  configured=$(sed -n 's/^[[:space:]]*FLEET_DATA_DIR=//p' "$config" | tail -1)
  [[ $configured == "$data" || $configured == "\"$data\"" || $configured == "'$data'" ]] || fail "Unsupported FLEET_DATA_DIR. Expected $data"
fi
case $(uname -m) in
  x86_64) arch=x64; machine=x86_64;;
  aarch64|arm64) arch=arm64; machine=aarch64;;
  *) fail "Unsupported architecture";;
esac
backup_helper=$work/backup.mjs
install -m 644 "$helper" "$backup_helper"
if ((rollback)); then
  [[ -d $previous && -f $metadata ]] || fail "No previous Server and backup available"
  record=$(as_farhelm "$node" -e '
    const meta = JSON.parse(require("node:fs").readFileSync(0));
    console.log(meta.previous_backup_dir, meta.manifest_sha256, Number(meta.replace_runtime), meta.previous_entry_sha256);
  ' < "$metadata")
  read -r path digest replace_runtime expected <<< "$record"
  name=${path##*/}
  [[ $path == "$data/backups/$name" && $digest =~ ^[a-f0-9]{64}$ && $replace_runtime =~ ^[01]$ ]] || fail "Invalid rollback metadata"
  if ((replace_runtime)); then [[ -x $prefix/runtime.previous/bin/node ]] || fail "Missing previous runtime"; fi
  [[ $expected =~ ^[a-f0-9]{64}$ && $(entry_digest "$previous") == "$expected" ]] || fail "Previous Server integrity check failed"
  snapshot verify
  state=restoring
  restore_server
  state=complete
  exit 0
fi

fetch() {
  as_farhelm curl -q --fail --silent --show-error --location --retry 3 --connect-timeout 20 --max-time 600 --proto '=https' --proto-redir '=https' "$@"
}
install -m 755 "$0" "$work/updater"
install -m 644 "$web_helper" "$helpers/upgrade-units.sh" "$work/"
if ((web)); then
  web_error="无法确认目标是官方最新正式版，请稍后重新检查"
  # Do not trust the API cache, the request, redirect targets or a local ref.
  for endpoint in "tags/$target" latest; do
    as_farhelm curl -q --fail --silent --show-error --proto '=https' --max-time 10 --max-filesize 2097152 \
      -H 'Accept: application/vnd.github+json' -A farhelm-server \
      "https://api.github.com/repos/rgsix/farhelm/releases/$endpoint" |
      as_farhelm "$node" "$web_helper" release "$target" || fail "Official release verification failed"
  done
  ref=refs/tags/$target
  web_error="下载或解压正式版失败"
  web_status downloading
fi
install -d -m 700 -o farhelm "$build"
auth=${GH_TOKEN:-${GITHUB_TOKEN:-}}
unset GH_TOKEN GITHUB_TOKEN
if [[ -z $source_dir ]]; then
  if [[ -n $token_file ]]; then auth=$(cat "$token_file"); fi
  [[ -z $auth || $auth =~ ^[a-zA-Z0-9_]+$ ]] || fail "Invalid GitHub token format"
  printf 'Downloading Farhelm (%s)...\n' "$ref"
  if [[ -n $auth ]]; then printf 'header = "Authorization: Bearer %s"\n' "$auth"; fi |
    fetch --config - "https://api.github.com/repos/rgsix/farhelm/tarball/$ref" > "$work/source.tar.gz"
  install -d -m 700 -o farhelm "$work/source"
  as_farhelm tar -xzf - --strip-components=1 -C "$work/source" < "$work/source.tar.gz"
  source_dir=$work/source
fi
unset auth
inputs=(apps/server apps/web lib deploy/server/bootstrap.mjs deploy/server/healthcheck.mjs scripts/backup.py)
for item in contracts/v1 skills/farhelm-api deploy/server/enroll-local.mjs; do
  if [[ -e $source_dir/$item ]]; then inputs+=("$item"); fi
done
# Local source may be under /root. Only unpack/build as the service user.
if [[ $source_dir == "$work/source" ]]; then
  reader=(runuser -u farhelm -- tar)
else
  reader=(tar)
fi
"${reader[@]}" -C "$source_dir" --exclude=node_modules --exclude=dist --exclude=__pycache__ --exclude=.DS_Store --exclude='.env*' -cf - "${inputs[@]}" |
  as_farhelm tar -C "$build" -xf -
# Older Server releases may predate the updater. Keep the trusted entry point
# and its matching helper available in the release as well.
as_farhelm install -m 755 "$work/updater" "$build/deploy/server/upgrade.sh"
as_farhelm install -m 644 "$backup_helper" "$build/deploy/server/upgrade-backup.mjs"
as_farhelm install -m 644 "$work/upgrade-web.mjs" "$work/upgrade-units.sh" "$build/deploy/server/"
node_version=24.21.0
runtime_ok() {
  as_farhelm "$1/bin/node" -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (major !== 24 || minor < 21 || typeof require("node:sqlite").backup !== "function") process.exit(1);
  ' && [[ -x $1/bin/npm ]]
}
if ! runtime_ok "$runtime"; then
  archive=node-v$node_version-linux-$arch.tar.xz
  url=https://nodejs.org/dist/v$node_version
  fetch "$url/$archive" > "$work/$archive"
  fetch "$url/SHASUMS256.txt" | awk -v f="$archive" '$2 == f {print $1 "  " f}' > "$work/checksum"
  (cd "$work"; sha256sum -c checksum)
  install -d -m 700 -o farhelm "$work/runtime"
  as_farhelm tar -xJf - --strip-components=1 -C "$work/runtime" < "$work/$archive"
  chown -hR root:root "$work/runtime"
  chmod -R a+rX,go-w "$work/runtime"
  runtime_ok "$work/runtime" || fail "Node.js runtime check failed"
  replace_runtime=1
  node=$work/runtime/bin/node
fi

if [[ -f $agent && ! -L $agent && $(systemctl show farhelm-agent.service -p ExecStart --value) == *"path=$agent "* ]]; then
  candidates=("$agent_binary")
  if [[ -z $agent_binary && $source_dir != "$work/source" ]]; then
    candidates=("$source_dir/farhelm-agent-linux-$machine" "$source_dir/.dev/agent-dist/farhelm-agent-linux-$machine" "$source_dir/agent/target/release/farhelm-agent")
  fi
  for file in "${candidates[@]}"; do
    [[ -f $file && ! -L $file ]] || continue
    install -m 755 -o root -g root "$file" "$work/agent"
    if as_farhelm "$node" -e '
      const fs = require("node:fs"), bytes = Buffer.alloc(64);
      if (fs.readSync(fs.openSync(process.argv[1], "r"), bytes) !== 64 ||
          bytes.subarray(0, 6).toString("hex") !== "7f454c460201" ||
          bytes.readUInt16LE(18) !== (process.argv[2] === "aarch64" ? 183 : 62)) process.exit(1);
    ' "$work/agent" "$machine"; then break; fi
    rm -f "$work/agent"
  done
  [[ -z $agent_binary || -f $work/agent ]] || fail "Invalid --agent-binary for Linux $machine"
elif [[ -n $agent_binary ]]; then
  fail "--agent-binary requires an existing --manage-local Agent"
fi

if ((web)); then
  web_error="下载包版本与正式版标签不一致"
  [[ v$(installed_version "$build") == "$target" ]] || fail "Release version mismatch"
  web_status building
  web_error="构建新版失败，原服务保持运行"
fi
printf 'Building Server and Web as farhelm...\n'
# shellcheck disable=SC2016
as_farhelm env PATH="${node%/*}:/usr/bin:/bin" HOME="$build" npm_config_cache="$build/.npm-cache" bash -c '
  set -e
  cd "$1"
  npm --prefix apps/server ci --ignore-scripts --omit=optional --no-audit --no-fund
  npm --prefix apps/web ci --no-audit --no-fund
  npm --prefix apps/server run build
  npm --prefix apps/web run build
  npm --prefix apps/server prune --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund
  test -f apps/server/dist/index.js && test -f apps/web/dist/index.html || exit 1
  node --check deploy/server/bootstrap.mjs
  node --check deploy/server/healthcheck.mjs
  rm -rf apps/web/node_modules .npm-cache .npm
' _ "$build"
chown -hR root:root "$build"
chmod -R a+rX,go-w "$build"
if ((web)); then
  [[ v$(installed_version "$build") == "$target" && $(installed_version "$current") == "$version" ]] || fail "Version changed during build"
else
  version=$(installed_version "$current")
fi
[[ $version =~ ^[a-zA-Z0-9.+_-]+$ ]] || fail "Invalid installed version"
previous_digest=$(entry_digest "$current")
[[ $previous_digest =~ ^[a-f0-9]{64}$ ]] || fail "Cannot verify the previous Server"
if ((skip)); then printf 'Temporary backup only. Manual rollback will be unavailable.\n' >&2; fi
name=pre-upgrade-$(date -u +%Y%m%dT%H%M%SZ)-${work##*.}
web_error="停服或离线备份失败"
web_status backing_up
printf 'Stopping Server for offline backup %s...\n' "$name"
state=stopped
systemctl stop farhelm.service
digest=$(snapshot save < "$config")
[[ $digest =~ ^[0-9a-f]{64}$ ]] || fail "Backup failed"
backup_dir=$name
web_error="切换版本或重启服务失败"
web_status restarting
if ((!web)); then bash "$work/upgrade-units.sh" configure "$disable_web"; fi
printf '{"previous_backup_dir":"%s/backups/%s","previous_version":"%s","upgraded_at":"%s","manifest_sha256":"%s","replace_runtime":%s,"previous_entry_sha256":"%s"}\n' \
  "$data" "$name" "$version" "$(date -u +%FT%TZ)" "$digest" "$replace_runtime" "$previous_digest" > "$work/rollback.json"
if [[ -d $previous ]]; then mv "$previous" "$work/older"; fi
if [[ -d $prefix/runtime.previous ]]; then mv "$prefix/runtime.previous" "$work/older-runtime"; fi
mv "$current" "$previous"
mv "$build" "$current"
if ((replace_runtime)); then
  mv "$runtime" "$prefix/runtime.previous"
  mv "$work/runtime" "$runtime"
  node=$runtime/bin/node
fi
mv -f "$work/rollback.json" "$metadata"
state=candidate
start_server || fail "New Server failed to start or pass health checks. Rolling back."
state=complete
if ((!web)); then
  # Only an explicit CLI upgrade may replace the root entry point and units.
  [[ -d /usr/local/bin ]] || install -d -m 755 /usr/local/bin
  mv -f "$backup_helper" "$prefix/upgrade-backup.mjs"
  backup_helper=$prefix/upgrade-backup.mjs
  mv -f "$work/upgrade-web.mjs" "$work/upgrade-units.sh" "$prefix/"
  install -m 755 -o root -g root "$work/updater" "$command_path.new"
  mv -f "$command_path.new" "$command_path"
  bash "$prefix/upgrade-units.sh" activate
fi
if ((skip)); then
  rm -f "$metadata"
  snapshot discard
else
  snapshot prune || printf 'Warning: could not prune older backups.\n' >&2
  printf 'Server healthy. Previous version: %s. Backup: %s/backups/%s\n' "$version" "$data" "$name"
fi
if [[ -f $work/agent ]]; then
  exec 8>/run/lock/farhelm-agent-install.lock
  flock -n 8 || fail "Another Agent installation is running. Server upgraded."
  install -o root -g root -m 755 "$agent" "$work/agent.previous"
  mv -f "$work/agent.previous" "$agent.previous"
  state=agent
  mv -f "$work/agent" "$agent"
  restart_agent || fail "Server upgraded, Agent startup failed"
  state=complete
  seed=$current/apps/server/resources/seed-agent-release.mjs
  if [[ -f $seed ]]; then
    as_farhelm "$node" "$seed" "$agent" "$machine" 8>&- || true
  fi
  printf 'Server and local Agent upgraded and running.\n'
else
  printf 'Server 已升级，如需同步更新 Agent 可在网页「Agent 升级」推送或下次升级传 --agent-binary\n'
fi
