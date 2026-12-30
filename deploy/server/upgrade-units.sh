#!/usr/bin/env bash
# Called by the trusted installer/updater under the install lock. Never read
# unit contents or shell code from the unprivileged source/build directory.
set -Eeuo pipefail
umask 077
config=/etc/farhelm/server.env
units=/etc/systemd/system
path=farhelm-upgrade.path
service=farhelm-upgrade.service
masked=0
for unit in "$path" "$service"; do
  status=$(systemctl is-enabled "$unit" 2>/dev/null || true)
  if [[ $status == masked* || -L $units/$unit || -L /run/systemd/system/$unit ]]; then
    masked=1
  fi
done
if [[ $1 == configure ]]; then
  if [[ $2 == 1 ]]; then
    sed -i '/^[[:space:]]*FLEET_WEB_UPGRADE_ENABLED[[:space:]]*=/d' "$config"
    printf '\nFLEET_WEB_UPGRADE_ENABLED=0\n' >> "$config"
  elif (( !masked )) && ! grep -Eq '^[[:space:]]*FLEET_WEB_UPGRADE_ENABLED[[:space:]]*=' "$config"; then
    printf '\nFLEET_WEB_UPGRADE_ENABLED=1\n' >> "$config"
  fi
  exit 0
fi
[[ $1 == activate ]]
if ((masked)); then
  # In particular, a masked service must not leave a running path watcher.
  systemctl stop "$path" 2>/dev/null || true
  exit 0
fi
tmp=$(mktemp -d "$units/.farhelm-units.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
cat > "$tmp/$path" <<'UNIT'
[Unit]
Description=Watch for a Farhelm Server upgrade request
[Path]
PathExists=/var/lib/farhelm/web-upgrade/request.json
Unit=farhelm-upgrade.service
[Install]
WantedBy=multi-user.target
UNIT
cat > "$tmp/$service" <<'UNIT'
[Unit]
Description=Verify and install the latest stable Farhelm Server release
After=network-online.target
Wants=network-online.target
[Service]
Type=oneshot
UMask=0077
ExecStart=/usr/local/bin/farhelm-upgrade --from-web-request
TimeoutStartSec=1h
TimeoutStopSec=5min
UNIT
for unit in "$path" "$service"; do
  chmod 644 "$tmp/$unit"
  mv -f "$tmp/$unit" "$units/$unit"
done
systemctl daemon-reload
if [[ $(sed -n 's/^[[:space:]]*FLEET_WEB_UPGRADE_ENABLED[[:space:]]*=//p' "$config" | tail -1) == 1 ]]; then
  systemctl enable --now "$path"
else
  systemctl disable --now "$path"
fi
