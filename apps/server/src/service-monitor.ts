import { AlertStore } from "./alert-store.js";
import { spec } from "./alert-rules.js";
import type { ServiceSession } from "./service-session.js";
import { integer, keys, object, str, fail } from "./util.js";
interface Batch {
  service: ServiceSession;
  signature: string;
  due: number;
  running: boolean;
  history: Map<string, { at: number; count: number }[]>;
}
export function parseWatch(data: Record<string, unknown>, units: string[]) {
  keys(data, ["watch"]);
  if (!Array.isArray(data.watch) || data.watch.length !== units.length)
    fail(400, "INVALID_SERVICE_DATA");
  return data.watch.map((raw, i) => {
    const r = object(raw);
    keys(r, ["unit", "state", "restarts"]);
    const state = str(r.state, 1, 12);
    if (
      r.unit !== units[i] ||
      !["active", "inactive", "failed", "unknown", "changing"].includes(state)
    )
      fail(400, "INVALID_SERVICE_DATA");
    return {
      unit: units[i]!,
      state,
      restarts:
        r.restarts === null
          ? null
          : integer(r.restarts, 0, Number.MAX_SAFE_INTEGER),
    };
  });
}
export class ServiceMonitor {
  private batches = new Map<string, Batch>();
  constructor(
    private engine: AlertStore,
    private session: (id: string) => ServiceSession | undefined,
    private boundChecks: (id: string) => Map<string, string>,
  ) {}
  private selected?: {
    rules: AlertStore["rules"];
    size: number;
    jobs: Map<string, Map<string, string[]>>;
  };
  private selection() {
    if (
      this.selected?.rules === this.engine.rules &&
      this.selected.size === this.engine.rules.length
    )
      return this.selected.jobs;
    const jobs = new Map<string, Map<string, string[]>>();
    for (const r of this.engine.rules) {
      if (!r.enabled || spec(r.kind).target !== "service") continue;
      const job = jobs.get(r.target) ?? new Map<string, string[]>();
      job.set(r.subject, [
        ...(job.get(r.subject) ?? []),
        r.id + "/" + r.revision,
      ]);
      jobs.set(r.target, job);
    }
    this.selected = {
      rules: this.engine.rules,
      size: this.engine.rules.length,
      jobs,
    };
    return jobs;
  }
  tick(now: number) {
    const selection = this.selection();
    for (const id of this.batches.keys())
      if (!selection.has(id) || !this.session(id)) this.batches.delete(id);
    let busy = [...this.batches.values()].filter((b) => b.running).length;
    for (const [id, job] of selection) {
      if (busy >= 16) break;
      const service = this.session(id);
      if (!service) continue;
      const signature = JSON.stringify([...job]);
      let batch = this.batches.get(id);
      if (
        !batch ||
        batch.service !== service ||
        batch.signature !== signature
      ) {
        batch = {
          service,
          signature,
          due: now,
          running: false,
          history: new Map(),
        };
        this.batches.set(id, batch);
      }
      if (batch.running || now < batch.due) continue;
      const units = [...job.keys()];
      batch.due = now + 30000;
      batch.running = true;
      busy++;
      void this.read(id, batch, units)
        .catch(() =>
          this.engine.guard(() => {
            throw Error("service monitor");
          }),
        )
        .finally(() => {
          batch!.running = false;
        });
    }
  }
  private async read(device: string, batch: Batch, units: string[]) {
    const rows = await batch.service
      .request({ kind: "watch", units })
      .then((data) => parseWatch(data, units))
      .catch(() =>
        units.map((unit) => ({ unit, state: "unknown", restarts: null })),
      );
    const at = Date.now();
    if (
      this.session(device) !== batch.service ||
      this.batches.get(device) !== batch ||
      JSON.stringify([...(this.selection().get(device) ?? [])]) !==
        batch.signature
    )
      return;
    const checks = this.boundChecks(device);
    for (const { unit, state, restarts } of rows) {
      const base = {
        at,
        expires: at + 65000,
        subject: unit,
        label: unit,
        device,
        reason: state,
      };
      const check = checks.get(unit);
      const managed = check && this.engine.match(device, "health", check);
      this.engine.sample({
        ...base,
        kind: "service_gap",
        value: state === "unknown" ? 1 : 0,
      });
      if (!managed)
        this.engine.sample({
          ...base,
          kind: "service",
          value:
            state === "active"
              ? 0
              : ["inactive", "failed"].includes(state)
                ? 1
                : null,
        });
      else
        this.engine.reconcile(
          at,
          (t) =>
            t.device !== device ||
            t.subject !== unit ||
            t.rule.kind !== "service",
        );
      const old = batch.history.get(unit) ?? [],
        last = old.at(-1);
      const points =
        last &&
        restarts !== null &&
        last.count <= restarts &&
        at - last.at < 65000
          ? old.filter((r) => at - r.at <= 900000)
          : [];
      const first = points[0];
      if (restarts !== null) points.push({ at, count: restarts });
      batch.history.set(unit, points);
      this.engine.sample({
        ...base,
        kind: "restarts",
        value: first && restarts !== null ? restarts - first.count : null,
      });
    }
  }
}
