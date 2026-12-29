import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ResourceSession } from "../src/resource-details.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";
function sample(seq: number) {
  const frame = JSON.parse(
    readFileSync(
      new URL(
        "../../../contracts/v1/fixtures/valid/agent-resource-envelope.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assertValid("envelope", frame);
  const b = frame.body;
  b.seq = seq;
  if (seq === 2) {
    b.uptime_ms += 2000;
    b.disks[0].counters = ["20", "90", "100", "40", "80", "30", "1200"];
    b.interfaces[0].counters = [
      "9007199254741199",
      "500",
      "30",
      "25",
      "3",
      "2",
      "1",
      "0",
    ];
  }
  return b;
}
function init() {
  const session = new ResourceSession();
  session.expect(1, 100);
  const rows = session.receive("one", sample(1), 100);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.values.read_bytes_per_sec, null);
  assert.deepEqual(session.receive("one", sample(1), 100), []);
  session.expect(2, 2100);
  return session;
}
test("per-object rates preserve 64-bit counters and use only valid monotonic time", () => {
  const s = init();
  const rows = s.receive("one", sample(2), 2200);
  const d = rows[0]!,
    n = rows.find((r) => r.kind === "interfaces")!,
    h = rows.find((r) => r.kind === "host")!;
  assert.deepEqual(d.values, {
    read_bytes_per_sec: 10240,
    write_bytes_per_sec: 5120,
    read_iops: 5,
    write_iops: 10,
    read_ms: 6,
    write_ms: 1,
    busy_percent: 50,
  });
  assert.equal(h.values.write_bytes_per_sec, 5120);
  assert.equal(n.values.rx_bytes_per_sec, 50);
  assert.equal(n.bytes?.rx_bytes_per_sec, 100);
  assert.equal(n.values.rx_packets_per_sec, 10);
  assert.equal(n.values.rx_errors, 3);
  assert.equal(s.view("interfaces", 2100)?.items[0]?.name, "eth0");
  assert.equal(s.view("disks", 100), undefined);
});
test("reconnect, time anomalies, reboot, replacement and rollback never yield rates", () => {
  for (const mutate of [
    (b: any) => (b.boot = "b".repeat(64)),
    (b: any) => (b.uptime_ms = 999),
    (b: any) => (b.uptime_ms += 60000),
    (b: any) => {
      b.interfaces[0].index++;
      b.disks[0].generation = "10";
    },
    (b: any) => {
      b.disks[0].counters[1] = "0";
      b.interfaces[0].counters[1] = "0";
    },
  ]) {
    const s = init(),
      b = sample(2);
    mutate(b);
    const rows = s.receive("one", b, 2200);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.values.read_iops, null);
    assert.equal(rows[1]?.values.tx_bytes_per_sec, null);
    assert.equal(rows[1]?.bytes, undefined);
  }
  const fresh = new ResourceSession();
  fresh.expect(2, 2100);
  assert.equal(
    fresh.receive("one", sample(2), 2100)[0]?.values.read_iops,
    null,
  );
});
test("ignore duplicates and mismatched pairs, reject invalid metadata and suppress incomplete aggregates", () => {
  const session = init();
  assert.deepEqual(session.receive("one", sample(1), 2100), []);
  for (const mutate of [
    (b: any) => b.interfaces.push(b.interfaces[0]),
    (b: any) => (b.interfaces[0].addresses = ["invalid"]),
    (b: any) => (b.disks[0].counters[0] = "18446744073709551616"),
    (b: any) => (b.disks[0].path = "/etc"),
    (b: any) => (b.disks = Array(17).fill(b.disks[0])),
  ]) {
    const b = sample(2);
    mutate(b);
    assert.throws(() => session.receive("one", b, 2100));
  }
  const value = sample(2);
  value.disks_truncated = true;
  assert.equal(session.receive("one", value, 2100).length, 2);
  const layered = init(),
    b = sample(2);
  b.disks.push({
    ...b.disks[0],
    device: "253:0",
    name: "dm-0",
    aggregate: false,
  });
  const rows = layered.receive("one", b, 2100);
  assert.equal(rows.find((r) => r.kind === "host")?.values.read_iops, 5);
});
