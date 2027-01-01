import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import App from "../src/App.vue";
import { api, ApiError } from "../src/api/client";
import { writeTabSession } from "../src/tab-session";
import { readAppRoute, routeHash } from "../src/navigation";

const admin = {
  id: "admin",
  username: "admin",
  role: "admin",
  device_scope: "*",
};
const device = {
  id: "one",
  name: "一号服务器",
  control_online: true,
  terminal_available: true,
  revoked_at: null,
  agent_version: "test",
  last_seen: null,
};
let wrapper: VueWrapper | undefined;
afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  vi.restoreAllMocks();
  api.setToken(null);
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});
function mock() {
  return vi.spyOn(api, "request").mockImplementation(async (path) => {
    if (path === "/me") return admin;
    if (path === "/login") return { access_token: "test-token", user: admin };
    if (path === "/devices/one") return device;
    const other = {
      ...device,
      id: "two",
      name: "二号服务器",
      connection_kind: "ssh",
    };
    if (path === "/devices/two") return other;
    if (path.startsWith("/device-options?"))
      return {
        devices: [device, other],
        page: { number: 1, pages: 1, total: 2, groups: [] },
      };
    if (path.startsWith("/audit?"))
      return { audit: [], page: { next_cursor: null } };
    if (path === "/devices/missing")
      throw new ApiError("设备不存在或无权查看", 404);
    if (path.split("?")[0] === "/devices") return { devices: [device] };
    if (path === "/tasks/summary") return { v: 1, active: 0, unknown: 0 };
    if (path.startsWith("/tasks")) return { tasks: [] };
    return {};
  });
}
function mountApp() {
  wrapper = mount(App, {
    global: {
      stubs: {
        DeviceDetail: {
          props: ["device", "tab"],
          emits: ["audit"],
          template: `<section aria-label="设备详情"><h2>{{device.name}}</h2>
                <slot name="status" /><slot name="actions" />
                <button v-if="tab==='services'" @click="$emit('audit', 'task 1')">查看审计</button>
                <slot v-if="tab==='activity'" name="activity" />
             </section>`,
        },
      },
    },
  });
}
it("encodes device links and rejects malformed or unrecognized routes", () => {
  const route = { view: "devices" as const, deviceId: "设备 空格" };
  expect(readAppRoute(routeHash(route))).toEqual(route);
  for (const hash of [
    "#/devices/%",
    "#/devices/a/b",
    "#/devices/%2F",
    "#/devices/",
    "#/unknown",
    "#/settings/a",
  ])
    expect(readAppRoute(hash)).toBeNull();
});
it("restores a direct detail link after login and reload without loading the full list", async () => {
  window.history.replaceState(null, "", "/#/devices/one");
  const request = mock();
  mountApp();
  expect(request).not.toHaveBeenCalled();
  await wrapper!.get('[name="username"]').setValue("admin");
  await wrapper!.get('[name="password"]').setValue("password1");
  await wrapper!.get("form").trigger("submit");
  await flushPromises();
  expect(wrapper!.get("h2").text()).toBe(device.name);
  expect(
    request.mock.calls.some(([p]) => p === "/devices" || p === "/tasks"),
  ).toBe(false);
  expect(wrapper!.find('[aria-label="健康检查"]').exists()).toBe(true);
  expect(wrapper!.findAll("button").some((b) => b.text() === "连接终端")).toBe(
    true,
  );
  wrapper!.unmount();
  request.mockClear();
  mountApp();
  await flushPromises();
  expect(wrapper!.get("h2").text()).toBe(device.name);
  expect(
    request.mock.calls.some(([p]) => p === "/login" || p === "/devices"),
  ).toBe(false);
});
it("handles history navigation and missing details while preserving the route", async () => {
  writeTabSession({ token: "test-token", view: "devices" });
  mock();
  mountApp();
  await flushPromises();
  await wrapper!
    .get('[aria-label="查看设备详情：一号服务器"]')
    .trigger("click");
  await flushPromises();
  expect(window.location.hash).toBe("#/devices/one");
  window.history.replaceState(null, "", "/#/devices");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await flushPromises();
  expect(wrapper!.get("h1").text()).toBe("设备总览");
  window.history.replaceState(null, "", "/#/devices/missing");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await flushPromises();
  expect(wrapper!.text()).toContain("设备不存在或无权查看");
  expect(wrapper!.find('[aria-label="设备详情"]').exists()).toBe(false);
  expect(window.location.hash).toBe("#/devices/missing");
});
it("does not query a bookmarked device outside the current user's scope", async () => {
  window.history.replaceState(null, "", "/#/devices/one");
  writeTabSession({ token: "test-token", view: "devices" });
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValue({ ...admin, role: "ops", device_scope: [] });
  mountApp();
  await flushPromises();
  expect(wrapper!.text()).toContain("无权查看");
  expect(request.mock.calls.every(([p]) => p === "/me")).toBe(true);
});

