import { validateHost, unavailable, type HostReading } from "./host-metrics.js";
import { quoteShellArgument } from "./terminal-shell.js";
import { fail } from "./util.js";
import { detailCommand, parseDetails } from "./ssh-resource-details.js";

// Linux right-aligns the first counter in a minimum width field, so a
// sufficiently large RX count can immediately follow the interface colon.
export const networkFields =
  'NR>2 {sub(/:/,": "); if ($1!="lo:") print $1,$2,$10} END{print "END"}';

// No caller-provided shell fragments. Only the measurements below leave the
// remote machine. A second observation provides real deltas on first use.
export const SSH_METRICS_COMMAND =
  "/bin/sh -c " +
  quoteShellArgument(String.raw`
set -eu
export LC_ALL=C PATH=/usr/bin:/bin
uname -n
if [ -r /etc/os-release ]; then
  awk '/^PRETTY_NAME=/{sub(/^PRETTY_NAME=/,"");gsub(/^"|"$/,"");name=$0;exit}END{print name}' /etc/os-release
else
  echo
fi
uname -r
uname -m
awk -F: '/^(model name|Hardware|Processor)[[:space:]]*:/{name=$2;exit}END{print name}' /proc/cpuinfo
sample() {
  awk '/^cpu /{print $2,$3,$4,$5,$6,$7,$8,$9} /^cpu[0-9]/{n++} END{print n}' /proc/stat
  awk '${networkFields}' /proc/net/dev
  awk '{print $1}' /proc/uptime
  ${detailCommand}
}
sample
sleep 1
sample
awk '{print $1,$2,$3}' /proc/loadavg
awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^SwapTotal:/{s=$2} /^SwapFree:/{f=$2} END{print t,a==""?"-":a,s,f}' /proc/meminfo
`);
export function parseSshMetrics(raw: string): HostReading {
  return observation(raw).values;
}
function observation(raw: string) {
  const lines = raw.trimEnd().split("\n");
  let i = 0;
  function line() {
    if (i >= lines.length) fail(400, "INVALID_SSH_METRICS");
    return lines[i++]!.trim();
  }
  function numbers(count: number) {
    const parts = line().split(/\s+/);
    if (parts.length !== count || !parts.every((x) => /^\d+(\.\d+)?$/.test(x)))
      fail(400, "INVALID_SSH_METRICS");
    return parts.map(Number);
  }
  const hostname = line(),
    os = line() || null,
    kernel = line(),
    arch = line(),
    cpu_model = line() || null;
  function sample() {
    const cpu = numbers(8),
      cpu_count = numbers(1)[0];
    const net = new Map<string, number[]>();
    for (let row = line(); row !== "END"; row = line()) {
      const parts = row.split(/\s+/);
      if (
        parts.length !== 3 ||
        !parts[0]?.endsWith(":") ||
        net.has(parts[0]) ||
        !parts
          .slice(1)
          .every((v) => /^\d+$/.test(v) && Number.isSafeInteger(Number(v)))
      )
        fail(400, "INVALID_SSH_METRICS");
      net.set(parts[0], parts.slice(1).map(Number));
    }
    const uptime = numbers(1)[0]!,
      details = [];
    if (lines[i] === "DETAILS") {
      i++;
      for (let row = line(); row !== "DETAILS_END"; row = line())
        details.push(row);
    }
    return { cpu, cpu_count, net, uptime, lines: details };
  }
  const a = sample(),
    b = sample();
  const load = numbers(3),
    mem = line().split(/\s+/);
  if (
    i !== lines.length ||
    mem.length !== 4 ||
    !mem.every((x, j) => /^\d+$/.test(x) || (j === 1 && x === "-"))
  )
    fail(400, "INVALID_SSH_METRICS");
  const elapsed = b.uptime - a.uptime;
  const diff = b.cpu.map((n, j) => n - a.cpu[j]!);
  const ticks = diff.reduce((sum, v) => sum + v, 0);
  const cpu_percent =
    elapsed > 0 && ticks > 0 && diff.every((n) => n >= 0)
      ? Math.round((1000 * (ticks - diff[3]! - diff[4]!)) / ticks) / 10
      : null;
  function speed(field: number) {
    if (!b.net.size || a.net.size !== b.net.size || elapsed <= 0) return null;
    let sum = 0;
    for (const [name, counters] of b.net) {
      const previous = a.net.get(name);
      if (!previous || counters[field]! < previous[field]!) return null;
      sum += counters[field]! - previous[field]!;
    }
    return Math.round(sum / elapsed);
  }
  const values = validateHost(
    { hostname, os, kernel, arch, cpu_model, cpu_count: b.cpu_count },
    {
      uptime_seconds: Math.floor(b.uptime),
      load,
      memory_total_bytes: Number(mem[0]) * 1024,
      memory_available_bytes: mem[1] === "-" ? null : Number(mem[1]) * 1024,
      swap_total_bytes: Number(mem[2]) * 1024,
      swap_free_bytes: Number(mem[3]) * 1024,
      cpu_percent,
      rx_bytes_per_sec: speed(0),
      tx_bytes_per_sec: speed(1),
    },
  );
  return { values, details: parseDetails(a, b) };
}

// Cached only for the current target and route revisions. No polling or
// automatic SSH fallback when an Agent stops reporting.
export class SshMetrics {
  private readonly saved = new Map<
    string,
    {
      revision: string;
      checked_at: number;
      values: HostReading;
      details?: ReturnType<typeof parseDetails>;
    }
  >();
  private readonly pending = new Map<
    string,
    { revision: string; work: Promise<void> }
  >();
  view(id: string, revision: string, now: number) {
    const record = this.saved.get(id);
    if (!record || revision !== record.revision)
      return unavailable("ssh", "on_demand");
    const age = now - record.checked_at;
    if (age < 0 || age >= 300000)
      return unavailable("ssh", "stale", record.checked_at);
    return {
      source: "ssh",
      status: "snapshot",
      checked_at: record.checked_at,
      ...record.values,
    };
  }
  details(id: string, revision: string, checked: number | null) {
    const record = this.saved.get(id);
    return record?.revision === revision && record.checked_at === checked
      ? record.details
      : undefined;
  }
  async collect(id: string, revision: string, read: () => Promise<string>) {
    const active = this.pending.get(id);
    if (active) {
      if (active.revision !== revision) fail(409, "DEVICE_CONNECTION_CHANGED");
      return active.work;
    }
    if (this.pending.size >= 4) fail(429, "METRICS_BUSY");
    const work = read()
      .then((raw) => {
        const values = observation(raw);
        this.saved.set(id, { revision, checked_at: Date.now(), ...values });
      })
      .finally(() => this.pending.delete(id));
    this.pending.set(id, { revision, work });
    return work;
  }
}
