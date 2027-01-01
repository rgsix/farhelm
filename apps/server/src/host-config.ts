import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Store } from "./store.js";
import {
  ApiError,
  fail,
  integer,
  keys,
  object,
  str,
  type RateLimiter,
} from "./util.js";

const count = (v: unknown) => integer(v, 0, Number.MAX_SAFE_INTEGER);
function invalid(): never {
  fail(502, "INVALID_HOST_CONFIG_DATA");
}
function label(raw: unknown, max = 253) {
  const s = str(raw, 1, max);
  if (
    Buffer.byteLength(s) > max ||
    /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(s)
  )
    invalid();
  return s;
}
function list(raw: unknown, limit: number): unknown[] {
  if (!Array.isArray(raw) || raw.length > limit) invalid();
  return raw;
}

export function projectHostConfig(raw: unknown) {
  const data = object(raw);
  keys(data, ["hostname", "time", "swap"]);
  const h = object(data.hostname),
    t = object(data.time),
    s = object(data.swap);
  keys(h, ["current", "static_name"]);
  label(h.current);
  if (h.static_name !== null) label(h.static_name);
  keys(t, [
    "server_time_ms",
    "timezone",
    "utc_offset_seconds",
    "ntp_enabled",
    "ntp_synchronized",
    "ntp_service",
    "ntp_servers",
  ]);
  count(t.server_time_ms);
  if (
    t.timezone !== null &&
    !/^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/.test(label(t.timezone))
  )
    invalid();
  integer(t.utc_offset_seconds, -86400, 86400);
  for (const v of [t.ntp_enabled, t.ntp_synchronized])
    if (v !== null && typeof v !== "boolean") invalid();
  if (![null, "chrony", "ntpd", "systemd-timesyncd"].includes(t.ntp_service))
    invalid();
  const servers = list(t.ntp_servers, 16).map((v) => label(v).toLowerCase());
  if (
    new Set(servers).size !== servers.length ||
    servers.some((v) => /\s/.test(v))
  )
    invalid();
  keys(s, [
    "total_bytes",
    "free_bytes",
    "used_bytes",
    "swappiness",
    "root_available_bytes",
    "entries",
  ]);
  if (count(s.total_bytes) - count(s.free_bytes) !== count(s.used_bytes))
    invalid();
  if (s.swappiness !== null) integer(s.swappiness, 0, 200);
  if (s.root_available_bytes !== null) count(s.root_available_bytes);
  for (const row of list(s.entries, 32)) {
    const e = object(row);
    keys(e, ["filename", "kind", "size_bytes", "used_bytes", "priority"]);
    label(e.filename, 512);
    if (
      !["file", "partition"].includes(e.kind) ||
      count(e.used_bytes) > count(e.size_bytes)
    )
      invalid();
    integer(e.priority, -2147483648, 2147483647);
  }
  return { hostname: h, time: t, swap: s };
}

export class HostConfigSession {
  private pending = new Map<
    string,
    (data?: unknown, error?: ApiError) => void
  >();
  private closed = false;
  constructor(private send: (body: { request_id: string }) => boolean) {}
  request() {
    if (this.closed) fail(409, "AGENT_OFFLINE");
    if (this.pending.size >= 4) fail(429, "HOST_CONFIG_BUSY");
    const request_id = randomUUID();
    return new Promise<ReturnType<typeof projectHostConfig>>(
      (resolve, reject) => {
        const timer = setTimeout(
          () => finish(undefined, new ApiError(504, "HOST_CONFIG_TIMEOUT")),
          8000,
        );
        const finish = (data?: unknown, error?: ApiError) => {
          clearTimeout(timer);
          this.pending.delete(request_id);
          if (error) return reject(error);
          try {
            const r = object(data);
            if ("error" in r) {
              keys(r, ["error"]);
              if (r.error === "HOST_CONFIG_TIMEOUT")
                return reject(new ApiError(504, r.error));
              if (r.error === "HOST_CONFIG_READ_FAILED")
                return reject(new ApiError(502, r.error));
              invalid();
            }
            resolve(projectHostConfig(r));
          } catch {
            reject(new ApiError(502, "INVALID_HOST_CONFIG_DATA"));
          }
        };
        this.pending.set(request_id, finish);
        if (!this.send({ request_id }))
          finish(undefined, new ApiError(409, "AGENT_OFFLINE"));
      },
    );
  }
  receive(body: Record<string, unknown>) {
    keys(body, ["request_id", "data"]);
    this.pending.get(str(body.request_id, 36, 36))?.(body.data);
  }
  close() {
    this.closed = true;
    for (const finish of this.pending.values())
      finish(undefined, new ApiError(409, "AGENT_OFFLINE"));
  }
}

export function registerHostConfig(
  app: FastifyInstance,
  d: {
    store: Store;
    rate: RateLimiter;
    access(req: FastifyRequest): {
      id: string;
      user: { id: string };
      device: { connection_kind: string };
    };
    revalidate(req: FastifyRequest): void;
    session(id: string): HostConfigSession | undefined;
  },
) {
  app.get("/api/v1/devices/:id/host-config", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const { id, user, device } = d.access(req);
    keys(object(req.query), []);
    d.rate.check("host-config-read:" + user.id, 120);
    if (device.connection_kind === "ssh")
      fail(409, "HOST_CONFIG_AGENT_REQUIRED");
    d.store.audit("host_config.read", user.id, id, null, {});
    const session = d.session(id);
    if (!session) fail(409, "HOST_CONFIG_AGENT_UPDATE_REQUIRED");
    const data = await session.request();
    d.revalidate(req);
    if (d.access(req).user.id !== user.id || d.session(id) !== session)
      fail(409, "AGENT_OFFLINE");
    return { v: 1, ...data };
  });
}
