import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import HostResources from "../src/components/HostResources.vue";
import { api } from "../src/api/client";
import type { DeviceHost } from "../src/api/types";
import { hasPermission } from "../src/model";

const host = {
  source: "agent",
  status: "current",
  checked_at: 1786000000000,
  system: {
    hostname: "api-02",
    os: "Debian GNU/Linux 12",
    kernel: "6.8.0",
    arch: "aarch64",
    cpu_model: null,
    cpu_count: 4,
  },
  metrics: {
    uptime_seconds: 86402,
    load: [0.2, 0.45, 1.1],
    memory_total_bytes: 8 * 1024 ** 3,
    memory_available_bytes: 2 * 1024 ** 3,
    swap_total_bytes: 0,
    swap_free_bytes: 0,
    cpu_percent: 43.6,
    rx_bytes_per_sec: 2048,
    tx_bytes_per_sec: 0,
  },
} satisfies DeviceHost;
const props = { deviceId: "test-node", host };
const ssh: DeviceHost = {
  source: "ssh",
  status: "on_demand",
  checked_at: null,
  system: null,
  metrics: null,
};
afterEach(() => vi.restoreAllMocks());

it("shares passive readings across overview and detail, distinguishing null from zero", async () => {
  const request = vi.spyOn(api, "request");
  const detail = mount(HostResources, { props });
  const list = mount(HostResources, { props: { ...props, compact: true } });
  for (const panel of [list, detail]) {
    for (const label of ["43.6%", "75.0%", "2 KiB/s", "0 B/s"])
      expect(panel.text()).toContain(label);
  }
  for (const label of [
    "api-02",
    "aarch64",
    "4 个逻辑核",
    "6 GiB / 8 GiB",
    "未启用",
    "1 天",
    "0.20",
    "0.45",
    "1.10",
  ])
    expect(detail.text()).toContain(label);
  await detail.setProps({
    host: {
      ...host,
      metrics: {
        ...host.metrics,
        cpu_percent: null,
        memory_available_bytes: null,
        rx_bytes_per_sec: null,
        tx_bytes_per_sec: null,
      },
    },
  });
  expect(detail.text()).toContain("两次连续采样");
  expect(detail.text()).toContain("— / 8 GiB");
  expect(detail.text()).not.toMatch(/0 B\/s|0\.0%|null|undefined/);
  expect(request).not.toHaveBeenCalled();
});
it("does not present unavailable samples as live, even if old values remain", async () => {
  const panel = mount(HostResources, { props });
  for (const [status, label] of [
    ["offline", "Agent 离线"],
    ["unsupported", "请升级"],
    ["waiting", "等待采样"],
    ["stale", "快照已过期"],
  ] as const) {
    await panel.setProps({ host: { ...host, status } });
    expect(panel.text()).toContain(label);
    expect(panel.text()).not.toMatch(/api-02|43\.6%/);
    expect(panel.find("button").exists()).toBe(false);
  }
});
it("requests SSH metrics only on explicit action, coalesces clicks and refreshes the parent", async () => {
  let done!: () => void;
  const request = vi.spyOn(api, "request").mockReturnValue(
    new Promise<void>((resolve) => {
      done = resolve;
    }),
  );
  const panel = mount(HostResources, { props: { ...props, host: ssh } });
  const row = mount(HostResources, {
    props: { ...props, host: ssh, compact: true },
  });
  expect(row.find("button").exists()).toBe(false);
  expect(request).not.toHaveBeenCalled();
  await panel.get("button").trigger("click");
  await panel.get("button").trigger("click");
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith("/devices/test-node/metrics/collect", {
    method: "POST",
    body: { v: 1 },
    timeoutMs: 25000,
  });
  done();
  await flushPromises();
  expect(panel.emitted("changed")).toHaveLength(1);
  await row.setProps({ host: { ...host, source: "ssh", status: "snapshot" } });
  expect(row.text()).toContain("SSH 快照");
});
it("discards an SSH response after switching devices", async () => {
  let done!: () => void;
  vi.spyOn(api, "request").mockReturnValue(
    new Promise<void>((resolve) => {
      done = resolve;
    }),
  );
  const panel = mount(HostResources, { props: { ...props, host: ssh } });
  await panel.get("button").trigger("click");
  panel.unmount();
  done();
  await flushPromises();
  expect(panel.emitted("changed")).toBeUndefined();
});
it("does not infer metrics access from the legacy ops role", () => {
  expect(
    hasPermission(
      { id: "ops", username: "ops", role: "ops", device_scope: "*" },
      "metrics.read",
    ),
  ).toBe(false);
});
