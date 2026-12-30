import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, lstatSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { until } from "./interactive.mjs";
import { Latency } from "./report.mjs";

// Only the fixed, disposable unit installed by systemd-fixture.sh can be reloaded.
const unit = "fh38-load.service";
export async function monitorService(ctx, id) {
  assert.match(hostname(), /^fh-v0(?:38-verify-|33-verify-p038-)[a-z0-9-]+$/);
  assert.equal(userInfo().username, "fleet");
  assert.equal(readFileSync("/proc/1/comm", "utf8").trim(), "systemd");
  const fixture = "/etc/systemd/system/" + unit;
  const file = lstatSync(fixture);
  assert.ok(file.isFile() && file.uid === 0 && !(file.mode & 0o022));
  assert.ok(
    readFileSync(fixture, "utf8").includes(
      "Description=Farhelm disposable load fixture",
    ),
  );

  const { call, report, tick, verify, problem } = ctx;
  const base = "/devices/" + id;
  const url = base + "/services/" + unit;
  const put = (path, body) => call(path, { v: 1, revision: 0, ...body }, "PUT");
  await put(url + "/authorizations", {
    grants: [{ kind: "role", id: "admin", actions: ["logs", "reload"] }],
  });
  // This device is outside the half running the HTTP failure/recovery cycle.
  const check = randomUUID(),
    http = randomUUID();
  const config = await put(base + "/health-checks", {
    checks: [
      {
        id: check,
        name: "load unit",
        enabled: true,
        interval_secs: 60,
        timeout_ms: 3000,
        failure_threshold: 1,
        probe: { kind: "systemd", unit },
      },
      {
        id: http,
        name: "load HTTP",
        enabled: true,
        interval_secs: 60,
        timeout_ms: 3000,
        failure_threshold: 1,
        probe: {
          kind: "http",
          url: "http://127.0.0.1:38998/",
          expected_status: 200,
          body_contains: "fh38-online",
        },
      },
    ],
  });
  await put(url + "/bindings", {
    health_revision: config.revision,
    ids: [check, http],
  });
  await call("/alert-rules", {
    v: 1,
    rule: {
      revision: 0,
      name: "Load unit observation",
      kind: "service_gap",
      scope: "device",
      target: id,
      subject: unit,
      priority: 0,
      enabled: true,
      warning: 1,
      critical: null,
      recover: 0.5,
      trigger_for: 1,
      recover_for: 1,
      level: "critical",
      notify_recovery: true,
      repeat_minutes: 0,
    },
  });

  const timings = new Latency();
  const stats = (report.service = {
    checks: 2,
    verified: 0,
    markers: 0,
    logs: 0,
    polls: 0,
  });
  async function read(cursor) {
    stats.logs++;
    return timings.measure("logs", () =>
      call(url + "/logs" + (cursor ? "?cursor=" + cursor : "")),
    );
  }
  async function reload() {
    const detail = await call(url);
    assert.equal(detail.path, fixture);
    assert.ok(detail.actions.includes("reload"));
    const pin = await call(url + "/prepare", {
      v: 1,
      operation: "reload",
      revision: detail.revision,
    });
    const action = await call(
      url + "/control",
      {
        v: 1,
        operation: "reload",
        confirmation: pin.confirmation,
        reason: "load test",
      },
      "POST",
      undefined,
      { "idempotency-key": randomUUID() },
    );
    const final = await until(
      async () => {
        const r = await call(url + "/verifications/" + action.task_id);
        return (
          r.result &&
          !["waiting", "checking"].includes(r.verification.status) &&
          r
        );
      },
      39000,
      200,
    );
    assert.equal(final.result.service_result, "done");
    assert.equal(final.result.active, "active");
    assert.equal(final.verification.status, "passed");
    const results = final.verification.attempts.at(-1).results;
    for (const kind of ["systemd", "http"])
      assert.ok(results.some((r) => r.kind === kind && r.healthy));
    stats.verified++;
  }
  async function probe(round) {
    const page = await read();
    assert.ok(page.next);
    stats.polls++;
    if (round % 90 === 0) {
      await timings.measure("reload_and_verify", reload);
      await until(
        async () =>
          (await read(page.next)).entries.some(
            (e) => e.text === "fh38-reloaded",
          ),
        5000,
        200,
      );
      stats.markers++;
    }
  }
  ctx.tick = async (round) => {
    const jobs = [tick(round)];
    if (round % 6 === 0) jobs.push(probe(round));
    try {
      await Promise.all(jobs);
    } finally {
      await Promise.allSettled(jobs);
      stats.timings = timings.read();
    }
  };
  ctx.verify = async () => {
    await verify();
    if ((await call(base + "/alerts?kind=service_gap&history=1")).total)
      problem("service monitoring gap");
    if (
      report.elapsed >= 3600 &&
      (stats.verified < 4 ||
        stats.markers !== stats.verified ||
        stats.polls < 60)
    )
      problem("service check incomplete");
  };
}
