import { type Rule, spec } from "./alert-rules.js";
export type Reading = {
  device: string;
  kind: string;
  subject?: string;
  label?: string;
  value: number | null;
  at: number;
  expires: number;
  reason?: string;
  session?: string;
  gap?: number;
};
export type Phase =
  "opened" | "escalated" | "observing" | "relapsed" | "recovered";
export interface Evidence {
  at: number;
  expires: number;
  value: number;
  peak: number;
  reason: string;
  badAt: number;
  samples: number;
  first: number;
  bad: number;
  urgent: number;
  urgentAt: number;
  good: number;
  goodAt: number;
  level: null | "warning" | "critical";
}
export function initial(): Evidence {
  return {
    at: 0,
    expires: 0,
    value: 0,
    peak: 0,
    reason: "",
    badAt: 0,
    samples: 0,
    first: 0,
    bad: 0,
    urgent: 0,
    urgentAt: 0,
    good: 0,
    goodAt: 0,
    level: null,
  };
}
export function interrupted(old: Evidence): Evidence {
  return old.level
    ? { ...old, expires: 0, urgent: 0, good: 0, bad: 0 }
    : initial();
}
// A timer can expire evidence. Only an accepted source observation can heal an incident.
export function evaluate(
  rule: Rule,
  old: Evidence,
  s: Reading,
): { next: Evidence; event?: Phase } {
  const t = spec(rule.kind),
    at = s.at,
    value = s.value;
  if (at <= old.at) return { next: old };
  if (value === null || !Number.isFinite(value) || s.expires <= at)
    return { next: interrupted(old) };
  const prior =
    at >= old.expires || (s.gap !== undefined && at - old.at > s.gap)
      ? interrupted(old)
      : old;
  const e = { ...prior, value, at, expires: s.expires, reason: s.reason ?? "" };
  const hit = (threshold: number) =>
    t.low ? value <= threshold : value >= threshold;
  const abnormal = hit(rule.warning),
    critical = rule.critical !== null && hit(rule.critical);
  const reached = (count: number, since: number, n: number) =>
    count > 0 && (t.mode === "seconds" ? at - since >= n * 1000 : count >= n);
  let event: Phase | undefined;
  if (abnormal) {
    if (!e.level && !e.bad) {
      e.first = at;
      e.peak = value;
    }
    if (!e.urgent) e.urgentAt = at;
    e.urgent = critical ? e.urgent + 1 : 0;
    e.bad++;
    e.badAt = at;
    e.samples++;
    e.peak = t.low ? Math.min(e.peak, value) : Math.max(e.peak, value);
    if (e.good) event = "relapsed";
    e.good = 0;
    const severe =
      rule.level === "critical" ||
      reached(e.urgent, e.urgentAt, rule.trigger_for);
    if (!e.level && reached(e.bad, e.first, rule.trigger_for)) {
      e.level = severe ? "critical" : "warning";
      event = "opened";
    } else if (e.level === "warning" && severe) {
      e.level = "critical";
      event = "escalated";
    }
  } else if (!e.level) {
    return { next: { ...initial(), at, expires: s.expires, value } };
  } else {
    e.bad = 0;
    e.urgent = 0;
    if (!hit(rule.recover)) {
      if (!e.good) {
        e.goodAt = at;
        event = "observing";
      }
      e.good++;
      if (reached(e.good, e.goodAt, rule.recover_for)) event = "recovered";
    } else {
      if (e.good) event = "relapsed";
      e.good = 0;
    }
  }
  return { next: e, event };
}
