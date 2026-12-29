import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { invalidNetwork, networkList } from "./network-details.js";
import type { ProbeConfig } from "./network-probes.js";
import type { HealthCheck } from "./health.js";
import { hasPermission } from "./permissions.js";
import type { Store } from "./store.js";
import type { User } from "./types.js";
import {
  fail,
  integer,
  keys,
  object,
  str,
  version,
  type RateLimiter,
} from "./util.js";
const phases = ["dns", "tcp", "tls", "http", "health"];
const reasons: Record<string, string[]> = {
  dns: ["OK", "DNS_FAILED"],
  tcp: ["OK", "CONNECT_FAILED"],
  tls: ["OK", "TLS_FAILED"],
  http: ["HTTP_RESPONSE", "HTTP_REQUEST_FAILED"],
  health: [
    "OK",
    "HTTP_STATUS_MISMATCH",
    "HTTP_BODY_LIMIT",
    "HTTP_BODY_MISMATCH",
    "HTTP_BODY_FAILED",
  ],
};
export function parseStages(data: unknown) {
  let last = -1,
    failed = false;
  return networkList(data, 5, (x) => {
    const s = object(x);
    keys(s, ["stage", "ok", "duration_ms", "reason", "status", "expires_at"]);
    const stage = str(s.stage, 1, 6),
      index = phases.indexOf(stage),
      reason = str(s.reason, 1, 32);
    if (
      (s.expires_at !== undefined && (stage !== "tls" || !s.ok)) ||
      failed ||
      index <= last ||
      !reasons[stage]?.includes(reason) ||
      typeof s.ok !== "boolean" ||
      s.ok !== ["OK", "HTTP_RESPONSE"].includes(reason) ||
      (stage === "http" && s.ok) !== (s.status !== null)
    )
      invalidNetwork();
    last = index;
    failed = !s.ok;
    return {
      stage,
      ...(s.expires_at === undefined
        ? {}
        : { expires_at: integer(s.expires_at, 1, 253402300799999) }),
      ok: s.ok,
      reason,
      duration_ms: integer(s.duration_ms, 0, 15000),
      status: s.status === null ? null : integer(s.status, 100, 599),
    };
  });
}
type Result = { state: string; stages: ReturnType<typeof parseStages> };
export class DiagnosticSession {
  private active?: {
    id: string;
    plan: ReturnType<typeof diagnosticTarget>;
    done: (r: Result) => void;
  };
  constructor(private send: (body: unknown) => boolean) {}
  get busy() {
    return !!this.active;
  }
  run(id: string, plan: ReturnType<typeof diagnosticTarget>) {
    if (this.active) fail(429, "NETWORK_BUSY");
    return new Promise<Result>((resolve) => {
      const done = (r: Result) => {
        clearTimeout(timer);
        this.active = undefined;
        resolve(r);
      };
      const timer = setTimeout(
        () => done({ state: "unknown", stages: [] }),
        15000,
      );
      this.active = { id, plan, done };
      const { kind, target, revision } = plan;
      if (!this.send({ request_id: id, kind, target, revision }))
        done({ state: "unknown", stages: [] });
    });
  }
  receive(b: Record<string, unknown>) {
    if (!this.active || this.active.id !== b.request_id) return;
    keys(b, ["request_id", "state", "stages"]);
    const state = str(b.state, 1, 20),
      stages = parseStages(b.stages);
    const { phases, expected } = this.active.plan;
    const last = stages.at(-1);
    const http = stages.find((s) => s.stage === "http");
    if (
      !["complete", "timeout", "unavailable", "changed"].includes(state) ||
      stages.some((s, i) => s.stage !== phases[i]) ||
      (last?.stage === "health" &&
        (http
          ? (http.status !== expected) !==
            (last.reason === "HTTP_STATUS_MISMATCH")
          : !last.ok)) ||
      (state === "complete" &&
        (!last || (last.ok && stages.length !== phases.length))) ||
      (state === "changed" && stages.length)
    )
      invalidNetwork();
    this.active.done({ state, stages });
  }
  close() {
    this.active?.done({ state: "unknown", stages: [] });
  }
}
export function diagnosticTarget(
  input: unknown,
  user: User,
  probe: ProbeConfig,
  health: { revision: number; checks: HealthCheck[] },
) {
  const b = object(input);
  keys(b, ["v", "kind", "target", "revision"]);
  version(b);
  if (user.api_token_id || !hasPermission(user, "network.diagnose"))
    fail(403, "PERMISSION_DENIED");
  const kind = str(b.kind, 1, 6),
    target = str(b.target, 1, 36),
    revision = integer(b.revision, 1, Number.MAX_SAFE_INTEGER);
  let address: string, protocol: string, expected: number | undefined;
  if (kind === "health") {
    if (!hasPermission(user, "health.manage")) fail(403, "PERMISSION_DENIED");
    const check = health.checks.find(
      (c) => c.enabled && c.id === target,
    )?.probe;
    if (revision !== health.revision || !check || check.kind === "systemd")
      fail(409, "NETWORK_CONFIG_CHANGED");
    if (check.kind === "http") {
      const url = new URL(check.url);
      address = url.hostname;
      protocol = url.protocol;
      expected = check.expected_status;
    } else {
      address = check.host;
      protocol = "tcp:";
    }
  } else if (kind === "probe") {
    if (
      !probe.enabled ||
      probe.revision !== revision ||
      !(/^[0-4]$/.test(target) && probe.targets[Number(target)])
    )
      fail(409, "NETWORK_CONFIG_CHANGED");
    const url = new URL(probe.targets[Number(target)]!);
    address = url.hostname;
    protocol = url.protocol;
  } else fail(400, "INVALID_NETWORK_TARGET");
  const phases = isIP(address.replace(/^\[|\]$/g, ""))
    ? ["tcp"]
    : ["dns", "tcp"];
  if (protocol === "https:") phases.push("tls");
  if (protocol !== "tcp:") phases.push("http");
  if (kind === "health") phases.push("health");
  return { kind, target, revision, phases, expected };
}
const path = "/api/v1/devices/:id/network/diagnostics";
export const day = 86400000;
export function registerDiagnostics(
  app: FastifyInstance,
  d: {
    store: Store;
    rate: RateLimiter;
    access: (req: FastifyRequest) => {
      id: string;
      user: User;
      session?: DiagnosticSession;
      online: boolean;
    };
    probe: (id: string) => ProbeConfig;
    health: (id: string) => { revision: number; checks: HealthCheck[] };
    storage: () => void;
  },
) {
  const db = d.store.db;
  function access(req: FastifyRequest) {
    const auth = d.access(req);
    if (auth.user.api_token_id) fail(403, "PERMISSION_DENIED");
    keys(object(req.query), []);
    return auth;
  }
  function runs(id: string, run?: string) {
    return db
      .prepare(
        "SELECT id,kind,revision,target,started_at,finished_at,state,stages FROM network_diagnostic_runs WHERE device_id=? AND started_at>=? AND (? IS NULL OR id=?) ORDER BY started_at DESC LIMIT 30",
      )
      .all(id, Date.now() - 7 * day, run ?? null, run ?? null)
      .map((r) => ({ ...r, stages: JSON.parse(String(r.stages)) }));
  }
  for (const suffix of ["", "/:run"])
    app.get(path + suffix, async (req, reply) => {
      const { id, session } = access(req);
      const run = (req.params as any).run;
      const items = runs(id, run);
      if (run && !items.length) fail(404, "NETWORK_RUN_NOT_FOUND");
      reply.header("Cache-Control", "no-store");
      return { v: 1, supported: !!session, items };
    });
  app.post(path, async (req, reply) => {
    const { id, user, session, online } = access(req);
    const current = (u: User) =>
      diagnosticTarget(req.body, u, d.probe(id), d.health(id));
    const params = current(user);
    if (!session)
      fail(409, online ? "NETWORK_AGENT_UPDATE_REQUIRED" : "AGENT_OFFLINE");
    if (session.busy) fail(429, "NETWORK_BUSY");
    d.rate.check("network-diagnose:" + id, 12);
    if (params.kind === "health") d.rate.check("health-run:" + id, 12);
    d.storage();
    const run = randomUUID();
    const audit = (state: string) =>
      d.store.audit("network.diagnostic", user.id, id, null, {
        run_id: run,
        kind: params.kind,
        revision: params.revision,
        state,
      });
    d.store.transaction(() => {
      db.prepare(
        "INSERT INTO network_diagnostic_runs VALUES(?,?,?,?,?,?,?,NULL,'running','[]')",
      ).run(
        run,
        id,
        user.id,
        params.kind,
        params.revision,
        params.target,
        Date.now(),
      );
      audit("running");
    });
    let result = await session.run(run, params);
    if (
      (params.kind === "health" ? d.health(id) : d.probe(id)).revision !==
      params.revision
    )
      result = { state: "changed", stages: [] };
    d.store.transaction(() => {
      db.prepare(
        "UPDATE network_diagnostic_runs SET state=?,stages=?,finished_at=? WHERE id=?",
      ).run(result.state, JSON.stringify(result.stages), Date.now(), run);
      audit(result.state);
    });
    const after = access(req);
    if (params.kind === "health" && !hasPermission(after.user, "health.manage"))
      fail(403, "PERMISSION_DENIED");
    reply.header("Cache-Control", "no-store");
    return { v: 1, supported: !!after.session, items: runs(id, run) };
  });
}
