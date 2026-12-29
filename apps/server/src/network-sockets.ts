import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { ApiError, fail, integer, keys, object, str } from "./util.js";
import {
  ip,
  invalidNetwork as invalid,
  networkList,
} from "./network-details.js";
import { processRef } from "./processes.js";
import type { User } from "./types.js";
import { hasPermission } from "./permissions.js";

const maxBytes = 16 * 1024 * 1024;
const states = [
  "OTHER",
  "ESTABLISHED",
  "SYN_SENT",
  "SYN_RECV",
  "FIN_WAIT1",
  "FIN_WAIT2",
  "TIME_WAIT",
  "CLOSE",
  "CLOSE_WAIT",
  "LAST_ACK",
  "LISTEN",
  "CLOSING",
  "SYN_RECV",
];
export const socketViews = [
  "listeners",
  "connections/summary",
  "connections/ports",
  "connections/processes",
  "connections/peers",
] as const;
export type View = (typeof socketViews)[number];
function label(v: unknown, n: number) {
  const s = str(v, 0, n);
  return /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(s) ? invalid() : s;
}
function owner(x: unknown) {
  const o = object(x);
  keys(o, ["pid", "name", "user", "service", "ref"]);
  return {
    pid: integer(o.pid, 1, 4194304),
    name: label(o.name, 64),
    user: label(o.user, 96),
    service: o.service === null ? null : label(o.service, 192),
    ref: processRef(o.ref),
  };
}
type Owner = ReturnType<typeof owner>;
function row(x: unknown, n: number, peers: boolean) {
  if (!Array.isArray(x) || x.length !== 9) invalid();
  const [p, a, l, s, r, t, q, b, o] = x;
  if (p !== 6 && p !== 17) invalid();
  const address = ip(a),
    family = isIP(address),
    port = integer(l, 1, 65535),
    tcp = p === 6,
    remote = integer(t, 0, peers ? 65535 : 1);
  const state = tcp
    ? (states[integer(s, 0, 255)] ?? "OTHER")
    : remote
      ? "CONNECTED"
      : "BOUND";
  if (!tcp) integer(s, 0, 255);
  if (peers && remote ? isIP(ip(r)) !== family : r !== null) invalid();
  if (state !== "LISTEN" && (q !== null || b !== null)) invalid();
  const u32 = (v: unknown) => (v === null ? null : integer(v, 0, 4294967295));
  const owners = networkList(o, 32, (k) => integer(k, 0, n - 1));
  if (new Set(owners).size !== owners.length) invalid();
  return {
    protocol: tcp ? "tcp" : "udp",
    address,
    family,
    port,
    state,
    peer: peers ? r : null,
    remote: peers ? remote : 0,
    queued: u32(q),
    backlog: u32(b),
    owners,
  };
}
type Row = ReturnType<typeof row>;
export class Snapshot {
  id: string = randomUUID();
  at = Date.now();
  bytes = 0;
  people: Owner[] = [];
  sockets: Row[] = [];
  failed: string[] = [];
  denied = false;
  partial = false;
  truncated = false;
  elapsed = 0;
  constructor(
    readonly peers: boolean,
    readonly source: "agent" | "ssh" = "agent",
  ) {}
  add(kind: "owners" | "sockets", rows: unknown) {
    if (kind === "owners") {
      if (this.sockets.length || this.people.length >= 8192) invalid();
      this.people.push(
        ...networkList(rows, Math.min(1024, 8192 - this.people.length), owner),
      );
    } else
      this.sockets.push(
        ...networkList(rows, Math.min(1024, 65536 - this.sockets.length), (x) =>
          row(x, this.people.length, this.peers),
        ),
      );
  }
}
type Pending = {
  snap: Snapshot;
  seq: number;
  promise: Promise<Snapshot>;
  finish: (error?: ApiError) => void;
};
export class SocketSession {
  private cache: Snapshot[] = [];
  private job?: Pending;
  private next = 0;
  constructor(private send: (data: unknown) => boolean) {}
  expire() {
    this.cache = this.cache.filter((s) => Date.now() - s.at < 60000);
  }
  read(peers: boolean, id?: string) {
    this.expire();
    const cached = this.cache.find(
      (s) =>
        (!peers || s.peers) && (id ? s.id === id : Date.now() - s.at < 4000),
    );
    if (cached) return Promise.resolve(cached);
    if (id) fail(409, "NETWORK_SNAPSHOT_EXPIRED");
    if (this.job) {
      if (peers && !this.job.snap.peers) fail(429, "NETWORK_BUSY");
      return this.job.promise;
    }
    if (Date.now() < this.next) fail(429, "NETWORK_BUSY");
    this.next = Date.now() + 1500;
    const snap = new Snapshot(peers);
    let resolve!: (s: Snapshot) => void, reject!: (error: ApiError) => void;
    const promise = new Promise<Snapshot>((ok, no) => {
      resolve = ok;
      reject = no;
    });
    const timer = setTimeout(
      () => finish(new ApiError(504, "NETWORK_TIMEOUT")),
      8000,
    );
    const finish = (error?: ApiError) => {
      clearTimeout(timer);
      this.job = undefined;
      if (error) {
        reject(error);
        return;
      }
      this.cache.unshift(snap);
      while (
        this.cache.length > 4 ||
        this.cache.reduce((n, s) => n + s.bytes, 0) > maxBytes
      )
        this.cache.pop();
      resolve(snap);
    };
    this.job = { snap, promise, finish, seq: 0 };
    if (!this.send({ request_id: snap.id, peers }))
      finish(new ApiError(409, "AGENT_OFFLINE"));
    return promise;
  }
  receive(b: Record<string, unknown>, size: number) {
    const job = this.job;
    if (!job || job.snap.id !== b.request_id) return;
    const s = job.snap;
    if (b.seq !== job.seq++ || job.seq > 320 || (s.bytes += size) > maxBytes)
      invalid();
    if (b.kind === "owners" || b.kind === "sockets") {
      keys(b, ["request_id", "seq", "kind", "rows"]);
      s.add(b.kind, b.rows);
      return;
    }
    keys(b, [
      "request_id",
      "seq",
      "kind",
      "failed",
      "denied",
      "partial",
      "truncated",
      "elapsed_ms",
    ]);
    if (
      b.kind !== "end" ||
      typeof b.denied !== "boolean" ||
      typeof b.partial !== "boolean" ||
      typeof b.truncated !== "boolean"
    )
      invalid();
    s.failed = networkList(b.failed, 4, (x) =>
      typeof x === "string" && ["tcp4", "tcp6", "udp4", "udp6"].includes(x)
        ? x
        : invalid(),
    );
    s.partial = b.partial;
    s.denied = b.denied;
    s.truncated = b.truncated;
    s.elapsed = integer(b.elapsed_ms, 0, 60000);
    job.finish();
  }
  close() {
    this.cache = [];
    this.job?.finish(new ApiError(409, "AGENT_OFFLINE"));
  }
}
function allowed(user: User, view: View) {
  if (
    !hasPermission(user, "network.inspect") ||
    !hasPermission(user, "devices.read") ||
    (view === "connections/peers" &&
      (user.api_token_id || !hasPermission(user, "network.peers"))) ||
    (view === "connections/processes" && !hasPermission(user, "processes.read"))
  )
    fail(403, "PERMISSION_DENIED");
}
export function socketQuery(
  user: User,
  view: View,
  input: unknown,
  ref?: string,
) {
  allowed(user, view);
  const q = object(input);
  keys(q, [
    "snapshot",
    "port",
    "state",
    "protocol",
    "family",
    "scope",
    "q",
    "limit",
    "page",
    "sort",
    "desc",
  ]);
  const bad = (): never => fail(400, "INVALID_NETWORK_QUERY");
  const number = (v: unknown, min: number, max: number, fallback: number) =>
    v === undefined
      ? fallback
      : typeof v === "string" && /^[1-9]\d{0,5}$/.test(v)
        ? integer(Number(v), min, max)
        : bad();
  const limit = number(q.limit, 20, 100, 20);
  if (
    ![20, 50, 100].includes(limit) ||
    (q.snapshot !== undefined &&
      !/^[a-f0-9-]{36}$/.test(str(q.snapshot, 36, 36))) ||
    (ref !== undefined && (!q.snapshot || !/^s\d{1,5}$/.test(ref)))
  )
    bad();
  const option = (v: unknown, set: string[], fallback = "") =>
    v === undefined
      ? fallback
      : typeof v === "string" && set.includes(v)
        ? v
        : bad();
  return {
    view,
    ref,
    snapshot: q.snapshot as string | undefined,
    limit,
    page: number(q.page, 1, 65536, 1),
    port: number(q.port, 1, 65535, 0),
    state: option(q.state, [...states, "CONNECTED", "BOUND"]),
    protocol: option(q.protocol, ["tcp", "udp"]),
    family: option(q.family, ["4", "6"]),
    scope: option(q.scope, ["loopback", "wildcard", "specific"]),
    q: q.q === undefined ? "" : str(q.q, 0, 80).toLowerCase(),
    sort: option(
      q.sort,
      ["port", "count", "address"],
      view === "listeners" ? "port" : "count",
    ),
    desc: option(q.desc, ["0", "1"], view === "listeners" ? "0" : "1") === "1",
  };
}
function scope(r: Row) {
  return r.address === "::" || r.address === "0.0.0.0"
    ? "wildcard"
    : r.address === "::1" || r.address.startsWith("127.")
      ? "loopback"
      : "specific";
}
function increment(counts: Record<string, number>, key: string) {
  counts[key] = (counts[key] ?? 0) + 1;
}
type Bucket = {
  label: string;
  port: number;
  protocol: string;
  count: number;
  states: Record<string, number>;
  owner?: Owner;
};
export function projectSockets(
  s: Snapshot,
  user: User,
  q: ReturnType<typeof socketQuery>,
) {
  allowed(user, q.view);
  const processes = hasPermission(user, "processes.read"),
    services = hasPermission(user, "services.read"),
    peers = q.view === "connections/peers";
  if (peers && !s.peers) fail(409, "NETWORK_PEERS_UNAVAILABLE");
  const visible = s.people.map((o) => ({
    ...o,
    service: services ? o.service : null,
  }));
  const counts: Record<string, number> = {},
    endpoints = new Set<string>(),
    ports = new Map<string, Bucket>(),
    groups = new Map<string, Bucket>();
  const listeners: { row: Row; ref: string }[] = [];
  let tcp = 0,
    udp = 0;
  const add = (
    m: Map<string, Bucket>,
    key: string,
    r: Row,
    label: string,
    port: number,
    owner?: Owner,
  ) => {
    let b = m.get(key);
    if (!b) {
      b = {
        label,
        port,
        protocol: r.protocol,
        count: 0,
        states: {},
        ...(owner ? { owner } : {}),
      };
      m.set(key, b);
    }
    b.count++;
    increment(b.states, r.state);
  };
  for (const [i, r] of s.sockets.entries()) {
    if (
      (q.port && q.port !== r.port) ||
      (q.family && String(r.family) !== q.family) ||
      (q.protocol && q.protocol !== r.protocol) ||
      (q.scope && q.scope !== scope(r))
    )
      continue;
    const udpRow = r.protocol === "udp";
    if (r.state === "LISTEN" || udpRow) {
      if (udpRow) udp++;
      else tcp++;
      endpoints.add([r.protocol, r.address, r.port].join("/"));
      if (
        q.view === "listeners" &&
        (!q.ref || q.ref === "s" + i) &&
        (!q.state || r.state === q.state)
      ) {
        if (
          q.q &&
          ![
            String(r.port),
            r.address,
            ...r.owners.flatMap((k) => [
              ...(processes ? [visible[k]!.name, String(visible[k]!.pid)] : []),
              visible[k]!.service ?? "",
            ]),
          ].some((t) => t.toLowerCase().includes(q.q))
        )
          continue;
        listeners.push({ row: r, ref: "s" + i });
      }
      if (!udpRow) continue;
    }
    if (q.state && r.state !== q.state) continue;
    increment(counts, r.state);
    add(ports, r.protocol + r.port, r, String(r.port), r.port);
    if (peers && r.peer)
      add(
        groups,
        [r.protocol, r.peer, r.remote].join("/"),
        r,
        r.peer,
        r.remote,
      );
    if (q.view === "connections/processes") {
      const o = r.owners.length === 1 ? visible[r.owners[0]!]! : undefined;
      const name = o?.name ?? (r.owners.length ? "共享" : "未知");
      add(groups, r.protocol + (o?.ref ?? name), r, name, 0, o);
    }
  }
  if (q.ref && !listeners.length) fail(404, "LISTENER_NOT_FOUND");
  const desc = q.desc ? -1 : 1,
    offset = q.ref ? 0 : (q.page - 1) * q.limit;
  const page = <T>(a: T[]) => a.slice(offset, offset + q.limit);
  const bucket = (r: Row) => ports.get(r.protocol + r.port);
  const items =
    q.view === "listeners"
      ? page(
          listeners.sort(
            ({ row: a }, { row: b }) =>
              desc *
              (q.sort === "count"
                ? (bucket(a)?.count ?? 0) - (bucket(b)?.count ?? 0)
                : q.sort === "address"
                  ? a.address.localeCompare(b.address)
                  : a.port - b.port),
          ),
        ).map(({ row: r, ref }) => {
          const owners = r.owners.map((i) => visible[i]!);
          return {
            ref,
            protocol: r.protocol,
            address: r.address,
            family: r.family,
            port: r.port,
            state: r.state,
            scope: scope(r),
            queued: r.queued,
            backlog: r.backlog,
            states: bucket(r)?.states ?? {},
            count: bucket(r)?.count ?? 0,
            owners: processes ? owners : [],
            services: [
              ...new Set(owners.flatMap((o) => (o.service ? [o.service] : []))),
            ],
            ownership: !processes
              ? "hidden"
              : owners.length > 1
                ? "shared"
                : owners.length
                  ? "identified"
                  : s.denied
                    ? "restricted"
                    : s.partial
                      ? "partial"
                      : "unknown",
          };
        })
      : [];
  const values = [
    ...(q.view === "connections/ports" || q.view === "connections/summary"
      ? ports
      : groups
    ).values(),
  ];
  const ranked =
    q.view === "listeners"
      ? []
      : page(
          values.sort(
            (a, b) =>
              desc *
              (q.sort === "count"
                ? a.count - b.count
                : q.sort === "port"
                  ? a.port - b.port
                  : a.label.localeCompare(b.label)),
          ),
        );
  return {
    v: 1,
    source: s.source,
    snapshot: s.id,
    checked_at: s.at,
    elapsed_ms: s.elapsed,
    failed: s.failed,
    truncated: s.truncated,
    observed: s.sockets.length,
    owners_partial: processes && (s.denied || s.partial),
    tcp_listen: tcp,
    udp_bound: udp,
    endpoints: endpoints.size,
    counts,
    total: q.view === "listeners" ? listeners.length : values.length,
    page: q.page,
    limit: q.limit,
    items,
    ranked,
  };
}
