#!/usr/bin/env bash
# Linux + systemd installer. The platform runs as farhelm, never as root.
set -Eeuo pipefail
umask 077
fail() { printf 'Farhelm: %s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'EOF'
Usage: bash install.sh --upgrade [--ref TAG_OR_BRANCH | --source DIRECTORY] [--agent-binary FILE] [--token-file FILE] [--skip-backup] [--no-web-upgrade]
       bash install.sh --rollback
       bash install.sh [--host DOMAIN_OR_IP] [--web-port 8443] [--agent-port 8444] [--ssh-port 2222]
                       [--web-http] [--ssh-only-http] [--source DIRECTORY] [--ref main]
                       [--token-file FILE] [--manage-local] [--local-device-name NAME]
                       [--local-agent-user USER] [--local-stacks-dir DIR] [--agent-binary FILE]
                       [--local-agent-docker] [--no-web-upgrade]
--no-web-upgrade disables the systemd path watcher for web console upgrades.
--manage-local installs a separate non-root Agent. Incompatible with --ssh-only-http.
  --local-device-name NAME  Device label (default: short hostname or local-host)
  --local-agent-user USER   New system account (default: farhelm-agent)
  --local-stacks-dir DIR    New private absolute directory for Compose stacks
  --agent-binary FILE       Import a trusted native Linux Agent; install it locally
                            only when --manage-local is also given
  --local-agent-docker      Join the docker group if present. Rootful Docker
                            socket access grants effective host root privileges.
Downloads the source and a checksum-verified private Node.js runtime, builds both
server and web, and enables farhelm.service. Debian 12+/Ubuntu 22.04+ or a modern
glibc Linux with systemd, x86_64/ARM64. Existing completed installations are kept.
For private repositories, use an authenticated gh CLI, GH_TOKEN, or token file.
EOF
}
if [[ ${1:-} == --upgrade || ${1:-} == --rollback ]]; then
  updater=$(dirname -- "$0")/deploy/server/upgrade.sh
  if [[ ! -f $updater ]]; then updater=/usr/local/bin/farhelm-upgrade; fi
  [[ -f $updater ]] || fail "Run install.sh from a source tree containing deploy/server/upgrade.sh"
  if [[ $1 == --upgrade ]]; then shift; fi
  exec bash "$updater" "$@"
fi
public_host=""; web_port=8443; agent_port=8444; ssh_port=2222; source_dir=""; ref=main; token_file=""; device_access=agent-ssh; protocol=https
manage_local=0; local_options=0; local_docker=0; local_user=farhelm-agent; local_name=""; local_stacks=""; agent_binary=""
auto_sync=1
if [[ ${FLEET_AGENT_AUTO_SYNC:-} == 0 ]]; then auto_sync=0; fi
local_certs=/var/lib/farhelm-certs
web_upgrade=1
while (($#)); do
  case "$1" in
    --host|--web-port|--agent-port|--ssh-port|--source|--ref|--token-file)
      (($# >= 2)) || fail "Missing value for $1"
      case "$1" in
        --host) public_host=$2;; --web-port) web_port=$2;; --agent-port) agent_port=$2;; --ssh-port) ssh_port=$2;;
        --source) source_dir=$2;; --ref) ref=$2;; --token-file) token_file=$2;;
      esac; shift 2;;
    --no-web-upgrade) web_upgrade=0; shift;;
    --manage-local) manage_local=1; shift;;
    --local-agent-docker) local_options=1; local_docker=1; shift;;
    --local-device-name|--local-agent-user|--local-stacks-dir|--agent-binary)
      [[ -n ${2:-} && $2 != --* ]] || fail "Missing value for $1"
      if [[ $1 != --agent-binary ]]; then local_options=1; fi
      case "$1" in
        --local-device-name) local_name=$2;; --local-agent-user) local_user=$2;;
        --local-stacks-dir) local_stacks=$2;; --agent-binary) agent_binary=$2;;
      esac; shift 2;;
    --web-http) protocol=http; shift;;
    --ssh-only-http) device_access=ssh-only; protocol=http; shift;;
    --help|-h) usage; exit 0;;
    *) fail "Unknown option: $1";;
  esac
