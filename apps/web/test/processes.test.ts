import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { api } from "../src/api/client";
import ProcessPanel from "../src/components/ProcessPanel.vue";
import { historyPath } from "../src/processes";
import { readAppRoute, routeHash } from "../src/navigation";
const props = {
  initialSort: "cpu" as const,
  device: {
    id: "one",
    control_online: true,
    name: "one",
    last_seen: 1,
    revoked_at: null,
    business_healthy: null,
    private_data_reachable: null,
    agent_version: "test",
  },
  user: {
    id: "a",
    role: "admin" as const,
    username: "a",
    device_scope: "*" as const,
  },
};
const row = {
  name: "worker",
  pid: 42,
  ppid: 1,
  state: "S",
  ref: "a".repeat(32),
  cpu: 210,
  rss: 1024,
  virtual_bytes: 4096,
  user: "dev",
  uid: 501,
  threads: 4,
  started_at: Date.now() - 45000,
  blocked: "service",
};
const page = {
  device_id: "one",
  source: "agent",
  visible: 2,
  total: 1,
  counts: { S: 1, R: 1 },
  checked_at: Date.now(),
  snapshot: "sample",
  items: [row],
  cores: 4,
  memory: 4096,
  children: [],
  parent: { ...row, name: "init", pid: 1, ref: "b".repeat(32) },
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it("opens a pinned detail, indicates protected processes and drops stale device data", async () => {
  expect(
    readAppRoute(
      routeHash({ view: "devices", deviceId: "one", tab: "processes" }),
    )?.tab,
  ).toBe("processes");
  const request = vi.spyOn(api, "request").mockResolvedValue(page);
  const w = mount(ProcessPanel, { props });
  await flushPromises();
  expect(w.text()).toContain("210.0%");
  await w.get("button.record").trigger("click");
  await flushPromises();
  expect(request.mock.calls.at(-1)?.[0]).toContain(
    row.ref + "?snapshot=sample",
  );
  expect(w.get("aside").text()).toContain("52.5%");
  expect(w.get("aside").text()).toContain("受保护");
  expect(w.get("aside").text()).toContain("init");
  await w.get("button.rss").trigger("click");
  await flushPromises();
  expect(request.mock.calls.at(-2)?.[0]).toContain("sort=rss");
  await w.setProps({ device: { ...props.device, control_online: false } });
  expect(w.text()).not.toContain("worker");
  expect(w.text()).toContain("离线");
  w.unmount();
});
it("does not log into SSH on mount or on a timer", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValue({ ...page, source: "ssh" });
  const w = mount(ProcessPanel, {
    props: {
      ...props,
      device: {
        ...props.device,
        connection_kind: "ssh",
        control_online: false,
      },
    },
  });
  await vi.advanceTimersByTimeAsync(60000);
  expect(request).not.toHaveBeenCalled();
  await w.get(".overview button").trigger("click");
  await flushPromises();
  expect(request.mock.calls[0]?.[0]).toContain("/processes/collect");
  await vi.advanceTimersByTimeAsync(60000);
  expect(request).toHaveBeenCalledTimes(2);
  w.unmount();
});
it("refreshes after baseline and stops when paused or unmounted", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce({ ...page, baseline: true })
    .mockResolvedValue(page);
  const w = mount(ProcessPanel, { props });
  await flushPromises();
  await vi.advanceTimersByTimeAsync(1200);
  expect(request).toHaveBeenCalledTimes(2);
  await w.get("select").setValue("0");
  await vi.advanceTimersByTimeAsync(10000);
  expect(request).toHaveBeenCalledTimes(2);
  await w.get('input[type="search"]').setValue("worker");
  await vi.advanceTimersByTimeAsync(500);
  expect(request.mock.calls.at(-1)?.[0]).toContain("q=worker");
  w.unmount();
  await vi.advanceTimersByTimeAsync(10000);
  expect(request).toHaveBeenCalledTimes(3);
});
it("does not join gaps or turn unknown CPU into zero", () => {
  const d = historyPath(
    [3, null, 5, 8].map((cpu, at) => ({ cpu, at, rss: null, gap: at === 3 })),
    "cpu",
  );
  expect(d).not.toContain("L");
  expect(d.match(/M/g)).toHaveLength(3);
});
