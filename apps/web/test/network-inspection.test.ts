import { expect, it, vi, afterEach } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { api } from "../src/api/client";
import type { Device, User } from "../src/api/types";
import { localTarget, endpoint, conclusion, type Run } from "../src/network";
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
    .mockResolvedValue({ checks: [], config: { enabled: false } });
  const w = mount(NetworkPanel, {
    props: { device, user, tab: "network", modelValue: { range: "1h" } },
  });
  await flushPromises();
  expect(w.text()).toContain("网络记录");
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
      state: "complete",
      stages: [{ stage: "http", ok: true, status: 500 }],
    } as Run),
  ).toContain("业务预期");
  expect(historyPath("one", "network", undefined, { range: "24h" })).toBe(
    "/devices/one/network/history?range=24h",
  );
});
