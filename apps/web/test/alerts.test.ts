import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import AlertSettings from "../src/components/AlertSettings.vue";
import AlertCenter from "../src/components/AlertCenter.vue";
import AlertBell from "../src/components/AlertBell.vue";
import { api } from "../src/api/client";
import { readAppRoute, routeHash } from "../src/navigation";
import { locate } from "../src/alerts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("restores only valid incident and device links", () => {
  const id = "12345678-abcd-4cde-b789-123456789abc";
  for (const route of [
    { view: "alerts", alertId: id, deviceId: null },
    { view: "devices", deviceId: "local", tab: "alerts" },
  ] as const)
    expect(readAppRoute(routeHash(route))).toEqual(route);
  expect(readAppRoute("#/alerts/..")).toBeNull();
  expect(readAppRoute("#/alerts/" + id + "/events")).toBeNull();
  expect(locate("inode")[0]).toBe("disks");
  expect(locate("restarts")[0]).toBe("services");
});
it("reads a notification separately from team acknowledgement and stops polling on unmount", async () => {
  vi.useFakeTimers();
  const request = vi.spyOn(api, "request").mockResolvedValue({
    v: 1,
    items: [
      { id: 5, alert_id: "incident", name: "CPU", event: "opened", at: 1 },
    ],
    cursor: 5,
    unread: 1,
    unacknowledged: 3,
  });
  const w = mount(AlertBell, { props: { refresh: 1 } });
  try {
    await flushPromises();
    expect(w.emitted("count")?.[0]).toEqual([3]);
    await vi.advanceTimersByTimeAsync(15000);
    expect(request).toHaveBeenLastCalledWith("/notifications?after=5");
    await w.get(".bell-button").trigger("click");
    await flushPromises();
    await w.get(".bell-item").trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("/notifications/read", {
      method: "POST",
      body: { v: 1, id: 5 },
    });
    expect(w.emitted("open")?.[0]).toEqual(["incident"]);
    expect(
      request.mock.calls.every(([path]) => path.startsWith("/notifications")),
    ).toBe(true);
  } finally {
    w.unmount();
  }
  const n = request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(30000);
  expect(request).toHaveBeenCalledTimes(n);
});

it("only offers authorized tabs and clears a revoked incident when it refreshes", async () => {
  vi.useFakeTimers();
  const request = vi.spyOn(api, "request").mockImplementation(async (path) => {
    if (path === "/alert-options")
      return { devices: [], groups: [], templates: {} };
    return {
      items: [
        {
          id: "a",
          rule: { name: "CPU" },
          severity: "warning",
          label: "private label",
          device_name: "one",
          value: 99,
          kind: "cpu",
          first_at: 1,
          opened_at: 1,
          last_at: 1,
        },
      ],
      total: 1,
    };
  });
  const w = mount(AlertCenter, {
    props: {
      device: "one",
      user: {
        role: "business",
        username: "viewer",
        device_scope: ["one"],
        id: "u",
        permissions: ["devices.read", "alerts.read", "metrics.read"],
      },
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(w.text()).toContain("private label");
    expect(w.text()).not.toMatch(/静默管理|批量确认|告警规则/);
    request.mockRejectedValue(new Error("无权访问"));
    await vi.advanceTimersByTimeAsync(10000);
    await flushPromises();
    expect(w.text()).not.toContain("private label");
    expect(w.text()).toContain("无权访问");
  } finally {
    w.unmount();
  }
});

const admin = {
  role: "admin" as const,
  username: "admin",
  device_scope: "*" as const,
  id: "a",
  permissions: ["alerts.read" as const, "alerts.manage" as const],
};
const options = { devices: [], groups: [], templates: {} };
it("separates manual resolution from recovery in history and the disposition filter", async () => {
  vi.useFakeTimers();
  const request = vi.spyOn(api, "request").mockImplementation(async (path) =>
    path === "/alert-options"
      ? options
      : {
          items: ["resolved", "recovered"].map((status) => ({
            id: status,
            status,
            disposition: status,
            rule: { name: "CPU" },
            kind: "cpu",
            first_at: 1,
            closed_at: 100,
            value: 1,
            peak: 2,
          })),
          total: 2,
        },
  );
  const w = mount(AlertCenter, { props: { section: "history", user: admin } });
  try {
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(w.findAll(".ac-row").map((r) => r.text())).toEqual([
      expect.stringContaining("已解决"),
      expect.stringContaining("已恢复"),
    ]);
    await w.get('[aria-label="结束原因"]').setValue("resolved");
    await vi.advanceTimersByTimeAsync(500);
    expect(
      request.mock.calls.some(([p]) => p.includes("disposition=resolved")),
    ).toBe(true);
  } finally {
    w.unmount();
  }
});
it.each([undefined, "one"])(
  "labels global maintenance without a target on device %s",
  async (device) => {
    const request = vi.spyOn(api, "request").mockImplementation(async (path) =>
      path === "/alert-rules"
        ? { items: [] }
        : {
            items: [
              {
                id: "global",
                scope: "all",
                target: "",
                device_id: null,
                starts_at: 1,
                ends_at: Date.now() + 60000,
              },
            ],
            total: 1,
          },
    );
    const w = mount(AlertSettings, {
      props: { user: admin, mode: "silences", options, device },
    });
    try {
      await flushPromises();
      expect(w.get(".ac-rule").text()).toContain("全部设备 · 全局维护");
      expect(w.find('option[value="all"]').exists()).toBe(!device);
      if (!device) {
        await w.get("select").setValue("all");
        expect(w.text()).not.toContain("维护对象");
        await w.get("form").trigger("submit");
        const call = request.mock.calls.find(([, o]) => o?.method === "POST");
        expect(call?.[1]?.body).toMatchObject({ scope: "all", v: 1 });
        expect(call?.[1]?.body).not.toHaveProperty("target");
      }
    } finally {
      w.unmount();
    }
  },
);
