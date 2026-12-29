import { isIP } from "node:net";
import { sshDetails } from "./resource-details.js";

// Runs twice inside the existing pinned, time-bounded SSH snapshot. All shell
// paths below are kernel interface names, never HTTP parameters.
export const detailCommand = String.raw`
  echo DETAILS
  awk 'NR>2 {sub(/:/," "); if($1!="lo") print $1,$2,$10,$3,$11,$4,$12,$5,$13}' /proc/net/dev |
  (
    count=0
    while read -r name counters; do
      case "$name" in ""|.|..|*[!a-zA-Z0-9_.-]*) echo NET_LIMIT;continue;; esac
      count=$((count+1))
      if [ "$count" -gt 32 ]; then echo NET_LIMIT;break;fi
      root="/sys/class/net/$name"
      read -r idx < "$root/ifindex" || { echo NET_LIMIT;continue; }
      read -r flags < "$root/flags" || flags=-
      read -r state < "$root/operstate" || state=-
      read -r mtu < "$root/mtu" || mtu=-
      kind=unknown
      [ ! -d "$root/device" ] || kind=physical
      [ ! -d "$root/bonding" ] || kind=bond
      [ ! -d "$root/bridge" ] || kind=bridge
      [ ! -d "$root/wireless" ] || kind=wireless
      case "$name" in veth*) kind=veth;; wg*|tun*) kind=tunnel;; esac
      echo N "$name" "$idx" "$flags" "$state" "$mtu" "$kind" "$counters"
    done
  )
  if command -v ip >/dev/null 2>&1; then
    ip -o address show 2>/dev/null | awk '$2!="lo" && ($3=="inet"||$3=="inet6") {sub(/@.*/,"",$2); sub(/\/.*/,"",$4); if(++n<=128) print "A",$2,$4; else if(n==129) print "NET_LIMIT"}'
  fi
  awk 'NF>=14 && $3!~/^(loop|zram|ram)/{print $1":"$2,$3,$4,$6,$7,$8,$10,$11,$13}' /proc/diskstats 2>/dev/null |
  (
    count=0
    while read -r dev name counters; do
      case "$name" in ""|.|..|*[!a-zA-Z0-9_.-]*) echo DISK_LIMIT;continue;; esac
      root="/sys/block/$name"
      [ -d "$root" ] || continue
      read -r size < "$root/size" || continue
      [ "$size" != 0 ] || continue
      count=$((count+1))
      if [ "$count" -gt 16 ]; then echo DISK_LIMIT;break;fi
      seq=-
      if [ -r "$root/diskseq" ]; then read -r seq < "$root/diskseq" || seq=-;fi
      aggregate=0
      set -- "$root"/slaves/*
      if [ -d "$root/slaves" ] && [ ! -e "$1" ]; then
        case "$name" in md*|dm-*) ;; *) aggregate=1;; esac
      fi
      echo D "$name" "$dev" "$seq" "$aggregate" "$counters"
    done
  )
  echo DETAILS_END
`;
function snapshot(lines: string[], uptime: number, seq: number) {
  const disks = [],
    interfaces = [];
  const addresses = new Map<string, string[]>();
  let interfaces_truncated = false,
    disks_truncated = false;
  for (const row of lines) {
    const [kind, name, ...f] = row.split(/\s+/);
    if (kind === "NET_LIMIT") interfaces_truncated = true;
    if (kind === "DISK_LIMIT") disks_truncated = true;
    if (kind === "A" && name && isIP(f[0]!)) {
      const ips = addresses.get(name) ?? [];
      if (ips.length < 8) ips.push(f[0]!);
      else interfaces_truncated = true;
      addresses.set(name, ips);
    }
    if (kind === "N")
      interfaces.push({
        name,
        index: Number(f[0]),
        up: f[1] === "-" ? null : !!(Number(f[1]) & 1),
        state: f[2] === "-" ? null : f[2],
        mtu: f[3] === "-" ? null : Number(f[3]),
        kind: f[4],
        counters: f.slice(5),
      });
    if (kind === "D")
      disks.push({
        name,
        device: f[0],
        generation: f[1] === "-" ? null : f[1],
        aggregate: f[2] === "1",
        counters: f.slice(3),
      });
  }
  return {
    seq,
    boot: "0".repeat(64),
    uptime_ms: Math.round(uptime * 1000),
    interfaces: interfaces.map((n) => ({
      ...n,
      addresses: addresses.get(n.name!) ?? [],
    })),
    disks,
    interfaces_truncated,
    disks_truncated,
  };
}
export function parseDetails(
  a: { lines: string[]; uptime: number },
  b: { lines: string[]; uptime: number },
) {
  if (!a.lines.length || !b.lines.length) return;
  try {
    return sshDetails(
      snapshot(a.lines, a.uptime, 1),
      snapshot(b.lines, b.uptime, 2),
    );
  } catch {
    return;
  }
}
