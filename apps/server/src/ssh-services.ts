import { randomUUID } from "node:crypto";
import { ApiError, fail, hash, integer, object } from "./util.js";
import { quoteShellArgument } from "./terminal-shell.js";
import {
  serviceUnit,
  serviceDetail,
  serviceRow,
  ServiceSession,
  type Inventory,
  type ServiceRow,
} from "./service-session.js";
import { logText } from "./service-logs.js";
export type SshServiceRequest =
  | { kind: "inventory" }
  | { kind: "detail"; unit: string }
  | { kind: "logs"; unit: string; priority: number };
const fields =
  "Id,Description,LoadState,UnitFileState,ActiveState,SubState,MainPID,ActiveEnterTimestampMonotonic,MemoryCurrent,NRestarts,Type,User,Group,FragmentPath,Restart,Result,ExecMainStatus,ExecMainCode,CPUUsageNSec,MemoryPeak,MemoryMax,TasksCurrent,TasksMax";
export function serviceCommand(q: SshServiceRequest) {
  const prefix =
    "export LC_ALL=C PATH=/usr/bin:/bin SYSTEMD_COLORS=0; test -d /run/systemd/system || exit 2; ";
  let cmd: string;
  if (q.kind === "inventory")
    cmd =
      "systemctl list-units --no-pager --type=service --all --output=json && systemctl list-unit-files --no-pager --type=service --output=json";
  else if (q.kind === "detail")
    cmd =
      "cat /proc/uptime && systemctl show --no-pager --property=" +
      fields +
      " -- " +
      quoteShellArgument(serviceUnit(q.unit));
  else if (q.kind === "logs") {
    const unit = serviceUnit(q.unit),
      priority = integer(q.priority, 0, 7);
    cmd =
      "journalctl --system --no-pager --output=json --output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,_PID,UNIT --since '15 minutes ago' --reverse -n 100 --priority=0.." +
      priority +
      " " +
      quoteShellArgument("_SYSTEMD_UNIT=" + unit) +
      " + _PID=1 " +
      quoteShellArgument("UNIT=" + unit);
  } else fail(400, "INVALID_SERVICE_QUERY");
  return "/bin/sh -c " + quoteShellArgument(prefix + cmd);
}
const clean = (s: unknown, n = 48) =>
  typeof s === "string"
    ? [...s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, "")]
        .slice(0, n)
        .join("")
    : "";
