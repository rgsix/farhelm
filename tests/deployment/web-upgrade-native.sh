#!/usr/bin/env bash
# Run only in the disposable systemd container from native.sh.
set -Eeuo pipefail
[[ -e /.dockerenv && $(cat /proc/1/comm) == systemd && -f /source/install.sh ]]
trap 'journalctl -u farhelm-upgrade -u farhelm --no-pager -n 35 >&2' ERR
data=/var/lib/farhelm
dir=$data/web-upgrade
node=/opt/farhelm/runtime/bin/node
config=/etc/farhelm/server.env
unit=farhelm-upgrade.service
watcher=farhelm-upgrade.path
package=/opt/farhelm/current/apps/server/package.json
echo "Testing web upgrades on $(uname -m), $(systemctl --version | head -1)"
systemctl is-active farhelm.service
systemctl show farhelm.service -p User,ProtectSystem,ProtectHome,NoNewPrivileges,PrivateTmp,ReadWritePaths
systemd-analyze verify "/etc/systemd/system/$unit" "/etc/systemd/system/$watcher"
for file in "$unit" "$watcher"; do
  test "$(stat -c %U:%G:%a "/etc/systemd/system/$file")" = root:root:644
done

submit() {
  runuser -u farhelm -- "$node" - "$dir" "$1" "$2" <<'JS'
const {mkdirSync,writeFileSync,renameSync}=require("node:fs");
const [dir,request_id,target_tag]=process.argv.slice(2);
mkdirSync(dir,{recursive:true,mode:0o700});
writeFileSync(dir+"/input", JSON.stringify({request_id,target_tag,requested_at:Date.now(),requested_by:"admin"}), {mode:0o600});
renameSync(dir+"/input",dir+"/request.json");
JS
}
if [[ $1 == disabled ]]; then
  grep -qx 'FLEET_WEB_UPGRADE_ENABLED=0' "$config"
  [[ $(systemctl is-enabled "$watcher" || true) == disabled ]]
  submit disabled-check v90.0.1
  sleep 2
  [[ -f $dir/request.json && ! -e $dir/status.json ]]
  if systemctl is-active --quiet "$watcher" || systemctl start "$unit"; then exit 1; fi
  [[ ! -e $dir/request.json ]]
  grep -q '"state":"failed"' "$dir/status.json"
  grep -q '已禁用' "$dir/status.json"
  printf '{"request_id":"wrong-owner","target_tag":"v90.0.1","requested_at":%s}\n' "$(date +%s%3N)" > "$dir/request.json"
  chmod 644 "$dir/request.json"
  if systemctl start "$unit"; then exit 1; fi
  [[ ! -e $dir/request.json ]]
  grep -q '无法验证' "$dir/status.json"
  echo "PASS: readable request owned by root rejected and consumed"
  echo "PASS: --no-web-upgrade leaves the watcher disabled and direct invocation fails closed"
  exit 0
fi
grep -qx 'FLEET_WEB_UPGRADE_ENABLED=1' "$config"
systemctl is-enabled "$watcher"
systemctl is-active "$watcher"
# Bind a release fixture over curl only in the test service's mount namespace.
# All unit activation, validation, npm, SQLite, startup and recovery are real.
fixture=/opt/farhelm-web-fixture
mkdir -p "$fixture/tree" /etc/systemd/system/farhelm-upgrade.service.d
cat > "$fixture/curl" <<'MOCK'
#!/bin/bash
set -eu
[[ $(id -un) == farhelm && "$*" == *"--proto =https"* ]]
base=https://api.github.com/repos/chenrgSix/farhelm
dir=/opt/farhelm-web-fixture
tag=$(cat "$dir/tag")
for url in "$@"; do :; done
case "$url" in
  "$base/releases/tags/$tag"|"$base/releases/latest")
    printf '{"tag_name":"%s","published_at":"2026-01-01T00:00:00Z","draft":false,"prerelease":false}\n' "$tag";;
  "$base/tarball/refs/tags/$tag") cat "$dir/source.tgz";;
  *) exit 22;;
esac
MOCK
chmod 755 "$fixture/curl"
printf '[Service]\nBindReadOnlyPaths=%s/curl:/usr/bin/curl\n' "$fixture" > /etc/systemd/system/farhelm-upgrade.service.d/fixture.conf
systemctl daemon-reload
tar -C /source --exclude=node_modules --exclude=dist --exclude=.DS_Store --exclude='.env*' -cf - apps/server apps/web contracts/v1 lib skills/farhelm-api deploy/server scripts/backup.py | tar -C "$fixture/tree" -xf -
sha256sum "$config" "$data/ca.crt" > "$fixture/before"
exercise() {
  local tag=$1 outcome=$2 id="check-${2/_/-}-$$" job=$dir/status.json
  echo "$tag" > "$fixture/tag"
  "$node" -e 'const fs=require("node:fs"), p=process.argv[1];fs.writeFileSync(p,JSON.stringify({...require(p),version:process.argv[2].slice(1)}))' "$fixture/tree/apps/server/package.json" "$tag"
  tar -C "$fixture" -czf "$fixture/source.tgz" tree
  submit "$id" "$tag"
  for ((i=0; i<600; i++)); do
    if [[ -f $job ]] && grep -q "$id" "$job" && grep -Eq '"state":"(succeeded|failed|rolled_back)"' "$job"; then break; fi
    sleep 0.5
  done
  [[ ! -e $dir/request.json && $(stat -c %U:%a "$job") == farhelm:600 ]]
  cat "$job"
  "$node" - "$job" "$outcome" "$id" "$tag" "$package" <<'JS'
const assert=require("node:assert/strict");
const [file,outcome,id,tag,packagePath]=process.argv.slice(2);
const job=require(file);
assert.equal(job.request_id,id);
assert.equal(job.state,outcome);
assert.equal(job.target_tag,tag);
assert.equal(job.to_version,outcome==="succeeded" ? "90.0.1" : null);
assert.equal(require(packagePath).version,"90.0.1");
assert.equal(job.error===null,outcome==="succeeded");
assert.ok(job.finished_at>=job.requested_at);
const backup="/var/lib/farhelm/backups/"+job.backup_dir;
assert.ok(require("node:fs").existsSync(backup+"/fleet.sqlite"));
assert.ok(!require("node:fs").existsSync(backup+"/web-upgrade"));
const db=new (require("node:sqlite").DatabaseSync)("/var/lib/farhelm/fleet.sqlite",{readOnly:true});
assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='broken_web_upgrade'").get(),undefined);
JS
  sha256sum -c "$fixture/before"
  systemctl is-active farhelm.service
  systemctl is-active "$watcher"
  runuser -u farhelm -- "$node" /opt/farhelm/current/deploy/server/healthcheck.mjs
  echo "PASS: automatic systemd.path $outcome"
}
exercise v90.0.1 succeeded
cat > "$fixture/tree/deploy/server/bootstrap.mjs" <<'BROKEN'
import {DatabaseSync} from "node:sqlite";
import {writeFileSync} from "node:fs";
const data=process.env.FLEET_DATA_DIR;
new DatabaseSync(data+"/fleet.sqlite").exec("CREATE TABLE IF NOT EXISTS broken_web_upgrade(id)");
writeFileSync(data+"/ca.crt","changed");
console.error("web migration failure fixture");
process.exit(1);
BROKEN
exercise v90.0.2 rolled_back
journalctl -u farhelm --no-pager | grep 'web migration failure fixture' | head -1
