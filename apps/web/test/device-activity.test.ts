import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { api } from "../src/api/client";
import type { Permission, User } from "../src/api/types";
import DeviceActivityPanel from "../src/components/DeviceActivityPanel.vue";
import DeviceCommandHistory from "../src/components/DeviceCommandHistory.vue";

const user: User = {
  id: "reader",
  username: "reader",
  role: "ops",
  device_scope: "*",
  permissions: ["audit.read", "tasks.read", "recordings.read"],
};
const props = { user, deviceId: "one", deviceName: "一号" };
const entry = {
  id: 1,
  at: 1000,
  action: "device.disk_requested",
  actor_username: "alice",
  context: { source: "api", api_token_name: "部署机器人" },
  detail: {
    path: "/srv",
    payload: { password: "sensitive-value", private_key: "hidden-key" },
  },
};
const page = { next_cursor: null };
let wrapper: VueWrapper;
afterEach(() => {
  wrapper?.unmount();
  vi.restoreAllMocks();
});
function button(label: string) {
  return wrapper.findAll("button").find((b) => b.text() === label)!;
}
function params(path: string) {
  return Object.fromEntries(new URLSearchParams(path.split("?")[1]));
}
const singleTabs: [Permission, string][] = [
  ["audit.read", "本机审计"],
  ["tasks.read", "本机任务"],
  ["recordings.read", "终端命令历史"],
];
it.each(singleTabs)(
  "restricts tabs and requests to %s",
  async (permission, label) => {
    const request = vi
      .spyOn(api, "request")
      .mockResolvedValue({ audit: [], tasks: [], page });
    wrapper = mount(DeviceActivityPanel, {
      props: {
        ...props,
        user: { ...user, permissions: [permission] },
        jumpKey: 1,
        initialTab: "audit",
      },
    });
    await flushPromises();
    expect(wrapper.get("nav").text()).toBe(label);
    expect(wrapper.get('[aria-current="page"]').text()).toBe(label);
    if (permission === "recordings.read")
      expect(request).not.toHaveBeenCalled();
    else {
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0]![0]).toBe(
        `/${permission.split(".")[0]}?device_id=one&limit=30`,
      );
    }
    await wrapper.setProps({ user: { ...user, permissions: [] } });
    expect(wrapper.find("nav").exists()).toBe(false);
  },
);
it("opens filtered audit, masks structured secrets and appends pages using only submitted filters", async () => {
  const request = vi.spyOn(api, "request").mockImplementation(async (path) => {
    const more = params(path).cursor;
    return {
      audit: [more ? { ...entry, id: 2, actor_username: "bob" } : entry],
      page: { next_cursor: more ? null : "a+b/=" },
    };
  });
  wrapper = mount(DeviceActivityPanel, {
    props: { ...props, initialTab: "audit", initialAuditQuery: "task 1" },
  });
  await flushPromises();
  expect(wrapper.findAll("nav button").map((b) => b.text())).toEqual([
    "本机审计",
    "本机任务",
    "终端命令历史",
  ]);
  expect(params(request.mock.calls[0]![0])).toEqual({
    device_id: "one",
    limit: "30",
    q: "task 1",
  });
  expect(wrapper.get("article").text()).toContain("请求磁盘采集");
  expect(wrapper.get("article").text()).toContain("API Token · 部署机器人");
  expect(wrapper.get("article").text()).toContain("alice");
  await wrapper.get("summary").trigger("click");
  expect(wrapper.get(".audit-details").text()).toContain("/srv");
  expect(wrapper.html()).not.toMatch(
    /sensitive-value|hidden-key|原始记录 JSON/,
  );
  await wrapper.get("input").setValue("  设备 & disk  ");
  await wrapper.get("select").setValue(entry.action);
  await flushPromises();
  await wrapper.get("input").setValue("pending draft");
  await button("加载更多").trigger("click");
  await flushPromises();
  expect(params(request.mock.calls.at(-1)![0])).toEqual({
    device_id: "one",
    limit: "30",
    q: "设备 & disk",
    action: entry.action,
    cursor: "a+b/=",
  });
  expect(wrapper.findAll("article")).toHaveLength(2);
  expect(wrapper.text()).toContain("bob");
  await button("重置").trigger("click");
  expect(params(request.mock.calls.at(-1)![0])).toEqual({
    device_id: "one",
    limit: "30",
  });
});
it("queries only this device's tasks, paginates by status and emits the selected ID", async () => {
  const request = vi.spyOn(api, "request").mockImplementation(async (path) => {
    if (path.startsWith("/audit?")) return { audit: [entry], page };
    const more = params(path).cursor;
    return {
      tasks: [
        {
          task_id: more ? "task-2" : "task-1",
          action: "exec",
          argv: ["uptime"],
          actor_username: "alice",
          status: "RUNNING",
          created_at: 100,
        },
      ],
      page: { next_cursor: more ? null : "next" },
    };
  });
  wrapper = mount(DeviceActivityPanel, { props });
  expect(wrapper.get('[aria-current="page"]').text()).toBe("本机审计");
  await button("本机任务").trigger("click");
  await wrapper.get("select").setValue("RUNNING");
  await wrapper.get("input").setValue("uptime");
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(wrapper.get(".task-row").text()).toContain("执行中");
  expect(wrapper.get(".task-row").text()).toContain("alice");
  expect(wrapper.get(".task-row").text()).toContain("uptime");
  await button("加载更多").trigger("click");
  await flushPromises();
  const last = request.mock.calls.at(-1)![0];
  expect(last.startsWith("/tasks?")).toBe(true);
  expect(params(last)).toEqual({
    device_id: "one",
    limit: "30",
    q: "uptime",
    status: "RUNNING",
    cursor: "next",
  });
  expect(
    request.mock.calls.every(([path]) => params(path).device_id === "one"),
  ).toBe(true);
  await wrapper.findAll(".task-row")[1]!.trigger("click");
  expect(wrapper.emitted("task")).toEqual([["task-2"]]);
});
it("prioritizes jumps to commands and forwards the recording and sequence", async () => {
  const session = { id: "session", device_id: "one" };
  const request = vi.spyOn(api, "request").mockImplementation(async (path) => {
    if (path.startsWith("/audit?")) return { audit: [], page };
    if (path.startsWith("/terminal-sessions/")) return { session };
    return {
      commands: [
        {
          id: 1,
          session_id: "session",
          command: "uptime",
          recording_seq: 7,
          started_at: 1000,
        },
      ],
      page,
    };
  });
  wrapper = mount(DeviceActivityPanel, { props: { ...props, jumpKey: 1 } });
  expect(request).not.toHaveBeenCalled();
  await button("本机审计").trigger("click");
  await wrapper.setProps({ jumpKey: 2 });
  expect(wrapper.get('[aria-current="page"]').text()).toBe("终端命令历史");
  expect(wrapper.getComponent(DeviceCommandHistory).props("jumpKey")).toBe(2);
  await button("最近 24 小时").trigger("click");
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(request.mock.calls.at(-1)![0]).toMatch(
    /^\/devices\/one\/terminal-commands\?/,
  );
  await button("定位回放").trigger("click");
  await flushPromises();
  expect(wrapper.emitted("replay")).toEqual([[session, 7]]);
});
it("aborts superseded searches and ignores stale results after switching devices", async () => {
  let resolve!: (data: unknown) => void;
  const request = vi.spyOn(api, "request").mockImplementation(async (path) => {
    if (params(path).device_id === "two")
      return { audit: [{ ...entry, actor_username: "new-user" }], page };
    return new Promise((done) => {
      resolve = done;
    });
  });
  wrapper = mount(DeviceActivityPanel, { props });
  await wrapper.get("input").setValue("old");
  await wrapper.get("select").setValue(entry.action);
  expect(request.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  await wrapper.setProps({ deviceId: "two", deviceName: "二号" });
  expect(request.mock.calls[1]![1]!.signal!.aborted).toBe(true);
  expect(params(request.mock.calls.at(-1)![0])).toEqual({
    device_id: "two",
    limit: "30",
  });
  resolve({ audit: [entry], page });
  await flushPromises();
  expect(wrapper.text()).toContain("new-user");
  expect(wrapper.text()).not.toContain("alice");
  expect(wrapper.get<HTMLInputElement>("input").element.value).toBe("");
  expect(wrapper.get<HTMLSelectElement>("select").element.value).toBe("");
});