export function parseServices(text: string): Inventory {
  const rows = new Map<string, ServiceRow>();
  let partial = false;
  const parts = text.trim().split(/\r?\n/);
  if (parts.length !== 2) fail(409, "SERVICE_READ_FAILED");
  for (const [i, part] of parts.entries()) {
    const data = JSON.parse(part);
    if (!Array.isArray(data)) fail(409, "SERVICE_READ_FAILED");
    for (const item of data) {
      const r = object(item);
      let unit: string;
      try {
        unit = serviceUnit(i === 0 ? r.unit : r.unit_file);
      } catch {
        partial = true;
        continue;
      }
      if (rows.size >= 4096 && !rows.has(unit)) {
        partial = true;
        continue;
      }
      const old = rows.get(unit);
      rows.set(
        unit,
        serviceRow({
          unit,
          description: old?.description ?? clean(r.description, 160),
          load: old?.load ?? (i ? "unloaded" : clean(r.load)),
          active: (old?.active ?? clean(r.active)) || "unknown",
          sub: (old?.sub ?? clean(r.sub)) || "unknown",
          file: i ? clean(r.state) : "unknown",
          pid: null,
          memory: null,
          restarts: null,
          started_at: null,
        }),
      );
    }
  }
  return {
    items: [...rows.values()],
    snapshot: randomUUID(),
    checked_at: Date.now(),
    partial,
  };
}
export function sshDetail(unit: string, text: string) {
  const [uptime, ...lines] = text.trim().split(/\r?\n/);
  const data = new Map<string, string>();
  for (const line of lines) {
    const i = line.indexOf("=");
    if (i > 0) data.set(line.slice(0, i), line.slice(i + 1));
  }
  const get = (k: string, n?: number) => clean(data.get(k), n);
  const n = (k: string) => {
    const raw = get(k);
    return /^\d+$/.test(raw) && Number.isSafeInteger(+raw) ? +raw : null;
  };
  if (get("Id", 200) !== unit || get("LoadState") === "not-found")
    fail(409, "SERVICE_NOT_FOUND");
  const stamp = n("ActiveEnterTimestampMonotonic"),
    now = Date.now(),
    age = Number(uptime?.split(" ")[0]) * 1000,
    cpu = n("CPUUsageNSec");
  return serviceDetail(
    {
      unit,
      checked_at: now,
      load: get("LoadState"),
      active: get("ActiveState"),
      sub: get("SubState"),
      file: get("UnitFileState"),
      description: get("Description", 160),
      pid: n("MainPID") || null,
      memory: n("MemoryCurrent"),
      restarts: n("NRestarts"),
      started_at:
        get("ActiveState") === "active" && stamp && age >= stamp / 1000
          ? Math.round(now - age + stamp / 1000)
          : null,
      kind: get("Type"),
      user: get("User", 64),
      group: get("Group", 64),
      path: get("FragmentPath", 512),
      restart: get("Restart"),
      result: get("Result"),
      exit_code: n("ExecMainCode"),
      exit_status: n("ExecMainStatus"),
      invocation: null,
      cpu_usec: cpu === null ? null : Math.floor(cpu / 1000),
      memory_peak: n("MemoryPeak"),
      memory_max: n("MemoryMax"),
      threads: n("TasksCurrent"),
      tasks_max: n("TasksMax"),
      processes: null,
      revision: null,
      blocked: "ssh",
      actions: [],
    },
    unit,
  );
}
export function sshLogs(
  unit: string,
  text: string,
  from: number,
  to: number,
  maxPriority = 7,
) {
  const entries = [];
  let bytes = 0,
    more = false;
  // With --since and a line limit older systemd releases may return the
  // earliest matching records. Request reverse order and prepend as we go.
  for (const line of text.trim().split(/\r?\n/)) {
    if (!line) continue;
    const r = object(JSON.parse(line));
    if (r._SYSTEMD_UNIT !== unit && !(r._PID === "1" && r.UNIT === unit))
      fail(409, "INVALID_SERVICE_DATA");
    const at = integer(
      Math.floor(Number(r.__REALTIME_TIMESTAMP) / 1000),
      0,
      Number.MAX_SAFE_INTEGER,
    );
    if (at < from || at > to) continue;
    let message =
      typeof r.MESSAGE === "string" ? r.MESSAGE : "[二进制或超长日志]";
    const long = Buffer.byteLength(message) > 4096;
    if (long) message = "[超长日志已隐藏]";
    const entry = {
      at,
      text: logText(message),
      truncated: long || typeof r.MESSAGE !== "string",
      pid: r._PID ? integer(Number(r._PID), 0, 4294967295) : null,
      priority: integer(Number(r.PRIORITY ?? 6), 0, maxPriority),
      id: hash(String(r.__CURSOR ?? line)),
    };
    bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (entries.length >= 100 || bytes > 32768) {
      more = true;
      break;
    }
    entries.unshift(entry);
  }
  return {
    entries,
    more: more || entries.length === 100,
    first: null,
    last: null,
  };
}
type Read = (id: string, q: SshServiceRequest) => Promise<string>;
export class SshServices extends ServiceSession {
  private snapshot?: Inventory;
  private collecting?: Promise<Inventory>;
  private running = 0;
  constructor(
    private id: string,
    private read: Read,
  ) {
    super(() => false, false, true);
  }
  private async capture<T>(q: SshServiceRequest, parse: (text: string) => T) {
    if (this.running >= 4) fail(429, "SERVICE_BUSY");
    this.running++;
    try {
      return parse(await this.read(this.id, q));
    } catch (e) {
      if (e instanceof ApiError) throw e;
      const code = e instanceof Error ? e.message : "";
      if (
        [
          "SSH_HOST_KEY_MISMATCH",
          "SSH_AUTH_FAILED",
          "SSH_CONNECT_FAILED",
          "SERVICE_OUTPUT_LIMIT",
          "DEVICE_CONNECTION_CHANGED",
        ].includes(code)
      )
        fail(409, code);
      fail(
        409,
        q.kind === "logs" ? "SERVICE_LOG_UNAVAILABLE" : "SERVICE_READ_FAILED",
      );
    } finally {
      this.running--;
    }
  }
  collect() {
    return (this.collecting ??= this.capture(
      { kind: "inventory" },
      parseServices,
    )
      .then((s) => (this.snapshot = s))
      .finally(() => (this.collecting = undefined)));
  }
  override inventory(snapshot?: string) {
    if (!this.snapshot || Date.now() - this.snapshot.checked_at >= 300000)
      fail(409, "SSH_SNAPSHOT_REQUIRED");
    if (snapshot && this.snapshot.snapshot !== snapshot)
      fail(409, "SERVICE_SNAPSHOT_EXPIRED");
    return Promise.resolve(this.snapshot);
  }
  override async detail(unit: string) {
    const page = await this.inventory();
    if (!page.items.some((r) => r.unit === unit))
      fail(409, "SERVICE_NOT_FOUND");
    const detail = await this.capture({ kind: "detail", unit }, (s) =>
      sshDetail(unit, s),
    );
    await this.inventory(page.snapshot);
    return detail;
  }
  async recent(unit: string, priority: number, from: number, to: number) {
    const page = await this.inventory();
    if (!page.items.some((r) => r.unit === unit))
      fail(409, "SERVICE_NOT_FOUND");
    const data = await this.capture({ kind: "logs", unit, priority }, (s) =>
      sshLogs(unit, s, from, to, priority),
    );
    await this.inventory(page.snapshot);
    return data;
  }
}
export function sshServiceCache(read: Read) {
  const sessions = new Map<
    string,
    { session: SshServices; timer: NodeJS.Timeout }
  >();
  return (id: string, key: string) => {
    const current = sessions.get(key);
    if (current) {
      current.timer.refresh();
      return current.session;
    }
    if (sessions.size >= 64) {
      const first = sessions.keys().next().value!;
      clearTimeout(sessions.get(first)!.timer);
      sessions.delete(first);
    }
    const session = new SshServices(id, read);
    const timer = setTimeout(() => sessions.delete(key), 300000).unref();
    sessions.set(key, { session, timer });
    return session;
  };
}
