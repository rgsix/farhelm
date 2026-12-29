import { isIP } from "node:net";
import { fail, integer, keys, object, str } from "./util.js";
import type { MetricRecord } from "./metric-history.js";

const gauges = ["curr_estab", "time_wait"];
const increments = [
  "active_opens",
  "passive_opens",
  "failures",
  "retransmits",
  "udp_in",
  "udp_out",
  "udp_errors",
];
export const networkMetrics = [...gauges, ...increments];
export function invalidNetwork(): never {
  fail(400, "INVALID_NETWORK_REPORT");
}
export function networkList<T>(
  v: unknown,
  n: number,
  parse: (x: unknown) => T,
) {
  if (!Array.isArray(v) || v.length > n) invalidNetwork();
  return v.map(parse);
}
export function ip(value: unknown) {
  const s = str(value, 1, 45);
  if (!isIP(s) || s.includes("%")) invalidNetwork();
  return s;
}
function parse(input: unknown) {
  const b = object(input);
  keys(b, ["links", "partial", "routes", "routes_partial", "source", "stats"]);
  if (typeof b.partial !== "boolean" || typeof b.routes_partial !== "boolean")
    invalidNetwork();
  const links = networkList(b.links, 32, (x) => {
    const l = object(x);
    keys(l, ["name", "index", "addresses", "mac", "speed_mbps", "duplex"]);
    if (
      !/^[\w.:-]+$/.test(str(l.name, 1, 64)) ||
      (l.mac !== null &&
        !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(str(l.mac, 17, 17))) ||
      ![null, "full", "half"].includes(l.duplex)
    )
      invalidNetwork();
    const addresses = networkList(l.addresses, 8, (x) => {
      const s = str(x, 3, 49);
      const [a, p, ...extra] = s.split("/");
      if (
        extra.length ||
        !p ||
        !/^\d{1,3}$/.test(p) ||
        Number(p) > (isIP(ip(a)) === 4 ? 32 : 128)
      )
        invalidNetwork();
      return s;
    });
    return {
      name: l.name,
      index: integer(l.index, 1, 2147483647),
      addresses,
      mac: l.mac,
      speed_mbps:
        l.speed_mbps === null ? null : integer(l.speed_mbps, 1, 10000000),
      duplex: l.duplex,
    };
  });
  const routes = networkList(b.routes, 64, (x) => {
    const r = object(x);
    keys(r, ["family", "gateway", "index", "metric", "table"]);
    if (
      ![4, 6].includes(r.family) ||
      (r.gateway !== null && isIP(ip(r.gateway)) !== r.family)
    )
      invalidNetwork();
    return {
      family: r.family,
      index: integer(r.index, 1, 2147483647),
      gateway: r.gateway,
      metric: integer(r.metric, 0, 4294967295),
      table: integer(r.table, 0, 4294967295),
    };
  });
  const stats = object(b.stats);
  keys(stats, networkMetrics);
  for (const k of networkMetrics) {
    const n = stats[k];
    if (
      n !== null &&
      (!/^(0|[1-9]\d{0,19})$/.test(str(n, 1, 20)) ||
        BigInt(n) > 18446744073709551615n)
    )
      invalidNetwork();
  }
  return {
    links,
    routes,
    partial: b.partial,
    routes_partial: b.routes_partial,
    source: b.source === null ? null : ip(b.source),
    stats: stats as Record<string, string | null>,
  };
}
export class NetworkDetails {
  latest?: ReturnType<typeof parse> & { checked_at: number };
  receive(
    device: string,
    input: unknown,
    at = Date.now(),
  ): MetricRecord | undefined {
    const prev = this.latest;
    if (prev && at - prev.checked_at < 10000) return;
    const current = parse(input);
    this.latest = { ...current, checked_at: at };
    const ms = prev && at - prev.checked_at <= 45000 ? at - prev.checked_at : 0;
    const values: MetricRecord["values"] = {},
      deltas: Record<string, number> = {};
    for (const k of networkMetrics) {
      const a = prev?.stats[k],
        b = current.stats[k];
      if (b == null) continue;
      if (gauges.includes(k)) {
        if (Number.isSafeInteger(Number(b))) values[k] = Number(b);
      } else if (ms && a != null) {
        const d = Number(BigInt(b) - BigInt(a));
        if (Number.isSafeInteger(d) && d >= 0) {
          values[k] = (d * 1000) / ms;
          deltas[k] = d;
        }
      }
    }
    return {
      device,
      kind: "network",
      id: "",
      name: "",
      at,
      ms,
      values,
      deltas,
    };
  }
}
