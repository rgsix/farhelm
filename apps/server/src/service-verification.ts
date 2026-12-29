import { randomUUID } from "node:crypto";
import { serviceDetail, type ServiceSession } from "./service-session.js";
import { canonical, fail, integer, keys, object, str } from "./util.js";
import type { ServiceOptions, ServicePolicy } from "./service-policy.js";
type Binding = ReturnType<ServicePolicy["binding"]>;
export type Origin = {
  session: ServiceSession;
  authorized(): boolean;
  binding: Binding;
};
type Check = { id: string; name: string; probe: { kind: string } };
export function verificationResults(
  raw: Record<string, unknown>,
  task_id: string,
  run_id: string,
  revision: number,
  checks: Check[],
) {
  keys(raw, ["task_id", "run_id", "revision", "results"]);
  if (
    raw.task_id !== task_id ||
    raw.run_id !== run_id ||
    raw.revision !== revision ||
    !Array.isArray(raw.results) ||
    raw.results.length !== checks.length
  )
    fail(409, "SERVICE_CHANGED");
  const results = raw.results;
  return checks.map((check, i) => {
    const r = object(results[i]);
    keys(r, ["check_id", "healthy", "duration_ms", "reason"]);
    if (
      r.check_id !== check.id ||
      !(r.healthy === null || typeof r.healthy === "boolean") ||
      !/^[A-Z0-9_]+$/.test(str(r.reason, 1, 64))
    )
      fail(409, "INVALID_SERVICE_DATA");
    return {
      id: check.id,
      name: check.name,
      kind: check.probe.kind,
      healthy: r.healthy as boolean | null,
      reason: String(r.reason),
      duration_ms: integer(r.duration_ms, 0, 30000),
    };
  });
}
export function businessState(
  results: { healthy: boolean | null; kind: string }[],
) {
  const probes = results.filter((c) => c.kind === "http" || c.kind === "tcp");
  return !probes.length
    ? "unverified"
    : probes.some((c) => c.healthy === false)
      ? "unhealthy"
      : probes.every((c) => c.healthy === true)
        ? "passed"
        : "unverified";
}
const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
export function verification(d: ServiceOptions, p: ServicePolicy) {
  const { db } = d.store;
  // A platform restart loses the original connection. Never schedule new probes on a replacement.
  db.prepare(
    "UPDATE service_operations SET verification_json=json_set(verification_json,'$.status','unverified','$.reason','connection') WHERE json_extract(verification_json,'$.status')='checking'",
  ).run();
  return async (
    task: string,
    id: string,
    unit: string,
    op: string,
    origin: Origin,
  ) => {
    const { binding, session } = origin,
      attempts: unknown[] = [];
    let observed: { active: string; sub: string; at: number } | null = null;
    function save(status: string, reason: string) {
      db.prepare(
        "UPDATE service_operations SET verification_json=? WHERE task_id=? AND json_extract(verification_json,'$.status')='checking'",
      ).run(canonical({ status, reason, attempts, observed }), task);
    }
    const valid = () =>
      origin.authorized() &&
      d.session(id) === session &&
      !db
        .prepare(
          "SELECT 1 FROM service_operations WHERE device_id=? AND unit=? AND created_at>(SELECT created_at FROM service_operations WHERE task_id=?)",
        )
        .get(id, unit, task);
    const configuration = () =>
      canonical(p.binding(id, unit)) === canonical(binding) && !binding.stale;
    async function read() {
      const result = serviceDetail(
        await session.request({ kind: "detail", unit }),
        unit,
      );
      if (!valid()) fail(409, "SERVICE_CHANGED");
      observed = {
        active: result.active,
        sub: result.sub,
        at: result.checked_at,
      };
      return result;
    }
    try {
      await delay(2000);
      if (!valid()) return save("unverified", "connection");
      const after = await read();
      if (op === "stop")
        return save(
          after.active === "inactive" ? "stopped" : "service_failed",
          "stop",
        );
      if (after.active !== "active") return save("service_failed", "state");
      if (!configuration()) return save("unverified", "configuration");
      if (!session.verify || !binding.ids.length)
        return save("unverified", "no_checks");
      const config = d.health.snapshot(id);
      const checks = binding.ids.map(
        (key) =>
          config.checks.find((c) => c.id === key && c.enabled) ??
          fail(409, "SERVICE_CHANGED"),
      );
      for (let i = 0; i < 2; i++) {
        if (i) await delay(3000);
        if (!valid() || !configuration())
          return save("unverified", "configuration");
        const run_id = randomUUID(),
          at = Date.now();
        const response = await session.request(
          {
            kind: "verify",
            task_id: task,
            run_id,
            revision: binding.health_revision,
            ids: binding.ids,
          },
          34000,
        );
        if (!valid() || !configuration())
          return save("unverified", "configuration");
        const results = verificationResults(
          response,
          task,
          run_id,
          binding.health_revision,
          checks,
        );
        attempts.push({ run_id, at, results });
        save("checking", "probe");
        const state = await read();
        if (state.active !== "active" || state.invocation !== after.invocation)
          return save("service_failed", "changed");
        if (!configuration()) return save("unverified", "configuration");
        const status = businessState(results);
        if (i === 1 || status !== "unhealthy")
          return save(
            status,
            status === "unverified" ? "no_business" : "probe",
          );
      }
    } catch {
      save("unverified", "interrupted");
    }
  };
}
