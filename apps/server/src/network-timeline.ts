import type { Store } from "./store.js";
import type { User } from "./types.js";
import { hasPermission, canReadOtherHistory } from "./permissions.js";
import { fail, object, keys, str } from "./util.js";
const day = 86400000;
export function networkChange(
  store: Store,
  id: string,
  source: "mapping" | "route",
  subject: string,
  state: string,
) {
  // Secondary telemetry must not break an established route or listener.
  try {
    store.db
      .prepare(
        `INSERT INTO network_state_events(device_id,at,source,subject,state)
 SELECT ?,?,?,?,? WHERE (SELECT state FROM network_state_events
 WHERE device_id=? AND source=? AND subject=? ORDER BY id DESC LIMIT 1) IS NOT ?`,
      )
      .run(id, Date.now(), source, subject, state, id, source, subject, state);
  } catch {
    /* The next observation can record the latest state. */
  }
}
export function trimNetwork(store: Store, now: number) {
  for (const [table, col, days] of [
    ["network_diagnostic_runs", "started_at", 7],
    ["network_state_events", "at", 30],
  ] as const)
    store.db
      .prepare(
        `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${col}<? LIMIT 1024)`,
      )
      .run(now - days * day);
}
export function timeline(store: Store, user: User, id: string, input: unknown) {
  const q = object(input);
  keys(q, ["source"]);
  const source = q.source === undefined ? "" : str(q.source, 1, 20);
  const admin = user.role === "admin" && !user.api_token_id;
  const service =
    hasPermission(user, "services.read") && hasPermission(user, "audit.read");
  const sources = [
    "agent",
    "probe",
    "health",
    "route",
    ...(admin ? ["mapping"] : []),
    ...(service ? ["service"] : []),
  ];
  if (source && !sources.includes(source)) fail(400, "INVALID_NETWORK_SOURCE");
  const events: {
    source: string;
    subject: string;
    at: number;
    state: string;
  }[] = [];
  const db = store.db;
  const cutoff = Date.now() - 30 * day;
  for (const key of sources) {
    if (source && key !== source) continue;
    if (key === "agent" || key === "probe") {
      const agent = key === "agent";
      const rows = db
        .prepare(
          agent
            ? "SELECT event AS data,received_at FROM agent_network_events WHERE device_id=? ORDER BY sequence DESC LIMIT 100"
            : "SELECT report AS data,received_at FROM network_probe_events WHERE device_id=? ORDER BY seq DESC LIMIT 100",
        )
        .all(id);
      for (const r of rows) {
        const event = JSON.parse(String(r.data));
        events.push({
          source: key,
          subject: agent ? "Agent" : "",
          at: agent ? event.detected_at : event.observed_at,
          state: agent ? event.reason : event.status,
        });
      }
    } else if (key === "service") {
      for (const r of db
        .prepare(
          "SELECT at,detail_json FROM audit WHERE device_id=? AND action='service.requested' AND at>=? AND (?=1 OR actor_id=?) ORDER BY id DESC LIMIT 100",
        )
        .all(id, cutoff, Number(canReadOtherHistory(user, "audit")), user.id)) {
        const data = JSON.parse(String(r.detail_json));
        events.push({
          source: key,
          subject: data.unit,
          state: data.operation,
          at: Number(r.at),
        });
      }
    } else {
      for (const r of db
        .prepare(
          "SELECT at,subject,state FROM network_state_events WHERE device_id=? AND source=? AND at>=? ORDER BY at DESC,id DESC LIMIT 100",
        )
        .all(id, key, cutoff)) {
        events.push({
          source: key,
          subject: String(r.subject),
          state: String(r.state),
          at: Number(r.at),
        });
      }
    }
  }
  return {
    v: 1,
    device_id: id,
    sources,
    items: events.sort((a, b) => b.at - a.at).slice(0, 100),
  };
}
