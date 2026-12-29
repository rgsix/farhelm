import test from "node:test";
import assert from "node:assert/strict";
import { NetworkDetails, networkMetrics } from "../src/network-details.js";
import { historyQuery } from "../src/metric-history.js";
const report = (active_opens: string) => ({
  links: [],
  routes: [],
  partial: false,
  routes_partial: false,
  source: null,
  stats: {
    ...Object.fromEntries(networkMetrics.map((k) => [k, null])),
    active_opens,
    curr_estab: "5",
  },
});
test("network rates retain integer precision and reject resets, duplicate samples and gaps", () => {
  const d = new NetworkDetails(),
    sample = (v: string, t: number) => d.receive("a", report(v), t);
  assert.deepEqual(sample("9223372036854775808", 0)?.values, { curr_estab: 5 });
  assert.equal(sample("2", 4000), undefined);
  const r = sample("9223372036854775823", 15000)!;
  assert.equal(r.deltas?.active_opens, 15);
  assert.equal(r.values.active_opens, 1);
  assert.equal(sample("0", 30000)?.values.active_opens, undefined);
  assert.equal(sample("1", 90000)?.values.active_opens, undefined);
  assert.throws(() => sample("18446744073709551616", 105000));
  assert.throws(() =>
    d.receive(
      "a",
      {
        ...report("2"),
        routes: [{ family: 4, gateway: "::1", table: 1, index: 1, metric: 0 }],
      },
      105000,
    ),
  );
  assert.equal(historyQuery("a", "network", { range: "7d" }).grain, 60000);
  assert.throws(() => historyQuery("a", "network", { id: "x" }));
});
