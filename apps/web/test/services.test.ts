import { expect, it } from "vitest";
import { observe, type ServiceDetail } from "../src/services";
import { readAppRoute, routeHash } from "../src/navigation";
it("restores service navigation via the device fragment", () => {
  const route = { view: "devices", deviceId: "one", tab: "services" } as const;
  expect(readAppRoute(routeHash(route))).toEqual(route);
});
it("resets missing counters and service instances, never manufactures zero CPU samples", () => {
  const a = {
    unit: "one.service",
    checked_at: 1000,
    invocation: "a",
    cpu_usec: 100,
    memory: 100,
  } as ServiceDetail;
  const b = { ...a, checked_at: 6000, cpu_usec: 5000100 };
  const first = observe([], undefined, a, 5);
  expect(first[0]?.cpu).toBeNull();
  expect(observe(first, a, b, 5)[1]?.cpu).toBe(100);
  expect(observe(first, a, { ...b, cpu_usec: 0 }, 5)[1]?.cpu).toBeNull();
  expect(observe(first, a, { ...b, checked_at: 90000 }, 5)[1]?.gap).toBe(true);
  expect(observe(first, a, { ...b, invocation: "b" }, 5)).toHaveLength(1);
});
