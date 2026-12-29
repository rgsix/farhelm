import { fail, integer, keys, object, str } from "./util.js";

const MAX = Number.MAX_SAFE_INTEGER;
function text(value: unknown) {
  if (value === null) return null;
  const label = str(value, 1, 256);
  if ([...label].length > 128 || /[\x00-\x1f\x7f]/.test(label) || !label.trim())
    fail(400, "INVALID_HOST_LABEL");
  return label;
}
function reading(value: unknown, max: number) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > max
  )
    fail(400, "INVALID_HOST_READING");
  return value;
}
function rate(value: unknown) {
  return value === null ? null : integer(value, 0, MAX);
}

export function validateHost(system: unknown, metrics: unknown) {
  const s = object(system),
    m = object(metrics);
  keys(s, ["hostname", "os", "kernel", "arch", "cpu_model", "cpu_count"]);
  keys(m, [
    "uptime_seconds",
    "load",
    "memory_total_bytes",
    "memory_available_bytes",
    "swap_total_bytes",
    "swap_free_bytes",
    "cpu_percent",
    "rx_bytes_per_sec",
    "tx_bytes_per_sec",
  ]);
  const total = integer(m.memory_total_bytes, 1, MAX),
    swap = integer(m.swap_total_bytes, 0, MAX);
  if (!Array.isArray(m.load) || m.load.length !== 3)
    fail(400, "INVALID_HOST_LOAD");
  const arch = text(s.arch);
  if (!arch) fail(400, "INVALID_HOST_ARCH");
  return {
    system: {
      hostname: text(s.hostname),
      os: text(s.os),
      kernel: text(s.kernel),
      arch,
      cpu_model: text(s.cpu_model),
      cpu_count: integer(s.cpu_count, 1, 65536),
    },
    metrics: {
      uptime_seconds: integer(m.uptime_seconds, 0, MAX),
      load: m.load.map((v: unknown) => reading(v, 1e9)),
      memory_total_bytes: total,
      memory_available_bytes:
        m.memory_available_bytes === null
          ? null
          : integer(m.memory_available_bytes, 0, total),
      swap_total_bytes: swap,
      swap_free_bytes: integer(m.swap_free_bytes, 0, swap),
      cpu_percent: m.cpu_percent === null ? null : reading(m.cpu_percent, 100),
      rx_bytes_per_sec: rate(m.rx_bytes_per_sec),
      tx_bytes_per_sec: rate(m.tx_bytes_per_sec),
    },
  };
}
export type HostReading = ReturnType<typeof validateHost>;
type Snapshot = HostReading & { checked_at: number };
export function unavailable(
  source: "agent" | "ssh",
  status: "offline" | "unsupported" | "waiting" | "stale" | "on_demand",
  checked_at: number | null = null,
) {
  return { source, status, checked_at, system: null, metrics: null };
}

// Owned by a single authenticated connection. Replacing it discards the old
// sequence and cached observation even when the same device reconnects.
export class MetricsSession {
  private seq = 0;
  private latest?: Snapshot;
  receive(input: unknown, now = Date.now()) {
    const b = object(input);
    keys(b, ["seq", "system", "metrics"]);
    const seq = integer(b.seq, 1, MAX);
    if (seq <= this.seq) return;
    if (
      this.latest &&
      now >= this.latest.checked_at &&
      now - this.latest.checked_at < 500
    )
      return;
    const reading = validateHost(b.system, b.metrics);
    const interval = this.latest ? now - this.latest.checked_at : 0;
    this.latest = { ...reading, checked_at: now };
    this.seq = seq;
    return {
      reading,
      at: now,
      seq,
      ms: interval > 0 && interval <= 30000 ? interval : 0,
    };
  }
  view(now: number) {
    if (!this.latest) return unavailable("agent", "waiting");
    const age = now - this.latest.checked_at;
    if (age < 0 || age >= 45000)
      return unavailable("agent", "stale", this.latest.checked_at);
    return { source: "agent", status: "current", ...this.latest };
  }
}
