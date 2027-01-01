import { expect, it, vi, afterEach } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { api } from "../src/api/client";
import type { Device, User } from "../src/api/types";
import {
  observe,
  repeated,
  diagnosticSummary,
  literalHost,
  localTarget,
  endpoint,
  conclusion,
  type Run,
} from "../src/network";
import NetworkPanel from "../src/components/NetworkPanel.vue";
import NetworkSockets from "../src/components/NetworkSockets.vue";
import { historyPath } from "../src/resource-history";
const device = {
  id: "one",
  control_online: true,
  ip_addresses: ["10.2.3.4"],
} as Device;
const user: User = {
  id: "reader",
  role: "business",
  device_scope: "*",
  username: "user",
  permissions: ["devices.read"],
};
afterEach(() => {
  vi.restoreAllMocks();
});
it("keeps read-only records without requesting privileged socket or link data", async () => {
  const spy = vi
    .spyOn(api, "request")
    .mockResolvedValue({ checks: [], config: { enabled: false, targets: [] } });
  const w = mount(NetworkPanel, {
    props: { device, user, tab: "network", modelValue: { range: "1h" } },
  });
  await flushPromises();
  expect(w.text()).toContain("事件记录");
  expect(w.text()).not.toContain("监听端口");
  expect(spy.mock.calls.some(([url]) => url.includes("/network/"))).toBe(false);
  w.unmount();
});
it("does not offer peer inspection or collect SSH on load", async () => {
  const spy = vi.spyOn(api, "request").mockRejectedValue(new Error("待采集"));
  const w = mount(NetworkSockets, {
    props: {
      listeners: false,
      device: { ...device, connection_kind: "ssh" },
      user: { ...user, permissions: ["devices.read", "network.inspect"] },
      mappings: [],
    },
  });
  await flushPromises();
  expect(w.text()).not.toContain("对端排行");
  expect(spy.mock.calls).toEqual([
    [
      "/devices/one/network/connections/ports?page=1&sort=count&desc=1&limit=20",
    ],
  ]);
  w.unmount();
});
it("links exact local addresses and separates HTTP reachability from business outcome", () => {
  expect(localTarget("10.2.3.5", device)).toBe(false);
  expect(localTarget("10.2.3.4", device)).toBe(true);
  expect(localTarget("[::1]", device)).toBe(true);
  expect(endpoint("::1", 443)).toBe("[::1]:443");
  expect(
    conclusion({
      kind: "probe",
      state: "complete",
      stages: [{ stage: "http", ok: true, status: 500 }],
    } as Run),
  ).toContain("业务预期");
  expect(historyPath("one", "network", undefined, { range: "24h" })).toBe(
    "/devices/one/network/history?range=24h",
  );
});
it("requires three distinct and recent observations for changes in the same instance", () => {
  const first = observe([], 100, { a: 1, close: 0 });
  const two = observe(first, 101, { a: 1, close: 1 });
  expect(repeated(observe(two, 101, { a: 1, close: 3 }), "close", true)).toBe(
    false,
  );
  const three = observe(two, 102, { a: 1, close: 2 });
  expect(repeated(three, "a")).toBe(true);
  expect(repeated(three, "close", true)).toBe(true);
  expect(repeated(observe(three, 103, { b: 1, close: 2 }), "b")).toBe(false);
  expect(repeated(observe(three, 103, { b: 1, close: 2 }), "close", true)).toBe(
    false,
  );
  expect(repeated(observe(three, 40000, { a: 1 }), "a")).toBe(false);
  expect(repeated(observe(three, 1, { a: 1 }), "a")).toBe(false);
});
it("exports stage evidence without identifiers and honors an explicitly expected status", () => {
  const result = diagnosticSummary({
    kind: "health",
    id: "private",
    target: "internal",
    revision: 3,
    started_at: 1,
    state: "complete",
    stages: [
      {
        stage: "http",
        reason: "HTTP_RESPONSE",
        ok: true,
        status: 404,
        duration_ms: 2,
      },
      { stage: "health", ok: true, reason: "OK", duration_ms: 1 },
    ],
  } as Run);
  expect(result).toContain("404");
  expect(result).toContain("业务复检通过");
  expect(result).not.toMatch(/private|internal/);
  expect(literalHost("tcp://[::1]:1234")).toBe(true);
  expect(literalHost("http://127.0.0.1")).toBe(true);
  expect(literalHost("http://localhost")).toBe(false);
});

it("separates probe settings and pages the timeline by date", async () => {
  vi.spyOn(api, "request").mockImplementation(async (path) =>
    path.includes("timeline")
      ? {
          sources: ["route"],
          items: Array.from({ length: 12 }, (_, i) => ({
            source: "route",
            state: "direct",
            at: 1700000000000 - i * 1000,
            subject: "agent",
          })),
        }
      : { checks: [], config: { enabled: false, targets: [] } },
  );
  const w = mount(NetworkPanel, {
    props: {
      device,
      user,
      tab: "network-records",
      modelValue: { range: "1h" },
    },
    global: { stubs: { DeviceNetworkPanel: true, NetworkProbesPanel: true } },
  });
  await flushPromises();
  expect(w.findAll(".net-event")).toHaveLength(10);
  await w
    .findAll("button")
    .find((b) => b.text() === "下一页")!
    .trigger("click");
  expect(w.findAll(".net-event")).toHaveLength(2);
  await w.setProps({ tab: "network-probes" });
  expect(w.find(".net-event").exists()).toBe(false);
  expect(w.find("network-probes-panel-stub").exists()).toBe(true);
  w.unmount();
});
