import { quoteShellArgument } from "./terminal-shell.js";
import { Snapshot } from "./network-sockets.js";
import { fail } from "./util.js";

// Emit local endpoints and a single connected bit. Do not copy peer addresses,
// paths, environment or command lines, even to the platform.
export const SSH_NETWORK_COMMAND =
  "/bin/sh -c " +
  quoteShellArgument(String.raw`
set -eu
export LC_ALL=C PATH=/usr/bin:/bin
for t in tcp tcp6 udp udp6; do
 if [ -r /proc/net/$t ]; then
   awk -v t="$t" 'NR==1{print "OK",t;next} NR>4097{print "LIMIT";exit}
     {print t,$2,$4,($3~/\:0000$/?0:1),$10}' "/proc/net/$t" || echo LIMIT
 fi
done
if command -v find >/dev/null 2>&1; then
 find /proc/[0-9]*/fd -maxdepth 1 -type l -lname 'socket:*' -printf '%p %l\n' 2>/dev/null |
 awk 'NR>8192{exit} /^\/proc\/[0-9]+\/fd\/[0-9]+ socket:\[[0-9]+\]$/{
 split($1,p,"/");gsub(/[^0-9]/,"",$2);print "P",p[3],$2}'
fi
echo END
`);
function address(hex: string) {
  // Linux /proc stores the address as native 32-bit words on x86 and ARM64.
  const b = Buffer.from(hex, "hex").swap32();
  return b.length === 4
    ? [...b].join(".")
    : new URL(
        "http://[" + b.toString("hex").match(/.{4}/g)!.join(":") + "]",
      ).hostname.slice(1, -1);
}
export function sshSockets(raw: string) {
  if (!raw.endsWith("END\n")) fail(409, "NETWORK_READ_FAILED");
  const s = new Snapshot(false, "ssh");
  s.partial = true;
  const rows: string[][] = [],
    seen = new Set<string>(),
    pids = new Map<string, number>(),
    owners = new Map<string, Set<number>>();
  for (const line of raw.trimEnd().split("\n")) {
    const [tag, a, b, c, d] = line.split(" ");
    if (tag === "OK" && a) {
      seen.add(a);
      continue;
    }
    if (tag === "END") continue;
    if (tag === "LIMIT") {
      s.truncated = true;
      continue;
    }
    if (
      tag === "P" &&
      a &&
      b &&
      /^\d{1,7}$/.test(a) &&
      /^[1-9]\d{0,19}$/.test(b)
    ) {
      if (!pids.has(a)) {
        pids.set(a, pids.size);
        s.add("owners", [
          {
            pid: Number(a),
            name: "PID " + a,
            user: "?",
            ref: Number(a).toString(16).padStart(32, "0"),
            service: null,
          },
        ]);
      }
      const group = owners.get(b) ?? new Set<number>();
      if (group.size < 32) group.add(pids.get(a)!);
      owners.set(b, group);
      continue;
    }
    if (
      !tag ||
      !a ||
      !b ||
      !c ||
      !d ||
      !/^((tcp|udp)6?)$/.test(tag) ||
      !/^([A-F0-9]{8}|[A-F0-9]{32}):[A-F0-9]{4}$/.test(a) ||
      !("[01]".includes(c) && c.length === 1) ||
      !/^[A-F0-9]{2}$/.test(b) ||
      !/^\d{1,20}$/.test(d)
    )
      fail(409, "NETWORK_READ_FAILED");
    if (rows.length < 4096) rows.push([tag, a, b, c, d]);
    else s.truncated = true;
  }
  for (const fields of rows) {
    const [tag, a, b, c, d] = fields as [
      string,
      string,
      string,
      string,
      string,
    ];
    const port = parseInt(a.slice(-4), 16);
    if (port)
      s.add("sockets", [
        [
          tag.startsWith("tcp") ? 6 : 17,
          address(a.slice(0, -5)),
          port,
          parseInt(b, 16),
          null,
          Number(c),
          null,
          null,
          [...(owners.get(d) ?? [])],
        ],
      ]);
  }
  s.failed = ["tcp", "tcp6", "udp", "udp6"]
    .filter((t) => !seen.has(t))
    .map((t) => (t.endsWith("6") ? t : t + "4"));
  if (s.failed.length === 4) fail(409, "NETWORK_READ_FAILED");
  return s;
}
export class SshNetwork {
  private data = new Map<string, Snapshot>();
  private jobs = new Set<string>();
  expire() {
    for (const [k, s] of this.data)
      if (Date.now() - s.at >= 300000) this.data.delete(k);
  }
  read(key: string, id?: string) {
    this.expire();
    const snapshot = this.data.get(key);
    if (!snapshot) fail(409, "NETWORK_COLLECT_REQUIRED");
    if (id && id !== snapshot.id) fail(409, "NETWORK_SNAPSHOT_EXPIRED");
    return snapshot;
  }
  async collect(key: string, load: () => Promise<string>) {
    if (this.jobs.has(key)) fail(429, "NETWORK_BUSY");
    this.jobs.add(key);
    try {
      const start = Date.now();
      const snap = sshSockets(await load());
      snap.elapsed = Date.now() - start;
      this.data.set(key, snap);
      return snap;
    } finally {
      this.jobs.delete(key);
    }
  }
}
