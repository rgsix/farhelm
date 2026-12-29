import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { fail, integer, keys, object, str } from "./util.js";
import type { MetricRecord } from "./metric-history.js";

const max = Number.MAX_SAFE_INTEGER;
function invalid(): never {
  fail(400, "INVALID_RESOURCE_SAMPLE");
}
function flag(v: unknown) {
  return typeof v === "boolean" ? v : invalid();
}
function word(v: unknown, pattern = /^[a-zA-Z0-9_.:-]{1,64}$/) {
  const s = str(v, 1, 64);
  return pattern.test(s) ? s : invalid();
}
function counter(v: unknown) {
  const s = word(v, /^(0|[1-9][0-9]{0,19})$/);
  if (BigInt(s) > 18446744073709551615n) invalid();
  return s;
}
function list<T>(value: unknown, limit: number, parse: (v: unknown) => T) {
  if (!Array.isArray(value) || value.length > limit) invalid();
  return value.map(parse);
}
function counters(value: unknown, size: number) {
  const values = list(value, size, counter);
  if (values.length !== size) invalid();
  return values;
}
function parse(input: unknown) {
  const b = object(input);
  keys(b, [
    "seq",
    "uptime_ms",
    "boot",
    "interfaces",
    "disks",
    "disks_truncated",
    "interfaces_truncated",
  ]);
  const seq = integer(b.seq, 1, max),
    uptime = integer(b.uptime_ms, 0, max),
    boot = word(b.boot, /^[a-f0-9]{64}$/);
  const ids = new Set<string>();
  function id(...fields: string[]) {
    const hash = createHash("sha256")
      .update([boot, ...fields].join("\0"))
      .digest("hex")
      .slice(0, 32);
    if (ids.has(hash)) invalid();
    ids.add(hash);
    return hash;
  }
  const disks = list(b.disks, 16, (v) => {
    const d = object(v);
    keys(d, ["name", "device", "generation", "aggregate", "counters"]);
    const name = word(d.name),
      device = word(d.device, /^\d{1,10}:\d{1,10}$/);
    const generation = d.generation === null ? "" : counter(d.generation);
    return {
      id: id("disk", device, name, generation),
      name,
      device,
      aggregate: flag(d.aggregate),
      counters: counters(d.counters, 7),
    };
  });
  const interfaces = list(b.interfaces, 32, (v) => {
    const n = object(v);
    keys(n, [
      "name",
      "index",
      "kind",
      "up",
      "state",
      "mtu",
      "addresses",
      "counters",
    ]);
    const name = word(n.name),
      index = integer(n.index, 1, 4294967295);
    if (name === "lo") invalid();
    const kind = word(
      n.kind,
      /^(physical|wireless|bridge|bond|veth|tunnel|unknown)$/,
    );
    const addresses = list(n.addresses, 8, (a) => {
      const ip = str(a, 1, 45);
      return isIP(ip) ? ip : invalid();
    });
    return {
      id: id("net", String(index), name),
      name,
      index,
      kind,
      up: n.up === null ? null : flag(n.up),
      state: n.state === null ? null : word(n.state),
      mtu: n.mtu === null ? null : integer(n.mtu, 0, 4294967295),
      addresses,
      counters: counters(n.counters, 8),
    };
  });
  if (
    new Set(disks.map((d) => d.device)).size !== disks.length ||
    new Set(interfaces.map((n) => n.index)).size !== interfaces.length
  )
    invalid();
  return {
    seq,
    uptime,
    disks,
    interfaces,
    disks_truncated: flag(b.disks_truncated),
    interfaces_truncated: flag(b.interfaces_truncated),
  };
}
type Sample = ReturnType<typeof parse>;
type Raw = { id: string; name: string; counters: string[] };
function delta(r: Raw, before: Raw[], ms: number) {
  const previous = before.find((x) => x.id === r.id);
  if (!ms || !previous) return;
  const values = r.counters.map((s, i) =>
    Number(BigInt(s) - BigInt(previous.counters[i]!)),
  );
  if (values.every((v) => Number.isSafeInteger(v) && v >= 0)) return values;
}
const hostKeys = [
  "read_bytes_per_sec",
  "write_bytes_per_sec",
  "read_iops",
  "write_iops",
] as const;
function compute(device: string, s: Sample, at: number, old?: Sample) {
  const elapsed = old && s.seq === old.seq + 1 ? s.uptime - old.uptime : 0;
  const ms = elapsed >= 500 && elapsed <= 30000 ? elapsed : 0;
  const rows: MetricRecord[] = [];
  const disks = s.disks.map(({ counters, ...item }) => {
    const d = delta({ ...item, counters }, old?.disks ?? [], ms);
    const values = {
      read_bytes_per_sec: d ? (d[1]! * 512000) / ms : null,
      write_bytes_per_sec: d ? (d[4]! * 512000) / ms : null,
      read_iops: d ? (d[0]! * 1000) / ms : null,
      write_iops: d ? (d[3]! * 1000) / ms : null,
      read_ms: d?.[0] ? d[2]! / d[0] : null,
      write_ms: d?.[3] ? d[5]! / d[3] : null,
      busy_percent: d ? Math.min(100, (d[6]! * 100) / ms) : null,
    };
    rows.push({
      device,
      kind: "disks",
      id: item.id,
      name: item.name,
      ms,
      at,
      values,
    });
    return { ...item, ...values };
  });
  const base = disks.filter((d) => d.aggregate);
  if (
    base.length &&
    old &&
    !s.disks_truncated &&
    !old.disks_truncated &&
    base.every((d) => d.read_iops !== null) &&
    base.length === old.disks.filter((d) => d.aggregate).length
  ) {
    const values = Object.fromEntries(
      hostKeys.map((k) => [k, base.reduce((sum, d) => sum + d[k]!, 0)]),
    );
    rows.push({ device, kind: "host", id: "", name: "", ms, at, values });
  }
  const interfaces = s.interfaces.map(({ counters, ...item }) => {
    const d = delta({ ...item, counters }, old?.interfaces ?? [], ms);
    const values = {
      rx_bytes_per_sec: d ? (d[0]! * 1000) / ms : null,
      tx_bytes_per_sec: d ? (d[1]! * 1000) / ms : null,
      rx_packets_per_sec: d ? (d[2]! * 1000) / ms : null,
      tx_packets_per_sec: d ? (d[3]! * 1000) / ms : null,
      rx_errors: d?.[4] ?? null,
      tx_errors: d?.[5] ?? null,
      rx_dropped: d?.[6] ?? null,
      tx_dropped: d?.[7] ?? null,
    };
    rows.push({
      device,
      kind: "interfaces",
      id: item.id,
      name: item.name,
      ms,
      at,
      values,
      bytes: d
        ? { rx_bytes_per_sec: d[0]!, tx_bytes_per_sec: d[1]! }
        : undefined,
    });
    return {
      ...item,
      ...values,
      rx_bytes: counters[0]!,
      tx_bytes: counters[1]!,
      rx_packets: counters[2]!,
      tx_packets: counters[3]!,
      rx_errors_total: counters[4]!,
      tx_errors_total: counters[5]!,
      rx_dropped_total: counters[6]!,
      tx_dropped_total: counters[7]!,
    };
  });
  return {
    rows,
    view: {
      disks: { items: disks, truncated: s.disks_truncated },
      interfaces: { items: interfaces, truncated: s.interfaces_truncated },
    },
  };
}
export class ResourceSession {
  private previous?: Sample;
  private expected?: { seq: number; at: number };
  private latest?: ReturnType<typeof compute>["view"] & { at: number };
  expect(seq: number, at: number) {
    this.expected = { seq, at };
  }
  receive(device: string, value: unknown, now = Date.now()) {
    const pair = this.expected;
    if (
      !pair ||
      object(value).seq !== pair.seq ||
      now < pair.at ||
      now - pair.at > 5000
    )
      return [];
    const sample = parse(value);
    this.expected = undefined;
    const gap = this.latest ? pair.at - this.latest.at : 0;
    const { rows, view } = compute(
      device,
      sample,
      pair.at,
      gap > 0 && gap <= 30000 ? this.previous : undefined,
    );
    this.previous = sample;
    this.latest = { ...view, at: pair.at };
    return rows;
  }
  view(kind: "interfaces" | "disks", at: number | null) {
    return this.latest && this.latest.at === at ? this.latest[kind] : undefined;
  }
}
export function sshDetails(first: unknown, last: unknown) {
  return compute("", parse(last), 0, parse(first)).view;
}
