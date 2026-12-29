import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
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
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValue({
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
