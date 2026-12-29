import { expect, it } from "vitest";
import {
  historyPath,
  linePoints,
  display,
  type Point,
} from "../src/resource-history";
import { readAppRoute, routeHash, detailPages } from "../src/navigation";
it("keeps gaps explicit, sparse snapshots independent and missing readings distinct from zero", () => {
  const p = (at: number) =>
    ({
      at,
      avg: 0,
      max: 9,
      peak_at: at,
      min: 0,
      count: 2,
      covered_ms: 100,
    }) satisfies Point;
  const values = [p(15000), p(45000)];
  expect(linePoints(values, 15000, "avg")).toEqual([
    [15000, 0],
    [30000, null],
    [45000, 0],
  ]);
  expect(linePoints(values, 0, "max")).toEqual([
    [15000, 9],
    [45000, 9],
  ]);
  expect(display("cpu_percent", null)).toBe("—");
  expect(display("rx_bytes_per_sec", 0)).toBe("0 B/s");
});
it("round trips detail pages and separates resources and absolute time bounds", () => {
  for (const tab of detailPages) {
    const route = { view: "devices", deviceId: "一号", tab } as const;
    expect(readAppRoute(routeHash(route))).toEqual(route);
  }
  expect(readAppRoute("#/devices/one/performance/more")).toBeNull();
  expect(historyPath("a b", "host", undefined, { range: "7d" })).toBe(
    "/devices/a%20b/metrics/history?range=7d",
  );
  expect(historyPath("a", "mounts", "fs:1", { from: 1, to: 2 })).toBe(
    "/devices/a/disk/mounts/history?from=1&to=2&id=fs%3A1",
  );
});
