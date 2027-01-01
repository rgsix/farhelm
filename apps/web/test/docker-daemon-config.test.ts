import { checkResilientCommand } from "./config-command";
import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { api, ApiError } from "../src/api/client";
import type { Device, User } from "../src/api/types";
import { dockerError } from "../src/docker";
import {
  daemonCommand,
  daemonChanges,
  parseDaemon,
  validateDaemon,
  type DockerDaemonConfig,
} from "../src/docker-daemon-config";
import DockerPanel from "../src/components/DockerPanel.vue";
import DockerDaemonConfigPanel from "../src/components/DockerDaemonConfigPanel.vue";

const device = { id: "one", name: "Docker", control_online: true } as Device;
const user: User = {
  id: "admin",
  username: "admin",
  role: "admin",
  device_scope: "*",
};
const original = {
  "registry-mirrors": ["https://old.test"],
  "log-driver": "syslog",
  "log-opts": { tag: "{{.Name}}", "max-size": "10m" },
  features: { buildkit: true },
  debug: true,
};
const snapshot: DockerDaemonConfig = {
  v: 1,
  device_id: device.id,
  path: "/etc/docker/daemon.json",
  exists: true,
  readable: true,
  content: JSON.stringify(original),
  valid_json: true,
  masked: false,
  size_bytes: 200,
  error: null,
};
const empty = {
  ...snapshot,
  exists: false,
  valid_json: null,
  content: null,
  size_bytes: 0,
};
let wrapper: VueWrapper;
afterEach(() => {
  wrapper?.unmount();
  vi.restoreAllMocks();
});
const button = (text: string) =>
  wrapper.findAll("button").find((b) => b.text() === text)!;
const source = () =>
  wrapper.get<HTMLTextAreaElement>('textarea[aria-label="JSON 源码"]');
async function show(data: DockerDaemonConfig, actor = user) {
  const request = vi.spyOn(api, "request").mockResolvedValue(data);
  wrapper = mount(DockerDaemonConfigPanel, {
    props: { device, user: actor },
    global: { stubs: { teleport: true } },
  });
  await flushPromises();
  expect(request).toHaveBeenCalledWith("/devices/one/docker/daemon-config");
  return request;
}

