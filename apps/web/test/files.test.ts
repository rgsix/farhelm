import { afterEach, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { ApiError, api } from "../src/api/client";
import type { Device, User } from "../src/api/types";
import * as clipboard from "../src/clipboard";
import FileHistory from "../src/components/FileHistory.vue";
import FilePanel from "../src/components/FilePanel.vue";
import FileSettings from "../src/components/FileSettings.vue";
import {
  join,
  locate,
  permission,
  uniqueName,
  type Folder,
} from "../src/files";
import { cancel, enqueue, jobs, resetFiles, maxFile } from "../src/file-queue";
enableAutoUnmount(afterEach);
afterEach(() => {
  resetFiles();
  vi.restoreAllMocks();
});
const dir: Folder = {
  id: "r",
  name: "日志",
  path: "/app/logs",
  revision: 1,
  mount: "/",
  actions: ["read"],
};
const builtin: Folder = {
  ...dir,
  id: "system-root",
  name: "服务器根目录",
  path: "/",
  builtin: true,
  revision: 4,
};
const device = {
  id: "one",
  name: "主机",
  connection_kind: "agent",
  control_online: true,
} as Device;
const user: User = {
  id: "a",
  username: "管理员",
  role: "admin",
  device_scope: "*",
};

it("resolves / and its children without shadowing a custom root", () => {
  const roots = [builtin, dir];
  expect(join("/", "")).toBe("/");
  expect(join("/", "etc/nginx")).toBe("/etc/nginx");
  expect(join("/", "/etc/nginx")).toBe("/etc/nginx");
  expect(locate(roots, "/")).toEqual({ root_id: builtin.id, path: "" });
  expect(locate(roots, "/etc/nginx/")).toEqual({
    root_id: builtin.id,
    path: "etc/nginx",
  });
  expect(locate(roots, "/app/logs/current")).toEqual({
    root_id: dir.id,
    path: "current",
  });
  expect(locate(roots, "/app/logs-old")).toEqual({
    root_id: builtin.id,
    path: "app/logs-old",
  });
  expect(() => locate(roots, "etc")).toThrow();
});
it("browses the default root using relative requests, single-slash breadcrumbs and absolute copies", async () => {
  const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue();
  const request = vi
    .spyOn(api, "request")
    .mockImplementation(async (path, options) => {
      if (path.endsWith("/roots")) return { roots: [dir, builtin] };
      if (path.endsWith("/favorites")) return { favorites: [] };
      if (path.endsWith("/list")) {
        const { path: at } = options!.body as { path: string };
        const name = at === "" ? "etc" : "nginx";
        return {
          total: 1,
          free: 200,
          entries: [{ name, kind: "dir", mode: 0o755, modified: 1 }],
        };
      }
      throw Error(path);
    });
  const panel = mount(FilePanel, {
    props: { device, user },
    global: { stubs: { FileActions: true } },
  });
  await flushPromises();
  const listing = () =>
    request.mock.calls.filter(([path]) => path.endsWith("/list")).at(-1)?.[1]
      ?.body;
  const crumbs = () => panel.get(".crumbs").text();
  expect(listing()).toMatchObject({ root_id: builtin.id, path: "" });
  expect(crumbs()).toBe("/");
  for (const path of ["etc", "etc/nginx"]) {
    await panel.get("button.entry").trigger("click");
    await flushPromises();
    expect(crumbs()).toBe("/" + path);
    expect(listing()).toMatchObject({ root_id: builtin.id, path });
  }
  await panel.get('[aria-label="复制当前路径"]').trigger("click");
  expect(copy).toHaveBeenCalledWith("/etc/nginx");
  await panel.findAll(".crumbs button")[1].trigger("click");
  await flushPromises();
  expect(crumbs()).toBe("/etc");
  await panel.get('[aria-label="输入路径"]').trigger("click");
  const input = panel.get('[aria-label="输入完整路径"]');
  await input.setValue("/");
  await input.trigger("keydown.enter");
  await flushPromises();
  expect(crumbs()).toBe("/");
  expect(listing()).toMatchObject({ root_id: builtin.id, path: "" });
});
it("opens an absolute service path under / for a member without reading admin settings", async () => {
  const request = vi.spyOn(api, "request").mockImplementation(async (path) => {
    if (path.endsWith("/roots")) return { roots: [builtin] };
    if (path.endsWith("/favorites")) return { favorites: [] };
    if (path.endsWith("/stat")) return { entry: { kind: "dir" } };
    if (path.endsWith("/list")) return { entries: [], free: 12, total: 0 };
    throw Error(path);
  });
  const panel = mount(FilePanel, {
    props: {
      device,
      user: {
        ...user,
        role: "ops",
        permissions: ["devices.read", "files.read"],
      },
      start: { path: "/etc/nginx", mount: false },
    },
    global: { stubs: { FileActions: true } },
  });
  await flushPromises();
  expect(request).toHaveBeenCalledWith("/devices/one/files/stat", {
    method: "POST",
    body: { v: 1, root_id: builtin.id, path: "etc/nginx" },
  });
  expect(panel.get(".crumbs").text()).toBe("/etc/nginx");
  expect(panel.text()).not.toContain("目录授权");
  expect(request).toHaveBeenCalledTimes(4);
});
it("shows upgrade and custom directory options without requiring self grants", async () => {
  vi.spyOn(api, "request").mockImplementation(async () => ({
    roots: [],
    favorites: [],
  }));
  const panel = mount(FilePanel, { props: { device, user } });
  await flushPromises();
  expect(panel.text()).toContain("升级 Agent");
  expect(panel.text()).toContain("手动添加");
  expect(panel.text()).not.toContain("授予自己");
});
it("labels the immutable root and keeps editing and removal on custom rules only", async () => {
  const request = vi.spyOn(api, "request").mockResolvedValue({
    subjects: [{ kind: "user", id: user.id, name: user.username }],
    roots: [builtin, dir].map((root) => ({ ...root, grants: [] })),
  });
  const settings = mount(FileSettings, {
    props: { device: device.id, userId: user.id },
  });
  await flushPromises();
  const [system, custom] = settings.findAll(".rule");
  expect(settings.text()).toContain("管理员默认可访问已开放目录");
  expect(system.text()).toContain("系统默认根目录");
  expect(system.find("button").exists()).toBe(false);
  await custom.get("button").trigger("click");
  expect(
    settings.get<HTMLInputElement>('[placeholder="/data/orders/logs"]').element
      .value,
  ).toBe(dir.path);
  expect(settings.text()).toContain("移除目录授权");
  expect(settings.text()).not.toContain("授权给我");
  expect(request).toHaveBeenCalledTimes(1);
});
it("rejects recreating / and saves a custom root with no self grant", async () => {
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValue({ subjects: [], roots: [] });
  const settings = mount(FileSettings, {
    props: { device: device.id, userId: user.id },
  });
  await flushPromises();
  await settings.get("header button").trigger("click");
  await settings.get('[placeholder="订单服务日志"]').setValue("日志");
  const path = settings.get('[placeholder="/data/orders/logs"]');
  await path.setValue("/");
  await settings.get("form").trigger("submit");
  expect(settings.get("[role=alert]").text()).toContain("系统管理");
  expect(request).toHaveBeenCalledTimes(1);
  await path.setValue(dir.path);
  await settings.get("form").trigger("submit");
  expect(request).toHaveBeenCalledWith("/devices/one/files/settings", {
    method: "PUT",
    body: expect.objectContaining({
      path: dir.path,
      revision: 0,
      actions: ["read"],
      grants: [],
    }),
  });
});
it("confirms explicitly before clearing the last file grant that restores default root access", async () => {
  const custom = {
    ...dir,
    grants: [{ kind: "user" as const, id: "u2", actions: ["read" as const] }],
  };
  let calls = 0;
  const request = vi.spyOn(api, "request").mockImplementation(async (_p, o) => {
    if (!o?.method)
      return {
        subjects: [{ kind: "user", id: "u2", name: "alice" }],
        roots: [builtin, custom],
      };
    calls++;
    const body = o.body as Record<string, unknown>;
    if (!body.confirm_restore_default)
      throw new ApiError("restore", 409, "FILE_POLICY_RESTORES_DEFAULT");
    return { v: 1 };
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false);
  const settings = mount(FileSettings, {
    props: { device: device.id, userId: user.id },
  });
  await flushPromises();
  await settings.findAll(".rule")[1].get("button").trigger("click");
  await settings
    .findAll("button")
    .find((b) => b.text() === "移除")!
    .trigger("click");
  await settings.get("form").trigger("submit");
  await flushPromises();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(calls).toBe(1);
  expect(settings.get("[role=alert]").text()).toContain("已取消保存");
  confirm.mockReturnValueOnce(true);
  await settings.get("form").trigger("submit");
  await flushPromises();
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(calls).toBe(3);
  expect(request).toHaveBeenCalledWith(
    "/devices/one/files/settings",
    expect.objectContaining({
      method: "PUT",
      body: expect.objectContaining({ confirm_restore_default: true }),
    }),
  );
});
it("matches full authorized path segments and retains special permission bits", () => {
  expect(locate([dir], "/app/logs/中文 空格")).toEqual({
    root_id: "r",
    path: "中文 空格",
  });
  expect(() => locate([dir], "/app/logs-old")).toThrow();
  expect(permission(0o4755)).toBe("4755  rwsr-xr-x");
  expect(permission(0o1777)).toBe("1777  rwxrwxrwt");
});
it("reserves duplicate names without silently replacing an extension", () => {
  expect(uniqueName("a.zip", new Set(["a.zip", "a (1).zip"]))).toBe(
    "a (2).zip",
  );
  expect(uniqueName(".hidden", new Set([".hidden"]))).toBe(".hidden (1)");
});
it("starts at most two jobs per device, three total, and clears waiting jobs on logout", () => {
  const input = {
    device: "a",
    loc: { root_id: "r", path: "" },
    revision: 1,
    name: "f",
    version: "v",
    size: 10,
  };
  vi.spyOn(api, "request").mockReturnValue(new Promise(() => {}));
  expect(() => enqueue([{ ...input, size: maxFile + 1 }])).toThrow();
  expect(() => enqueue(Array(21).fill(input))).toThrow();
  enqueue([
    input,
    input,
    input,
    { ...input, device: "b" },
    { ...input, device: "b" },
  ]);
  expect(jobs.map((j) => j.running)).toEqual([true, true, false, true, false]);
  cancel(jobs[2]);
  expect(jobs[2].phase).toBe("cancelled");
  resetFiles();
  expect(jobs).toHaveLength(0);
});

it.each([true, false])(
  "keeps an unavailable file history distinct from an empty page (trash=%s)",
  async (trash) => {
    HTMLDialogElement.prototype.showModal = vi.fn();
    HTMLDialogElement.prototype.close = vi.fn();
    vi.spyOn(api, "request")
      .mockRejectedValueOnce(new Error("需要 HTTPS"))
      .mockResolvedValueOnce({
        records: [],
        used: 0,
        config: { quota: 100 },
        more: false,
      });
    const panel = mount(FileHistory, {
      props: {
        trash,
        path: "",
        c: { title: "host", device: "one", root: builtin },
      },
    });
    await flushPromises();
    expect(panel.get("[role=alert]").text()).toContain("需要 HTTPS");
    expect(panel.find("footer").exists()).toBe(false);
    expect(panel.text()).not.toMatch(/暂无|为空|0 项/);
    await panel.get(".empty button").trigger("click");
    await flushPromises();
    expect(panel.get("footer").text()).toContain("0 项");
    expect(panel.text()).toContain(trash ? "回收站为空" : "暂无历史版本");
  },
);

it("limits the HTTP toolbar to metadata without changing the granted folder", async () => {
  const folder: Folder = {
    ...builtin,
    actions: ["read", "upload", "write", "backup", "restore"],
  };
  vi.spyOn(api, "request").mockImplementation(async (path) =>
    path.endsWith("/list")
      ? { entries: [], total: 0, free: 2 }
      : { roots: [folder], favorites: [] },
  );
  const w = mount(FilePanel, {
    props: { device, user },
    global: { stubs: { FileActions: true } },
  });
  await flushPromises();
  expect(w.text()).toContain("仅可浏览目录");
  expect(w.text()).toContain("允许修改");
  expect(w.text()).not.toContain("↑ 上传文件");
  expect(folder.actions).toContain("write");
});