done
if ((manage_local)); then
  [[ $device_access != ssh-only ]] || fail "--manage-local conflicts with --ssh-only-http"
  [[ $local_user =~ ^[a-z_][a-z0-9_-]{0,31}$ && $local_user != root && $local_user != farhelm && $local_user != docker ]] || fail "--local-agent-user must be a separate non-root account (not farhelm or docker)"
  if [[ -z $local_name ]]; then local_name=$(hostname -s 2>/dev/null || true); local_name=${local_name:-local-host}; fi
  [[ $local_name =~ [^[:space:]] && $local_name != *[[:cntrl:]]* && ${#local_name} -le 128 ]] || fail "Invalid --local-device-name"
  if [[ -n $local_stacks ]]; then
    [[ $local_stacks == /* && $local_stacks != / && $local_stacks != *..* && $local_stacks != *[[:cntrl:]]* && $local_stacks != *//* && $local_stacks/ != */./* ]] || fail "Invalid --local-stacks-dir: use an absolute non-root path without .."
    local_stacks=${local_stacks%/}
    [[ $local_stacks/ != "$local_certs/"* && $local_certs/ != "$local_stacks/"* ]] || fail "--local-stacks-dir must not overlap $local_certs"
  fi
elif ((local_options)); then
  fail "Local Agent options require --manage-local"
fi
if [[ -n $agent_binary && $agent_binary != /* ]]; then agent_binary=$PWD/$agent_binary; fi
if ((!manage_local)) && [[ -n $agent_binary && ! -f $agent_binary ]]; then fail "Invalid --agent-binary"; fi
[[ $(uname -s) == Linux ]] || fail "The native installer needs Linux; use Docker Compose on other systems."
[[ $ref =~ ^[a-zA-Z0-9._/-]+$ && $ref != *..* ]] || fail "Invalid source ref"
[[ $web_port =~ ^[1-9][0-9]{0,4}$ && $ssh_port =~ ^[1-9][0-9]{0,4}$ && $agent_port =~ ^[1-9][0-9]{0,4}$ ]] || fail "Invalid port"
((web_port <= 65535 && agent_port <= 65535 && ssh_port <= 65535 && agent_port != web_port && agent_port != ssh_port && agent_port != 8080 && web_port != ssh_port && web_port != 8080 && ssh_port != 8080)) || fail "Ports must differ and cannot use the internal ACME port 8080"
[[ -z $public_host || $public_host =~ ^[a-zA-Z0-9.:-]+$ ]] || fail "Use an ASCII domain or IP, without scheme, port or path"
if [[ -n $source_dir ]]; then source_dir=$(cd "$source_dir" && pwd -P); fi
if [[ -n $token_file ]]; then token_file=$(cd "$(dirname "$token_file")" && pwd -P)/$(basename "$token_file"); fi
# Obtain authentication before sudo, since the user's gh session is not root's.
auth=${GH_TOKEN:-${GITHUB_TOKEN:-}}
if [[ -z $auth && -z $token_file && -z $source_dir ]] && command -v gh >/dev/null; then auth=$(gh auth token 2>/dev/null || true); fi
if ((EUID != 0)); then
  command -v sudo >/dev/null || fail "Run with root or install sudo"
  private_token=$(mktemp)
  trap 'rm -f "$private_token"' EXIT
  if [[ -n $token_file ]]; then cat "$token_file" > "$private_token"; else printf '%s' "$auth" > "$private_token"; fi
  args=(--host "$public_host" --web-port "$web_port" --agent-port "$agent_port" --ssh-port "$ssh_port" --ref "$ref" --token-file "$private_token")
  [[ -z $source_dir ]] || args+=(--source "$source_dir")
  [[ $protocol == https ]] || args+=(--web-http)
  [[ $device_access != ssh-only ]] || args+=(--ssh-only-http)
  ((web_upgrade)) || args+=(--no-web-upgrade)
  [[ -z $agent_binary ]] || args+=(--agent-binary "$agent_binary")
  if ((manage_local)); then
    args+=(--manage-local --local-device-name "$local_name" --local-agent-user "$local_user")
    [[ -z $local_stacks ]] || args+=(--local-stacks-dir "$local_stacks")
    ((local_docker == 0)) || args+=(--local-agent-docker)
  fi
  sudo FLEET_AGENT_AUTO_SYNC="$auto_sync" bash "$0" "${args[@]}"
  exit $?
fi
[[ -d /run/systemd/system ]] || fail "A running systemd is required; use Docker Compose for containers."
command -v systemctl >/dev/null || fail "systemctl is required"
if ! command -v curl >/dev/null || ! command -v xz >/dev/null || ! command -v runuser >/dev/null || ! command -v flock >/dev/null || ! command -v useradd >/dev/null; then
  if command -v apt-get >/dev/null; then
    apt-get update
    apt-get install -y --no-install-recommends ca-certificates curl xz-utils tar util-linux passwd
  elif command -v dnf >/dev/null; then
    dnf install -y ca-certificates curl xz tar util-linux shadow-utils
  else fail "Install ca-certificates, curl, xz, tar, coreutils, util-linux and shadow-utils first"; fi
fi
exec 9>/run/lock/farhelm-install.lock
flock -n 9 || fail "Another Farhelm installer is running"
prefix=/opt/farhelm; data=/var/lib/farhelm; config=/etc/farhelm/server.env
seed_agent_release() {
  local helper=$prefix/current/apps/server/resources/seed-agent-release.mjs
  [[ -f $helper ]] || return 0
  runuser -u farhelm -- env -i PATH=/usr/bin:/bin FLEET_DATA_DIR="$data" \
    "$prefix/runtime/bin/node" "$helper" "$1" "$2" 8>&- 9>&- || true
}
import_agent_binary() (
  # An explicit input may be under /root. Give farhelm only a read-only
  # executable copy; let the service account handle all data-directory writes.
  local stage machine
  machine=$(uname -m)
  if [[ $machine == arm64 ]]; then machine=aarch64; fi
  stage=$(mktemp -d "$prefix/.agent-import.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  install -o root -g root -m 755 "$agent_binary" "$stage/agent"
  chmod 711 "$stage"
  seed_agent_release "$stage/agent" "$machine"
)
install_local_agent() (
  set -Eeuo pipefail
  local state=/var/lib/farhelm-agent agent_env=/etc/farhelm/agent.env ca=/etc/farhelm/agent-ca.crt
  local unit=/etc/systemd/system/farhelm-agent.service helper=$prefix/current/deploy/server/enroll-local.mjs
  local machine path parent tmp web_url group build=""
  local node=$prefix/runtime/bin/node candidate=$agent_binary
  exec 8>/run/lock/farhelm-agent-install.lock
  flock -n 8 || fail "Another Agent installation is running"
  for path in "$unit" "$agent_env" "$ca" "$state" "$local_certs" "$prefix/agent" /etc/farhelm-agent /usr/local/bin/farhelm-agent; do
    [[ ! -e $path && ! -L $path ]] || fail "$path already exists; refusing to overwrite an Agent installation"
  done
  [[ $(systemctl show farhelm-agent.service -p LoadState --value) == not-found ]] || fail "farhelm-agent.service already exists"
  [[ -f $helper ]] || fail "This Server lacks local enrollment support. Use the web console to add an Agent."
  if getent passwd "$local_user" >/dev/null || getent group "$local_user" >/dev/null; then
    fail "Choose a new dedicated --local-agent-user; $local_user already exists"
  fi
  if [[ -n $local_stacks ]]; then
    [[ ! -e $local_stacks && ! -L $local_stacks ]] || fail "Use a new --local-stacks-dir; refusing to change an existing directory"
    # Never let root chown through a symlink or a user-controlled parent.
    parent=$(dirname -- "$local_stacks")
    while [[ $parent != / ]]; do
      [[ ! -L $parent ]] || fail "--local-stacks-dir cannot traverse symlinks"
      if [[ -e $parent ]]; then
        [[ -d $parent && $(stat -c %u "$parent") == 0 ]] || fail "Unsafe --local-stacks-dir parent: $parent"
        (( (8#$(stat -c %a "$parent") & 0023) == 1 )) || fail "Unsafe or inaccessible --local-stacks-dir parent: $parent"
      fi
      parent=$(dirname -- "$parent")
    done
    case "$local_stacks/" in
      "$data/"*|"$prefix/"*|/etc/farhelm/*|"$state/"*) fail "Keep --local-stacks-dir outside Farhelm directories";;
    esac
  fi
  machine=$(uname -m)
  if [[ $machine == arm64 ]]; then machine=aarch64; fi
  tmp=$(mktemp -d /run/farhelm-enroll.XXXXXXXX)
  trap 'rm -rf -- "$tmp"; if [[ -n $build ]]; then rm -rf -- "$build"; fi' EXIT
  if [[ -z $candidate ]]; then
    for path in "$data/agent-dist/farhelm-agent-linux-$machine" "$data/agent-dist/farhelm-agent"; do
      if [[ -f $path && ! -L $path ]]; then
        runuser -u farhelm -- cat "$path" > "$tmp/agent"
        candidate=$tmp/agent
        break
      fi
    done
    if [[ -z $candidate && -n $source_dir ]]; then
      candidate=$source_dir/agent/target/release/farhelm-agent
      # Use only a system toolchain accessible to the unprivileged builder.
      # Never invoke Cargo or dependency build scripts as root.
      if [[ ! -f $candidate && -f $source_dir/agent/Cargo.lock ]] && command -v cargo >/dev/null; then
        printf 'Building the local Linux Agent as farhelm...\n'
        build=$(mktemp -d /tmp/farhelm-agent-build.XXXXXXXX)
        (cd "$source_dir"; tar -cf - agent/Cargo.toml agent/Cargo.lock agent/src lib) | (cd "$build"; tar -xf -)
        chown -R farhelm "$build"
        if runuser -u farhelm -- env -i HOME="$build" PATH=/usr/local/bin:/usr/bin:/bin cargo build --manifest-path "$build/agent/Cargo.toml" --locked --release; then
          runuser -u farhelm -- cat "$build/agent/target/release/farhelm-agent" > "$tmp/agent"
          candidate=$tmp/agent
        fi
      fi
    fi
  fi
  [[ -f $candidate ]] || fail "Server is installed. Build with cargo build --manifest-path agent/Cargo.toml --release --locked or supply a Linux $machine binary. Retry with --manage-local --agent-binary FILE."
  "$node" -e '
    const bytes = require("node:fs").readFileSync(process.argv[1]);
    if (bytes.length < 64 || bytes.subarray(0, 6).toString("hex") !== "7f454c460201" ||
        bytes.readUInt16LE(18) !== (process.argv[2] === "aarch64" ? 183 : 62)) process.exit(1);
  ' "$candidate" "$machine" || fail "Invalid --agent-binary; expected a Linux $machine Agent"
  runuser -u farhelm -- env FLEET_DATA_DIR="$data" "$node" "$prefix/current/deploy/server/healthcheck.mjs" || fail "Check farhelm.service health before installing the local Agent"
  local -a enroll=(runuser -u farhelm -- env FLEET_DATA_DIR="$data" "$node" "$helper")
  "${enroll[@]}" --issue "$local_name" "$local_user" > "$tmp/issued.json"
  # Only PID 1 needs to read this optional, root-private EnvironmentFile.
  web_url=$("$node" --input-type=module - "$tmp" "$local_name" "$local_stacks" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const [dir, name, stacks] = process.argv.slice(2);
const { enrollment_token, server_url, web_url } = JSON.parse(readFileSync(dir + '/issued.json'));
if (!/^[\w-]{43}$/.test(enrollment_token) || !/^https:\/\/127\.0\.0\.1(:\d+)?$/.test(server_url))
  throw Error('Invalid local enrollment');
writeFileSync(dir + '/token.env', 'FLEET_ENROLLMENT_TOKEN=' + enrollment_token + '\n', { mode: 0o600 });
const env = {
  FLEET_SERVER_URL: server_url,
  FLEET_DEVICE_NAME: name,
  FLEET_CA_CERT: '/etc/farhelm/agent-ca.crt',
  FLEET_STATE_DIR: '/var/lib/farhelm-agent',
  FLEET_EXECUTION_BACKEND: 'same-uid',
  ...(stacks && { FLEET_STACKS_DIR: stacks }),
};
writeFileSync(dir + '/agent.env', Object.entries(env).map(([k, v]) => k + '=' + JSON.stringify(v) + '\n').join(''));
console.log(new URL(web_url).origin);
JS
)
  runuser -u farhelm -- cat "$data/ca.crt" > "$tmp/ca.crt"
  useradd --system --user-group --home-dir "$state" --no-create-home --shell /usr/sbin/nologin "$local_user"
  [[ $(id -u "$local_user") != 0 && $(id -u "$local_user") != "$(id -u farhelm)" ]] || fail "Agent requires a separate non-root UID"
  group=$(id -gn "$local_user")
  install -d -m 755 "$prefix/agent"
  install -o root -g root -m 755 "$candidate" "$prefix/agent/farhelm-agent"
  seed_agent_release "$prefix/agent/farhelm-agent" "$machine"
  install -d -o "$local_user" -g "$group" -m 700 "$state"
  install -d -o "$local_user" -g "$group" -m 700 "$local_certs"
  if [[ -n $local_stacks ]]; then
    install -d -o "$local_user" -g "$group" -m 700 "$local_stacks"
    runuser -u "$local_user" -- test -w "$local_stacks" || fail "Agent cannot access --local-stacks-dir"
  fi
  # Permit traversal only for the dedicated group. server.env remains root:root 0600.
  chgrp "$group" /etc/farhelm
  chmod 710 /etc/farhelm
  install -o root -g root -m 644 "$tmp/ca.crt" "$ca"
  install -o "$local_user" -g "$group" -m 600 "$tmp/agent.env" "$agent_env"
  if ((local_docker)); then
    printf 'WARNING: Rootful Docker socket access grants effective root control over this host to Agent tasks and terminals.\n' >&2
    if getent group docker >/dev/null; then
      usermod -aG docker "$local_user"
    else
      printf 'No docker group found; Docker access was not granted.\n' >&2
    fi
  fi
  cat > "$unit" <<EOF
[Unit]
Description=Farhelm local Agent
After=network-online.target farhelm.service
Wants=network-online.target farhelm.service
[Service]
Type=simple
User=$local_user
Group=$group
WorkingDirectory=$state
EnvironmentFile=$agent_env
EnvironmentFile=-$tmp/token.env
ExecStart=$prefix/agent/farhelm-agent
Restart=on-failure
RestartSec=5
UMask=0077
KillMode=mixed
TimeoutStopSec=20
[Install]
WantedBy=multi-user.target
EOF
  chmod 644 "$unit"
  systemctl daemon-reload
  systemctl enable --now farhelm-agent.service
  if ! "${enroll[@]}" --wait-device < "$tmp/issued.json"; then
    systemctl stop farhelm-agent.service
    fail "Server preserved. Check journalctl -u farhelm-agent before retrying registration."
  fi
  # Drop the bootstrap environment from both supervisor and worker. Verify
  # key-only reconnection through the still-open, unlinked status credential.
  exec 7< "$tmp/issued.json"
  rm -f "$tmp/token.env" "$tmp/issued.json"
  systemctl restart farhelm-agent.service
  "${enroll[@]}" --wait-device <&7
  printf 'Local device "%s" is online as %s. Web: %s\nEnable two-factor authentication (2FA) after signing in.\n' "$local_name" "$local_user" "$web_url"
)
if [[ -f $prefix/installed ]]; then
  if ((manage_local)); then install_local_agent; exit 0; fi
  if [[ -n $agent_binary ]]; then import_agent_binary; fi
  printf 'Farhelm is already installed. Configuration and data were preserved.\nUse systemctl status farhelm; read initial credentials with sudo cat %s/bootstrap-admin.json\n' "$data"
  exit 0
fi
[[ ! -e $prefix || -f $prefix/installer-owned ]] || fail "$prefix already exists and is not owned by this installer"
[[ ! -e $config ]] || fail "$config already exists; refusing to overwrite it"
[[ ! -e /etc/systemd/system/farhelm.service ]] || fail "farhelm.service already exists; refusing to overwrite it"
[[ ! -d $data || -f $data/installation.json || -z $(ls -A "$data") ]] || fail "$data contains existing data; use its existing deployment"
[[ ! -e $prefix/current ]] || fail "An unfinished installation exists in $prefix/current; inspect it before retrying"
case $(uname -m) in x86_64) arch=x64;; aarch64|arm64) arch=arm64;; *) fail "Only Linux x86_64 and ARM64 are supported";; esac
getconf GNU_LIBC_VERSION >/dev/null 2>&1 || fail "Native Node.js needs glibc; use Docker Compose on Alpine/musl"
work=$(mktemp -d /tmp/farhelm-install.XXXXXXXX); stage=""
cleanup() { rm -rf -- "$work"; if [[ -n $stage ]]; then rm -rf -- "$stage"; fi; }
trap cleanup EXIT
trap 'printf "Installation did not complete. Existing data was kept. Check the error above.\n" >&2' ERR
if [[ -n $token_file ]]; then auth=$(cat "$token_file"); fi
[[ -z $auth || $auth =~ ^[A-Za-z0-9_]+$ ]] || fail "Invalid GitHub token format"
if [[ -n $auth ]]; then printf 'header = "Authorization: Bearer %s"\n' "$auth" > "$work/github.conf"; else : > "$work/github.conf"; fi
unset auth GH_TOKEN GITHUB_TOKEN
fetch() { curl --fail --silent --show-error --location --retry 3 --connect-timeout 20 --max-time 600 --proto '=https' --proto-redir '=https' "$@"; }
if [[ -z $source_dir ]]; then
  printf 'Downloading Farhelm source (%s)...\n' "$ref"
  fetch --config "$work/github.conf" "https://api.github.com/repos/rgsix/farhelm/tarball/$ref" -o "$work/source.tar.gz" || fail "Source download failed. Check the ref and network; for a private repository, authenticate gh or supply --token-file."
  mkdir "$work/source"
  tar -xzf "$work/source.tar.gz" --strip-components=1 -C "$work/source"
  source_dir=$work/source
fi
[[ -f $source_dir/deploy/server/bootstrap.mjs && -f $source_dir/apps/web/package-lock.json && -f $source_dir/apps/server/package-lock.json ]] || fail "Source does not contain the server installer; use main or a release that includes it"
install -d -m 755 "$prefix"
touch "$prefix/installer-owned"
node_version=24.21.0
node_archive=node-v${node_version}-linux-${arch}.tar.xz
if [[ ! -x $prefix/runtime/bin/node ]]; then
  printf 'Downloading Node.js %s (%s)...\n' "$node_version" "$arch"
  fetch "https://nodejs.org/dist/v${node_version}/$node_archive" -o "$work/$node_archive"
  fetch "https://nodejs.org/dist/v${node_version}/SHASUMS256.txt" -o "$work/SHASUMS256.txt"
  (cd "$work"; awk -v f="$node_archive" '$2 == f {print}' SHASUMS256.txt > selected.sha256; test -s selected.sha256; sha256sum -c selected.sha256)
  mkdir "$work/runtime"
  tar -xJf "$work/$node_archive" --strip-components=1 -C "$work/runtime"
  mv "$work/runtime" "$prefix/runtime"
  chmod -R a+rX "$prefix/runtime"
fi
node=$prefix/runtime/bin/node
"$node" -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)' || fail "This OS cannot run Node.js 24; check glibc support"
if [[ -z $public_host ]]; then public_host=$(hostname -I 2>/dev/null | awk '{print $1}'); public_host=${public_host:-localhost}; fi
# Check input and listener conflicts before touching the persistent database.
"$node" --input-type=module - "$public_host" "$web_port" "$agent_port" "$ssh_port" <<'JS'
import { isIP, createServer } from 'node:net';
const [host, ...ports] = process.argv.slice(2);
if (!isIP(host) && !host.split('.').every(p => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(p))) throw Error('Invalid public host');
for (const port of [...ports, '8080']) {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(Number(port), '0.0.0.0', resolve));
  await new Promise(resolve => server.close(resolve));
}
JS
if ! getent passwd farhelm >/dev/null; then
  getent group farhelm >/dev/null || groupadd --system farhelm
  useradd --system --gid farhelm --home-dir "$data" --no-create-home --shell /usr/sbin/nologin farhelm
fi
[[ $(id -u farhelm) != 0 ]] || fail "farhelm must be an unprivileged account"
service_group=$(id -gn farhelm)
stage=$(mktemp -d "$prefix/.build.XXXXXXXX")
chmod 755 "$stage"
mkdir -p "$stage/apps" "$stage/deploy/server"
# Copy only application inputs; never copy .dev, databases, credentials or caches.
runtime_sources=(apps/server apps/web lib)
[[ ! -d $source_dir/contracts/v1 ]] || runtime_sources+=(contracts/v1)
[[ ! -d $source_dir/skills/farhelm-api ]] || runtime_sources+=(skills/farhelm-api)
(cd "$source_dir"; tar --exclude=node_modules --exclude=dist --exclude=__pycache__ --exclude=.DS_Store --exclude='.env*' -cf - "${runtime_sources[@]}") | (cd "$stage"; tar -xf -)
cp "$source_dir/deploy/server/bootstrap.mjs" "$source_dir/deploy/server/healthcheck.mjs" "$stage/deploy/server/"
if ((manage_local)); then cp "$source_dir/deploy/server/enroll-local.mjs" "$stage/deploy/server/"; fi
upgrade_files=()
if [[ -f $source_dir/deploy/server/upgrade.sh ]]; then
  mkdir -p "$stage/scripts"
  upgrade_files=("$source_dir/deploy/server/upgrade-backup.mjs")
  if [[ -f $source_dir/deploy/server/upgrade-units.sh && -f $source_dir/deploy/server/upgrade-web.mjs ]]; then
    upgrade_files+=("$source_dir/deploy/server/"{upgrade-web.mjs,upgrade-units.sh})
  else
    # A trusted older --source/--ref may only support the manual CLI.
    web_upgrade=0
  fi
  cp "$source_dir/deploy/server/upgrade.sh" "${upgrade_files[@]}" "$stage/deploy/server/"
  cp "$source_dir/scripts/backup.py" "$stage/scripts/"
else
  web_upgrade=0
fi
chown -R farhelm:"$service_group" "$stage"
printf 'Building server and web as the farhelm service account...\n'
# The inner shell expands its own $1 after privilege drop.
# shellcheck disable=SC2016
runuser -u farhelm -- env PATH="$prefix/runtime/bin:/usr/bin:/bin" HOME="$stage" npm_config_cache="$stage/.npm-cache" bash -c '
  set -e
  cd "$1"
  npm --prefix apps/server ci --ignore-scripts --omit=optional --no-audit --no-fund
  npm --prefix apps/web ci --no-audit --no-fund
  npm --prefix apps/server run build
  npm --prefix apps/web run build
  npm --prefix apps/server prune --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund
' _ "$stage"
rm -rf "$stage/apps/web/node_modules" "$stage/.npm-cache" "$stage/.npm"
chown -R root:root "$stage"
chmod -R a+rX "$stage"
install -d -o farhelm -g "$service_group" -m 700 "$data"
runuser -u farhelm -- env FLEET_DATA_DIR="$data" FARHELM_MANAGE_LOCAL="$manage_local" FARHELM_PUBLIC_HOST="$public_host" FARHELM_PUBLIC_PORT="$web_port" FLEET_AGENT_PUBLIC_PORT="$agent_port" FLEET_DEVICE_ACCESS="$device_access" FLEET_WEB_PROTOCOL="$protocol" "$node" "$stage/deploy/server/bootstrap.mjs" --init-only
mv "$stage" "$prefix/current"; stage=""
install -d -m 700 /etc/farhelm
cat > "$config" <<EOF
FLEET_HOST=0.0.0.0
FLEET_PORT=$web_port
FLEET_AGENT_PORT=$agent_port
FLEET_AGENT_PUBLIC_PORT=$agent_port
FLEET_DEVICE_ACCESS=$device_access
FLEET_WEB_ENABLED=1
FLEET_WEB_UPGRADE_ENABLED=$web_upgrade
FLEET_WEB_PROTOCOL=$protocol
FLEET_DATA_DIR=$data
FLEET_WEB_DIST=$prefix/current/apps/web/dist
FLEET_AGENT_DIST_DIR=$data/agent-dist
FLEET_AGENT_AUTO_SYNC=$auto_sync
FLEET_SSH_HOST=0.0.0.0
FLEET_SSH_PORT=$ssh_port
FLEET_SSH_PUBLIC_HOST=$public_host
FLEET_SSH_PUBLIC_PORT=$ssh_port
FLEET_ACME_ENABLED=1
FLEET_ACME_HTTP_HOST=0.0.0.0
FLEET_ACME_HTTP_PORT=8080
FARHELM_PUBLIC_HOST=$public_host
FARHELM_PUBLIC_PORT=$web_port
EOF
cat > /etc/systemd/system/farhelm.service <<EOF
[Unit]
Description=Farhelm platform and web console
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=farhelm
Group=$service_group
WorkingDirectory=$prefix/current
EnvironmentFile=$config
ExecStart=$node $prefix/current/deploy/server/bootstrap.mjs
Restart=on-failure
RestartSec=5
TimeoutStopSec=30
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=$data
EOF
if ((web_port < 1024 || agent_port < 1024 || ssh_port < 1024)); then
  printf 'AmbientCapabilities=CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE\n' >> /etc/systemd/system/farhelm.service
fi
printf '\n[Install]\nWantedBy=multi-user.target\n' >> /etc/systemd/system/farhelm.service
chmod 600 "$config"
chmod 644 /etc/systemd/system/farhelm.service
if [[ -n $agent_binary ]] && ((!manage_local)); then import_agent_binary; fi
systemctl daemon-reload
systemctl enable --now farhelm.service
ready=0
for ((attempt=0; attempt<30; attempt++)); do
  if runuser -u farhelm -- env FLEET_DATA_DIR="$data" FLEET_PORT="$web_port" FLEET_AGENT_PORT="$agent_port" "$node" "$prefix/current/deploy/server/healthcheck.mjs"; then ready=1; break; fi
  sleep 1
done
((ready)) || fail "Service health check failed. Inspect: journalctl -u farhelm. Data and configuration were kept."
if [[ -f $source_dir/deploy/server/upgrade.sh ]]; then
  # The root entry point must never come from the service-writable build tree.
  [[ -d /usr/local/bin ]] || install -d -m 755 /usr/local/bin
  install -o root -g root -m 644 "${upgrade_files[@]}" "$prefix/"
  install -o root -g root -m 755 "$source_dir/deploy/server/upgrade.sh" /usr/local/bin/farhelm-upgrade
  if ((${#upgrade_files[@]} > 1)); then bash "$prefix/upgrade-units.sh" activate; fi
fi
touch "$prefix/installed"
printf '\nFarhelm installed; boot startup enabled.\nWeb entry: %s://%s:%s\nSSH gateway port: %s\nInitial credentials: sudo cat %s/bootstrap-admin.json\nConfiguration: %s\n' "$protocol" "$public_host" "$web_port" "$ssh_port" "$data" "$config"
[[ $device_access != agent-ssh ]] || printf 'Agent HTTPS port: %s (automatic certificate renewal).\n' "$agent_port"
[[ $protocol != https ]] || printf 'CA public certificate: %s/ca.crt (trust once on your administrator computer).\n' "$data"
if ((manage_local)); then
  trap 'printf "Local Agent setup failed. The installed Server was preserved.\n" >&2' ERR
  install_local_agent
fi
