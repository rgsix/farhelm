import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { assertValid } from "../../../tests/contracts/validate.mjs";
import { MetricsSession } from "../src/host-metrics.js";
import {
  networkFields,
  parseSshMetrics,
  SshMetrics,
} from "../src/ssh-metrics.js";

const sample = JSON.parse(
  readFileSync(
    new URL(
      "../../../contracts/v1/fixtures/valid/agent-metrics-sample.json",
      import.meta.url,
    ),
    "utf8",
  ),
).body;
test("metrics are connection-bound, ordered, expire, and malformed samples never replace good values", () => {
  const session = new MetricsSession();
  assert.equal(session.view(1).status, "waiting");
  session.receive(sample, 1000);
  session.receive({ ...sample, seq: 4 }, 2000);
  session.receive({ ...sample, seq: 2 }, 3000);
  session.receive({ ...sample, seq: 4 }, 4000);
  assert.equal(session.view(4000).checked_at, 2000);
  for (const metrics of [
    { cpu_percent: 101 },
    { memory_available_bytes: sample.metrics.memory_total_bytes + 1 },
    { swap_free_bytes: 1 },
    { load: [0, 1, NaN] },
    { load: [1] },
    { rx_bytes_per_sec: -1 },
    { secret: "hidden" },
  ]) {
    assert.throws(() =>
      session.receive(
        { ...sample, seq: 5, metrics: { ...sample.metrics, ...metrics } },
        5000,
      ),
    );
  }
  assert.throws(() =>
    session.receive(
      {
        ...sample,
        seq: 5,
        system: { ...sample.system, kernel: "bad\nkernel" },
      },
      5000,
    ),
  );
  assert.equal(session.view(46999).status, "current");
  assertValid("device-host", session.view(46999));
  assert.equal(session.view(47000).status, "stale");
  assert.equal(session.view(47000).metrics, null);
  assert.equal(session.view(1999).status, "stale");
  assertValid("device-host", session.view(47000));
});
test("SSH reads full-width network counters and skips loopback with no padding", () => {
  const input =
    [
      "Inter-| Receive | Transmit",
      "face |bytes packets ...",
      " lo:12345678 1 2 3 4 5 6 7 8 9",
      " eth0:98765432109 1 2 3 4 5 6 7 12345678901 9",
      " eth1:   101 1 2 3 4 5 6 7 203 9",
    ].join("\n") + "\n";
  assert.equal(
    execFileSync("awk", [networkFields], { input, encoding: "utf8" }),
    "eth0: 98765432109 12345678901\neth1: 101 203\nEND\n",
  );
});
const raw = [
  "host",
  "Linux",
  "6.1",
  "aarch64",
  "",
  "10 0 20 70 0 0 0 0",
  "4",
  "eth0: 100 200",
  "END",
  "3.00",
  "25 0 25 150 0 0 0 0",
  "4",
  "eth0: 1100 2200",
  "END",
  "5.00",
  "1.02 0.01 0.10",
  "8192 1000 0 0",
].join("\n");
test("SSH fixed inventory computes rates over actual elapsed time, never fabricates missing values", () => {
  const { system, metrics } = parseSshMetrics(raw);
  assertValid("host-system", system);
  assertValid("host-metrics", metrics);
  assert.equal(metrics.cpu_percent, 20);
  assert.equal(metrics.rx_bytes_per_sec, 500);
  assert.equal(metrics.tx_bytes_per_sec, 1000);
  assert.equal(metrics.memory_available_bytes, 1024000);
  assert.equal(
    parseSshMetrics(raw.replace("8192 1000", "8192 -")).metrics
      .memory_available_bytes,
    null,
  );
  assert.equal(
    parseSshMetrics(raw.replace("eth0: 1100", "eth1: 1100")).metrics
      .rx_bytes_per_sec,
    null,
  );
  for (const text of [
    "",
    raw + "\nextra",
    raw.replace("8192", "1"),
    raw.replace("1.02", "abc"),
  ])
    assert.throws(() => parseSshMetrics(text));
});
test("SSH snapshot joins concurrent requests and excludes old target, route or stale readings", async () => {
  const ssh = new SshMetrics();
  let n = 0;
  const read = async () => {
    n++;
    return raw;
  };
  await Promise.all(
    Array.from({ length: 8 }, () => ssh.collect("d", "1/1", read)),
  );
  assert.equal(n, 1);
  const view = ssh.view("d", "1/1", Date.now());
  assertValid("device-host", view);
  assert.equal(view.status, "snapshot");
  assert.equal(ssh.view("d", "1/2", Date.now()).status, "on_demand");
  assert.equal(ssh.view("d", "2/1", Date.now()).status, "on_demand");
  assert.equal(ssh.view("d", "1/1", view.checked_at! + 300000).metrics, null);
  const pending = Array.from({ length: 4 }, (_, i) =>
    ssh.collect(String(i), "1/1", read),
  );
  await assert.rejects(ssh.collect("5", "1/1", read), /METRICS_BUSY/);
  await Promise.all(pending);
});
