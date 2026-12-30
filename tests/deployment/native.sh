#!/usr/bin/env bash
# Disposable systemd integration fixture, never a deployment image.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
name=farhelm-native-test-$$
image=farhelm-native-test:$$
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker image rm "$image" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cd "$root"
docker build -t "$image" -f tests/deployment/Dockerfile.systemd tests/deployment
start_container() {
  docker run -d --name "$name" --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock \
    --mount "type=bind,source=$root,target=/source,readonly" \
    -p 127.0.0.1::8443 -p 127.0.0.1::8444 -p 127.0.0.1::2222 "$image" >/dev/null
  for ((attempt=0; attempt<60; attempt++)); do
    # Wait for boot-time tmpfiles cleanup before install.sh stages files in /tmp.
    if docker exec "$name" systemctl is-active --quiet multi-user.target 2>/dev/null; then return; fi
    sleep 1
  done
  return 1
}
start_container
docker exec -e LANG=C.UTF-8 "$name" shellcheck /source/install.sh /source/deploy/server/upgrade.sh /source/deploy/server/upgrade-units.sh /source/tests/deployment/web-upgrade-native.sh
docker exec "$name" bash /source/install.sh --source /source --host 127.0.0.1
FARHELM_TEST_NATIVE_CONTAINER="$name" node tests/deployment/compose.mjs
before=$(docker exec "$name" systemctl show farhelm --property=MainPID --value)
docker exec "$name" bash /source/install.sh --source /source --host 127.0.0.1
after=$(docker exec "$name" systemctl show farhelm --property=MainPID --value)
[[ "$before" == "$after" ]]
docker exec "$name" sh -c 'test ! -d /opt/farhelm/current/apps/web/node_modules && test ! -d /opt/farhelm/current/.npm-cache'
printf 'PASS: repeated native installation preserved the running service; build dependencies/cache were removed\n'
docker exec -i "$name" bash -se <<'UPGRADE'
cd /tmp
sha256sum /etc/farhelm/server.env /var/lib/farhelm/ca.crt > before-upgrade.sha256
test "$(stat -c %U:%G:%a /usr/local/bin/farhelm-upgrade)" = root:root:755
farhelm-upgrade --source /source
sha256sum -c before-upgrade.sha256
test -f /opt/farhelm/current/scripts/backup.py
test -f /opt/farhelm/rollback.json
farhelm-upgrade --rollback
sha256sum -c before-upgrade.sha256
mkdir broken
tar -C /source --exclude=node_modules --exclude=dist -cf - apps contracts lib skills deploy/server scripts/backup.py | tar -C broken -xf -
cat > broken/deploy/server/bootstrap.mjs <<'BROKEN'
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
const dir = process.env.FLEET_DATA_DIR;
new DatabaseSync(dir + "/fleet.sqlite").exec("CREATE TABLE IF NOT EXISTS failed_migration(id INTEGER)");
writeFileSync(dir + "/ca.crt", "changed");
console.error("failed migration fixture");
process.exit(1);
BROKEN
if farhelm-upgrade --source /tmp/broken; then exit 1; fi
journalctl -u farhelm --no-pager | grep 'failed migration fixture'
sha256sum -c before-upgrade.sha256
systemctl is-active farhelm
/opt/farhelm/runtime/bin/node --input-type=module <<'VERIFY'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("/var/lib/farhelm/fleet.sqlite", {readOnly:true});
if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='failed_migration'").get()) process.exit(1);
VERIFY
echo "PASS: native Server upgrade, manual rollback and automatic migration rollback"
UPGRADE
docker exec "$name" bash /source/tests/deployment/web-upgrade-native.sh enabled
docker rm -f "$name" >/dev/null
start_container
docker exec "$name" bash /source/install.sh --source /source --host 127.0.0.1 --no-web-upgrade
docker exec "$name" bash /source/tests/deployment/web-upgrade-native.sh disabled
