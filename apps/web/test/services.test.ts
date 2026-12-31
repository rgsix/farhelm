import { afterEach, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { ApiError, api } from "../src/api/client";
import ServiceSettings from "../src/components/ServiceSettings.vue";
import type { Device, User } from "../src/api/types";
import ServicePanel from "../src/components/ServicePanel.vue";
import {
  newServiceFilters,
  observe,
  type ServiceDetail,
} from "../src/services";
import { readAppRoute, routeHash } from "../src/navigation";
enableAutoUnmount(afterEach);
afterEach(() => vi.restoreAllMocks());

it.each([
  {
    role: "admin",
    actions: ["start", "stop", "restart", "reload"],
    buttons: ["启动", "停止", "重启", "重载"],
    logs: false,
  },
  {
    role: "ops",
    actions: ["restart", "reload"],
    buttons: ["重启", "重载"],
    logs: false,
  },
  { role: "ops", actions: [], buttons: [], logs: true },
] as const)(
  "uses inventory operability, detail actions and independent log access for $role ($actions)",
  async ({ role, actions, buttons, logs }) => {
    const user: User = {
      id: role,
      role,
      username: role,
      device_scope: "*",
      permissions: [
        "devices.read",
        "services.read",
        "services.restart",
        "logs.read",
      ],
    };
    const device = {
      id: "one",
      name: "主机",
      connection_kind: "agent",
      control_online: true,
    } as Device;
    const unit = "nginx.service";
    const service = {
      unit,
      active: "active",
      state: "active",
      health: "none",
      checked_at: 10000,
      started_at: null,
      memory: null,
      memory_peak: null,
      memory_max: null,
      binding: { ids: [] },
      actions,
      can_logs: logs,
    };
    const request = vi
      .spyOn(api, "request")
      .mockImplementation(async (path) => {
        if (path.endsWith("/authorizations"))
          return { revision: 1, grants: [], subjects: [] };
        if (path.endsWith("/" + unit)) return service;
        return {
          total: 2,
          counts: {},
          files: [],
          checked_at: service.checked_at,
          items: [
            { ...service, operable: true },
            { ...service, unit: "other.service", operable: false },
          ],
        };
      });
    const panel = mount(ServicePanel, {
      props: { device, user, unit, filters: newServiceFilters() },
    });
    await flushPromises();
    const rows = panel.findAll(".inventory .row");
    expect(rows[0].text()).toContain("可操作");
    expect(rows[1].text()).toContain("只读");
    expect(
      panel.findAll('[aria-label="服务操作"] button').map((b) => b.text()),
    ).toEqual(buttons);
    expect(panel.text().includes("服务日志")).toBe(logs);
    expect(request).toHaveBeenCalledTimes(2);
    if (role === "admin") {
      await panel
        .findAll(".tabs button")
        .find((b) => b.text() === "关联与授权")!
        .trigger("click");
      await flushPromises();
      expect(panel.text()).toContain("默认可直接操作服务");
      expect(panel.text()).toContain("日志需单独授权");
      expect(panel.text()).not.toContain("未授权时管理员也无法操作");
    }
  },
);
it("confirms explicitly before clearing the last service grant that restores default control", async () => {
  const detail = {
    unit: "orders.service",
    binding: { revision: 0, health_revision: 0, ids: [], stale: false },
  } as unknown as ServiceDetail;
  let puts = 0;
  const request = vi.spyOn(api, "request").mockImplementation(async (_p, o) => {
    if (!o?.method)
      return {
        revision: 1,
        grants: [{ kind: "user", id: "u2", actions: ["restart"] }],
        subjects: [{ kind: "user", id: "u2", name: "alice" }],
      };
    puts++;
    const body = o.body as Record<string, unknown>;
    if (!body.confirm_restore_default)
      throw new ApiError("restore", 409, "SERVICE_POLICY_RESTORES_DEFAULT");
    return { v: 1, revision: 2 };
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false);
  const wrapper = mount(ServiceSettings, {
    props: { base: "/devices/one", detail, admin: true, editHealth: false },
  });
  await flushPromises();
  await wrapper
    .findAll("button")
    .find((b) => b.text() === "移除")!
    .trigger("click");
  await wrapper
    .findAll("button")
    .find((b) => b.text() === "保存授权")!
    .trigger("click");
  await flushPromises();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(puts).toBe(1);
  expect(wrapper.get("[role=alert]").text()).toContain("已取消保存");
  confirm.mockReturnValueOnce(true);
  await wrapper
    .findAll("button")
    .find((b) => b.text() === "保存授权")!
    .trigger("click");
  await flushPromises();
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(puts).toBe(3);
  expect(request).toHaveBeenCalledWith(
    "/devices/one/services/orders.service/authorizations",
    expect.objectContaining({
      method: "PUT",
      body: expect.objectContaining({ confirm_restore_default: true }),
    }),
  );
});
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
