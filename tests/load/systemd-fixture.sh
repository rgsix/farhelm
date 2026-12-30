#!/bin/sh
# Run once as root in the disposable Debian VM documented in docs/load-testing.md.
# The load driver and all Agents run as fleet. Delete the VM after this drill.
set -eu
test "$(id -u)" = 0
test "$(cat /proc/1/comm)" = systemd
case "$(hostname)" in
  fh-v038-verify-*|fh-v033-verify-p038-*) ;;
  *) echo "Expected a disposable Farhelm load VM" >&2; exit 1 ;;
esac
id -nG fleet | tr ' ' '\n' | grep -qx systemd-journal
unit=/etc/systemd/system/fh38-load.service
rule=/etc/polkit-1/rules.d/30-fh38-load.rules
test ! -e "$unit"
test ! -e "$rule"
set -C
mkdir -m755 /run/fh38-load
printf 'fh38-online' > /run/fh38-load/index.html
cat > "$unit" <<'UNIT'
[Unit]
Description=Farhelm disposable load fixture
[Service]
Type=simple
DynamicUser=yes
ExecStartPre=/usr/bin/echo fh38-ready
ExecStart=/usr/bin/python3 -m http.server 38998 --bind 127.0.0.1 --directory /run/fh38-load
ExecReload=/usr/bin/echo fh38-reloaded
UNIT
cat > "$rule" <<'RULE'
polkit.addRule(function(action, subject) {
    if (subject.user == "fleet" && action.id == "org.freedesktop.systemd1.manage-units" &&
        action.lookup("unit") == "fh38-load.service" && action.lookup("verb") == "reload")
        return polkit.Result.YES;
});
RULE
systemctl daemon-reload
systemctl start fh38-load.service
systemctl is-active fh38-load.service