it.each([
  { role: "admin", api_token_id: undefined, visible: true },
  { role: "business", api_token_id: undefined, visible: false },
  { role: "admin", api_token_id: "api-session", visible: false },
])(
  "gates the certificate link and bookmarked route for $role / $api_token_id",
  async ({ role, api_token_id, visible }) => {
    const route = { view: "certificates", deviceId: null } as const;
    expect(readAppRoute(routeHash(route))).toEqual(route);
    window.history.replaceState(null, "", "/#/certificates");
    writeTabSession({ token: "session", view: "certificates" });
    const request = vi
      .spyOn(api, "request")
      .mockImplementation(async (path) => {
        if (path === "/me") return { ...admin, role, api_token_id };
        if (path.startsWith("/devices")) return { devices: [] };
        if (path === "/tasks/summary") return { active: 0, unknown: 0 };
        return { v: 1, items: [] };
      });
    mountApp();
    await flushPromises();
    if (visible) {
      await vi.waitFor(() =>
        expect(wrapper!.find('section[aria-label="证书中心"]').exists()).toBe(
          true,
        ),
      );
      expect(wrapper!.get("h1").text()).toBe("证书中心");
      expect(window.location.hash).toBe("#/certificates");
    } else {
      expect(wrapper!.find('section[aria-label="证书中心"]').exists()).toBe(
        false,
      );
      expect(window.location.hash).not.toBe("#/certificates");
    }
    expect(
      wrapper!.get('nav[aria-label="主导航"]').text().includes("证书与 HTTPS"),
    ).toBe(visible);
    expect(
      request.mock.calls.some(([path]) => path.startsWith("/cert-center/")),
    ).toBe(visible);
  },
);

it("round trips shareable sections without accepting arbitrary paths", () => {
  for (const hash of [
    "#/devices/one/docker/images",
    "#/devices/one/alerts/rules",
    "#/settings/certificates",
    "#/api/security",
    "#/alerts/history",
  ]) {
    const route = readAppRoute(hash)!;
    expect(route.section).toBe(hash.split("/").pop());
    expect(routeHash(route)).toBe(hash);
  }
  for (const hash of [
    "#/devices/one/alerts/images",
    "#/devices/one/files/other",
    "#/settings/wrong",
    "#/api/rules",
  ])
    expect(readAppRoute(hash)).toBeNull();
});

it("switches the sole sidebar to device pages, carries the section through the picker and restores platform navigation", async () => {
  writeTabSession({ token: "session", view: "devices" });
  mock();
  mountApp();
  await flushPromises();
  const shell = () => wrapper!.get(".app-shell");
  const sidebar = () => wrapper!.get(".sidebar");
  const toggle = () => sidebar().get(".sidebar-toggle").trigger("click");
  const pages = () => sidebar().get('nav[aria-label="设备页面"]');
  expect(sidebar().get('nav[aria-label="主导航"]').text()).toContain(
    "全局工作区",
  );
  await toggle();
  await wrapper!
    .get('[aria-label="查看设备详情：一号服务器"]')
    .trigger("click");
  await flushPromises();
  expect(wrapper!.findAll(".sidebar")).toHaveLength(1);
  expect(shell().classes()).not.toContain("sidebar-collapsed");
  expect(sidebar().find('[aria-label="主导航"]').exists()).toBe(false);
  expect(sidebar().get(".device-back").text()).toBe("← 返回设备列表");
  expect(sidebar().get(".context-card").text()).toContain(device.name);
  expect(sidebar().get(".context-status").text()).toBe("Agent 在线");
  expect(
    pages()
      .findAll(".nav-label")
      .map((node) => node.text()),
  ).toEqual(["概览与健康", "资源与系统", "运行与应用", "操作与审计"]);
  expect(pages().get('[aria-current="page"]').text()).toBe("概览");
  await toggle();
  expect(shell().classes()).toContain("sidebar-collapsed");
  await toggle();
  await pages().get('[title="Docker"]').trigger("click");
  expect(window.location.hash).toBe("#/devices/one/docker");
  window.history.replaceState(null, "", "/#/devices/one/docker/images");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await flushPromises();
  await sidebar().get('[aria-label="选择其他设备"]').trigger("click");
  await flushPromises();
  await sidebar().get('[aria-label="其他设备 二号服务器"]').setValue();
  await flushPromises();
  expect(window.location.hash).toBe("#/devices/two/docker/images");
  expect(pages().get('[aria-current="page"]').text()).toBe("Docker");
  expect(sidebar().get(".context-status").text()).toBe("SSH 按需连接");
  await sidebar().get(".device-back").trigger("click");
  await flushPromises();
  expect(window.location.hash).toBe("#/devices");
  expect(wrapper!.get("h1").text()).toBe("设备总览");
  expect(sidebar().find('[aria-label="设备页面"]').exists()).toBe(false);
  expect(
    sidebar().get('[aria-label="主导航"] [aria-current="page"]').text(),
  ).toBe("设备总览");
  expect(shell().classes()).toContain("sidebar-collapsed");
});

it("opens service audit in the current device and clears the task filter on leaving", async () => {
  window.history.replaceState(null, "", "/#/devices/one/services");
  writeTabSession({ token: "session", view: "devices" });
  const request = mock();
  mountApp();
  await flushPromises();
  await wrapper!
    .get('section[aria-label="设备详情"] > button:last-child')
    .trigger("click");
  await vi.waitFor(() =>
    expect(wrapper!.find('[aria-label="搜索本机审计"]').exists()).toBe(true),
  );
  expect(window.location.hash).toBe("#/devices/one/activity");
  expect(wrapper!.get('.sidebar [aria-current="page"]').text()).toBe(
    "活动与审计",
  );
  const paths = () =>
    request.mock.calls
      .filter(([p]) => p.startsWith("/audit?"))
      .map(([p]) => Object.fromEntries(new URLSearchParams(p.split("?")[1])));
  expect(paths()).toEqual([{ device_id: "one", q: "task 1", limit: "30" }]);
  await wrapper!.get('.sidebar [title="概览"]').trigger("click");
  await wrapper!.get('.sidebar [title="活动与审计"]').trigger("click");
  await flushPromises();
  expect(paths().at(-1)).toEqual({ device_id: "one", limit: "30" });
  await wrapper!.get(".breadcrumb button").trigger("click");
  expect(window.location.hash).toBe("#/devices");
});