it("opens a read-only daemon tab independently of engine availability", async () => {
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce({ status: "unreachable" })
    .mockResolvedValue(snapshot);
  wrapper = mount(DockerPanel, {
    props: {
      device,
      user: { ...user, permissions: ["devices.read", "docker.read"] },
    },
  });
  await flushPromises();
  await button("守护进程配置").trigger("click");
  await flushPromises();
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    "/devices/one/docker/environment",
    "/devices/one/docker/daemon-config",
  ]);
  expect(source().element.readOnly).toBe(true);
  expect(source().element.value).toBe(snapshot.content);
  expect(button("生成应用命令")).toBeUndefined();
});
it("synchronizes both editors, preserving nested and unsupported keys, and emits a preview without mutations", async () => {
  const request = await show(snapshot);
  expect(button("生成应用命令").element.disabled).toBe(true);
  const mirrors = wrapper.get<HTMLTextAreaElement>(
    '[aria-label="镜像加速地址"]',
  );
  expect(mirrors.element.value).toBe("https://old.test");
  await mirrors.setValue("https://one.test\nhttp://two.test:5000");
  await wrapper.get('[list="log-count"]').setValue("5");
  await wrapper.get('[aria-label="私有 HTTP 仓库"]').setValue("localhost:5000");
  await wrapper.get('input[type="checkbox"]').setValue(true);
  expect(JSON.parse(source().element.value)).toEqual({
    ...original,
    "log-opts": { ...original["log-opts"], "max-file": "5" },
    "registry-mirrors": ["https://one.test", "http://two.test:5000"],
    "insecure-registries": ["localhost:5000"],
    "live-restore": true,
  });
  await source().setValue(
    '{"registry-mirrors":["https://new.test"],"data-root":"/mnt/docker","other":{"key":"值"}}',
  );
  expect(mirrors.element.value).toBe("https://new.test");
  expect(
    wrapper.get<HTMLInputElement>('[aria-label="Docker 数据目录"]').element
      .value,
  ).toBe("/mnt/docker");
  expect(wrapper.text()).toContain("新增 data-root");
  expect(wrapper.text()).toContain("移除 debug");
  await button("生成应用命令").trigger("click");
  expect(
    wrapper.get<HTMLTextAreaElement>("textarea[readonly]").element.value,
  ).toContain("systemctl reload docker");
  expect(wrapper.text()).toContain(
    "已启用抗断连保护：通过认证开始执行后，即使误关网页或断网，配置也会在服务器后台完整跑完。",
  );
  await wrapper.get('[aria-label="应用方式"]').setValue("restart");
  expect(wrapper.text()).toContain("会短暂中断");
  await button("在网页终端打开").trigger("click");
  expect(wrapper.emitted("terminal")?.[0][0]).toMatchObject({
    command: expect.stringContaining("systemctl restart docker"),
  });
  expect(request).toHaveBeenCalledOnce();
});
it("starts absent files from defaults, locks invalid drafts and offers copy without terminal permission", async () => {
  await show(empty, {
    ...user,
    permissions: ["devices.read", "docker.read", "docker.manage"],
  });
  expect(wrapper.text()).toContain("使用默认配置");
  expect(source().element.value).toBe("{}");
  for (const bad of [
    "{",
    "[]",
    "null",
    '{"log-opts":false}',
    '{"live-restore":0}',
    '{"registry-mirrors":["https://name:pass@host"]}',
  ]) {
    await source().setValue(bad);
    expect(wrapper.get('[role="alert"]').text()).toBeTruthy();
    expect(button("生成应用命令").element.disabled).toBe(true);
  }
  await source().setValue('{"debug":true}');
  await button("生成应用命令").trigger("click");
  expect(wrapper.text()).toContain("当前账号无终端权限");
  expect(button("在网页终端打开")).toBeUndefined();
  expect(button("复制命令").element.disabled).toBe(false);
});
it("only shows a redacted snapshot and a manual terminal for masked configurations", async () => {
  const data = { ...snapshot, masked: true, content: '{"auth":"******"}' };
  await show(data);
  expect(source().element.readOnly).toBe(true);
  expect(wrapper.text()).toContain("已锁定直接覆盖");
  expect(button("复制脱敏快照")).toBeTruthy();
  expect(button("生成应用命令")).toBeUndefined();
  expect(() => daemonCommand(data, "{}", "reload")).toThrow(/脱敏/);
  await button("在网页终端手动编辑").trigger("click");
  expect(wrapper.emitted("terminal")).toEqual([[]]);
});
it.each([
  "DOCKER_CONFIG_PERMISSION_DENIED",
  "DOCKER_CONFIG_TOO_LARGE",
  "DOCKER_CONFIG_UNSAFE_PATH",
  "DOCKER_CONFIG_INVALID_UTF8",
  "DOCKER_CONFIG_READ_FAILED",
])("prevents blank overwrites for %s", async (error) => {
  const data = {
    ...snapshot,
    content: null,
    valid_json: null,
    readable: false,
    size_bytes: null,
    error,
  };
  await show(data);
  const message = dockerError(new ApiError("error", 409, error));
  expect(message).toMatch(/[\u4e00-\u9fff]/);
  expect(wrapper.text()).toContain(message);
  expect(wrapper.find("textarea").exists()).toBe(false);
  expect(button("生成应用命令")).toBeUndefined();
  expect(() => daemonCommand(data, '{"x":1}', "reload")).toThrow();
});
it("locks invalid existing JSON and translates an outdated agent", async () => {
  await show({ ...snapshot, content: "{bad", valid_json: false });
  expect(wrapper.text()).toContain("不是有效的 JSON");
  expect(source().element.readOnly).toBe(true);
  expect(button("生成应用命令")).toBeUndefined();
  expect(
    dockerError(new ApiError("", 409, "DOCKER_CONFIG_AGENT_UPDATE_REQUIRED")),
  ).toContain("升级 Agent");
});
it("rejects invalid paths, credentials, sizes and no-op edits", () => {
  for (const path of [
    "/etc/docker/../docker/daemon.json",
    "/etc/hosts",
    "/home/u;id/docker/daemon.json",
    "/home/'/docker/daemon.json",
    "/home/u\n/docker/daemon.json",
  ])
    expect(() =>
      daemonCommand({ ...empty, path }, '{"x":1}', "restart"),
    ).toThrow();
  for (const data of [
    { "registry-mirrors": ["file:///tmp"] },
    { "registry-mirrors": ["http://user@x"] },
    { "registry-mirrors": ["https://u:p@host/"] },
    { "insecure-registries": ["bad;rm"] },
    { "insecure-registries": ["x:65536"] },
    { "insecure-registries": ["-test:80"] },
    { "data-root": "data" },
    { "data-root": "/a/../data" },
    { "log-opts": { "max-file": "0" } },
    { "log-opts": { "max-size": "-10m" } },
  ])
    expect(() => validateDaemon(data)).toThrow();
  expect(() => parseDaemon(JSON.stringify({ x: "中".repeat(22000) }))).toThrow(
    /64 KiB/,
  );
  expect(() =>
    daemonCommand(empty, JSON.stringify({ x: "x".repeat(65525) }), "reload"),
  ).toThrow(/64 KiB/);
  expect(daemonChanges({ x: { a: 1, b: 2 } }, { x: { b: 2, a: 1 } })).toEqual(
    [],
  );
  expect(() =>
    daemonCommand(snapshot, JSON.stringify(original, null, 2), "reload"),
  ).toThrow(/实际变更/);
});
it.each(["reload", "restart", "write-only"] as const)(
  "encodes UTF-8 and safely applies %s rootful and rootless commands",
  (mode) => {
    const data = { message: "中文 ' ; $(echo surprise)\nline2" };
    for (const path of [
      snapshot.path,
      "/home/test/.config/docker/daemon.json",
    ]) {
      const cmd = daemonCommand(
        { ...snapshot, path },
        JSON.stringify(data),
        mode,
      );
      expect(cmd).not.toMatch(/surprise|[\n\r]/);
      const { script, args } = checkResilientCommand(
        cmd,
        path === snapshot.path,
      );
      const [target, encoded, length] = args;
      expect(target).toBe(path);
      expect(script).toContain('printf "%s" "$2" | base64 -d > "$tmp"');
      expect(script).toContain('stat -c %s -- "$tmp")" -eq "$3"');
      expect(Number(length)).toBe(
        Buffer.byteLength(JSON.stringify(data, null, 2)),
      );
      expect(Buffer.from(encoded, "base64").toString("utf8")).toBe(
        JSON.stringify(data, null, 2),
      );
      expect(cmd).toMatch(
        /mkdir -p.*\.bak\.\$\(date \+%Y%m%d%H%M%S\).*mktemp.*base64 -d.*json\.tool.*chmod 0644.*mv -fT/,
      );
      expect(script).toMatch(/realpath.*test ! -L.*test -f.*stat -c %h.*cp -p/);
      if (mode === "write-only")
        expect(cmd).not.toMatch(/systemctl|docker info/);
      else {
        expect(cmd).toContain(
          (path === snapshot.path ? "systemctl " : "systemctl --user ") +
            mode +
            " docker",
        );
        expect(cmd).toContain("is-active docker");
        expect(cmd).toContain("docker info");
      }
    }
  },
);
