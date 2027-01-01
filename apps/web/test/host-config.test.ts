import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { execFileSync } from "node:child_process";
import { resilientShellCommand } from "../src/config-command";
import { checkResilientCommand } from "./config-command";
import { api, ApiError } from "../src/api/client";
import type { Device, User } from "../src/api/types";
import {
  hostnameCommand,
  timezoneCommand,
  swapCommand,
  removeSwapCommand,
  syncCommand,
  hostConfigError,
  type SwapEntry,
  type HostConfigResponse,
  type SwapOptions,
} from "../src/host-config";
import { readAppRoute } from "../src/navigation";
import HostConfigPanel from "../src/components/HostConfigPanel.vue";
import TerminalPanel from "../src/components/TerminalPanel.vue";
import DeviceDetail from "../src/components/DeviceDetail.vue";

const device = {
  id: "one",
  name: "测试",
  control_online: true,
  host: {
    system: { hostname: "snapshot" },
    metrics: { swap_total_bytes: 1024, swap_free_bytes: 256 },
  },
} as Device;
const user: User = {
  id: "op",
  username: "op",
  role: "admin",
  device_scope: "*",
};
const file: SwapEntry = {
  kind: "file",
  filename: "/swapfile",
  size_bytes: 1024,
  used_bytes: 512,
  priority: -1,
};
const partition: SwapEntry = {
  ...file,
  filename: "/dev/sda2",
  kind: "partition",
};
const host: HostConfigResponse = {
  v: 1,
  hostname: { current: "prod-1", static_name: "prod-static" },
  time: {
    server_time_ms: Date.UTC(2027, 0, 1),
    timezone: "Asia/Shanghai",
    utc_offset_seconds: 28800,
    ntp_enabled: true,
    ntp_synchronized: true,
    ntp_service: "chrony",
    ntp_servers: ["time.local"],
  },
  swap: {
    total_bytes: 2048,
    used_bytes: 1024,
    free_bytes: 1024,
    entries: [file, partition],
    swappiness: 60,
    root_available_bytes: 2 * 1024 ** 3,
  },
};
const options: SwapOptions = {
  path: "/swapfile",
  size: 256,
  unit: "MB",
  persist: true,
};
let wrapper: VueWrapper;
afterEach(() => {
  wrapper?.unmount();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const button = (text: string) =>
  wrapper.findAll("button").find((b) => b.text() === text)!;

it("accepts only one lower-case RFC 1123 label and a safe timezone", () => {
  for (const value of ["a", "0", "a-b", "a".repeat(63)])
    expect(hostnameCommand(value)).toBe(
      `sudo hostnamectl set-hostname -- '${value}' && hostnamectl --static`,
    );
  for (const value of ["", "A", "a_b", "-a", "x-", "a.b", "a".repeat(64)])
    expect(() => hostnameCommand(value)).toThrow();
  expect(timezoneCommand("Etc/GMT+8")).toBe(
    "sudo timedatectl set-timezone -- 'Etc/GMT+8' && timedatectl status",
  );
  for (const value of ["", "/UTC", "Asia/", "Asia//Shanghai", "Asia/../UTC"])
    expect(() => timezoneCommand(value)).toThrow();
  expect(syncCommand).toContain(
    "sudo chronyc -a makestep || sudo systemctl restart systemd-timesyncd",
  );
});
it.each([";id", "'", '"', "\n", "..", "$(id)", "|sh", " x", "`id`"])(
  "rejects shell syntax %j",
  (value) => {
    expect(() => hostnameCommand("abc" + value)).toThrow();
    expect(() => timezoneCommand("Asia/Shanghai" + value)).toThrow();
    expect(() => swapCommand({ ...options, path: "/swap" + value })).toThrow();
    expect(() =>
      removeSwapCommand({ ...file, filename: "/swap" + value }),
    ).toThrow();
  },
);
it("bounds swap allocation and swappiness, protects unrelated files, and never removes a partition", () => {
  for (const path of ["/", "//swap", "/./swap", "/swap/", "swap", "/a/../b"])
    expect(() => swapCommand({ ...options, path })).toThrow();
  for (const size of [0, 255, 256.1, 65537, NaN])
    expect(() => swapCommand({ ...options, size })).toThrow();
  for (const swappiness of [-1, 0.5, 101, NaN])
    expect(() => swapCommand({ ...options, swappiness })).toThrow();
  expect(() => removeSwapCommand(partition)).toThrow(/分区/);
  expect(() => swapCommand({ ...options, size: 65, unit: "GB" })).toThrow();
  const create = swapCommand({ ...options, swappiness: 0 });
  expect(create).toMatch(
    /df -Pk.*swapoff.*fallocate -l 256M.*dd if=.*chmod 600.*mkswap.*swapon.*fstab\.bak.*vm.swappiness=0.*swapon --show && free -h/,
  );
  expect(create).toContain("Not an active swap file");
  expect(create).toContain("/proc/swaps");
  expect(create).toContain("test ! -L");
  expect(
    swapCommand({ ...options, size: 64, unit: "GB", swappiness: 100 }),
  ).toContain("65536M");
  expect(swapCommand({ ...options, persist: false })).not.toMatch(
    /fstab|sysctl/,
  );
  const remove = removeSwapCommand(file);
  expect(remove).toMatch(/swapoff.*fstab\.bak.*rm -f -- "\$p"/);
  for (const cmd of [create, remove]) {
    const { script, args } = checkResilientCommand(cmd, true);
    expect(script).toContain("p=$1");
    expect(args).toEqual([file.filename]);
  }
});
it("passes literal arguments to the detached job and streams complete output", () => {
  const args = ["a'b ; $(echo bad) `echo bad`", "", "-n * $HOME"];
  const script = 'printf "[%s]" "$@"; printf "done" >&2';
  const command = resilientShellCommand(false, script, args);
  expect(checkResilientCommand(command, false)).toEqual({ script, args });
  const output = execFileSync("sh", ["-c", command], {
    encoding: "utf8",
    timeout: 5000,
  });
  expect(output.split("\n")).toEqual([
    expect.stringMatching(/^配置日志目录：\/tmp\/farhelm-config\./),
    args.map((arg) => `[${arg}]`).join("") + "done",
  ]);
  for (const value of ["a\nb", "a\rb", "a\0b"]) {
    expect(() => resilientShellCommand(false, script, [value])).toThrow();
    expect(() => resilientShellCommand(false, value, [])).toThrow();
  }
});
it("routes to a permission-gated system page and forwards a single confirmed preview", async () => {
  expect(readAppRoute("#/devices/one/host-config")?.tab).toBe("host-config");
  const request = vi.spyOn(api, "request").mockResolvedValue(host);
  wrapper = mount(DeviceDetail, {
    props: { device, user, tab: "host-config" },
    global: { stubs: { teleport: true } },
  });
  await flushPromises();
  expect(request).toHaveBeenCalledWith("/devices/one/host-config");
  await button("同步时间").trigger("click");
  expect(wrapper.text()).not.toContain("抗断连保护");
  expect(wrapper.emitted("terminal")).toBeUndefined();
  await button("在网页终端打开").trigger("click");
  expect(wrapper.emitted("terminal")?.[0][0]).toMatchObject({
    command: syncCommand,
  });
  await wrapper.setProps({ user: { ...user, permissions: ["devices.read"] } });
  expect(wrapper.text()).not.toContain("主机配置");
});
it("advances remote wall time and gates high-disk-usage commands until confirmed", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(host.time.server_time_ms - 6000);
  vi.spyOn(api, "request").mockResolvedValue(host);
  wrapper = mount(HostConfigPanel, {
    props: { device, user },
    global: { stubs: { teleport: true } },
  });
  await flushPromises();
  for (const text of [
    "prod-1",
    "prod-static",
    "08:00:00",
    "UTC+08:00",
    "快约 6 秒",
    "已同步",
    "chrony",
    "time.local",
    "50.0%",
    "/dev/sda2",
  ])
    expect(wrapper.text()).toContain(text);
  await vi.advanceTimersByTimeAsync(1000);
  expect(wrapper.text()).toContain("08:00:01");
  expect(
    wrapper.findAll("button").filter((b) => b.text() === "关闭移除"),
  ).toHaveLength(1);
  await button("配置 Swap").trigger("click");
  expect(wrapper.text()).toContain("磁盘空间告警");
  expect(button("复制命令").element.disabled).toBe(true);
  expect(wrapper.find("textarea").exists()).toBe(false);
  await wrapper.findAll('input[type="checkbox"]')[1].setValue(true);
  expect(wrapper.get("textarea").element.value).toContain("fallocate");
  expect(wrapper.text()).toContain("已启用抗断连保护");
  await button("4 GB").trigger("click");
  expect(button("复制命令").element.disabled).toBe(true);
  await button("1 GB").trigger("click");
  expect(wrapper.text()).not.toContain("磁盘空间告警");
  await button("关闭").trigger("click");
  await button("关闭移除").trigger("click");
  expect(wrapper.text()).toContain("已启用抗断连保护");
  expect(wrapper.get("textarea").element.value).toBe(removeSwapCommand(file));
});
it.each(["HOST_CONFIG_AGENT_REQUIRED", "HOST_CONFIG_AGENT_UPDATE_REQUIRED"])(
  "keeps snapshot and copy-only workflows for %s",
  async (code) => {
    vi.spyOn(api, "request").mockRejectedValue(
      new ApiError("error", 409, code),
    );
    wrapper = mount(HostConfigPanel, {
      props: {
        device,
        user: { ...user, permissions: ["devices.read", "metrics.read"] },
      },
      global: { stubs: { teleport: true } },
    });
    await flushPromises();
    expect(wrapper.text()).toContain("完整 NTP 和 Swap 明细");
    expect(wrapper.text()).toContain("snapshot");
    expect(wrapper.text()).toContain("75.0%");
    await button("修改主机名").trigger("click");
    expect(wrapper.text()).toContain("当前账号无终端权限");
    expect(button("在网页终端打开")).toBeUndefined();
    expect(button("复制命令").element.disabled).toBe(false);
    expect(wrapper.get("textarea").element.value).toBe(
      hostnameCommand("snapshot"),
    );
  },
);
it.each(["0.3.9", "0.3.10"])(
  "checks compatible upgrade offers and keeps unknown settings distinct from defaults (%s)",
  async (version) => {
    const get = vi
      .spyOn(api, "request")
      .mockRejectedValueOnce(
        new ApiError("missing", 409, "HOST_CONFIG_AGENT_UPDATE_REQUIRED"),
      )
      .mockResolvedValueOnce({
        devices: [
          {
            device_id: "one",
            supported: true,
            version: "0.3.9",
            arch: "aarch64",
            sha256: "old",
          },
        ],
        jobs: [],
        releases: [
          { version, arch: "aarch64", sha256: "new" },
          { version: "1.0.0", arch: "x86_64", sha256: "x" },
        ],
      });
    wrapper = mount(HostConfigPanel, {
      props: { user, device },
      global: { stubs: { teleport: true } },
    });
    await flushPromises();
    expect(get).toHaveBeenCalledWith("/agent-upgrades");
    expect(wrapper.text()).not.toContain("版本较旧");
    expect(wrapper.find('a[href="#/upgrades"]').exists()).toBe(
      version === "0.3.10",
    );
    await button("设置时区").trigger("click");
    expect(
      wrapper.get<HTMLInputElement>("[list=host-timezones]").element.value,
    ).toBe("");
    expect(button("复制命令").element.disabled).toBe(true);
    await button("关闭").trigger("click");
    await button("配置 Swap").trigger("click");
    expect(
      wrapper.get<HTMLInputElement>("[type=checkbox]").element.checked,
    ).toBe(false);
    expect(wrapper.text()).toContain("建议值");
  },
);
it("translates agent and payload errors", () => {
  for (const code of [
    "AGENT_OFFLINE",
    "HOST_CONFIG_BUSY",
    "HOST_CONFIG_TIMEOUT",
    "INVALID_HOST_CONFIG_DATA",
  ])
    expect(hostConfigError(new ApiError("error", 409, code))).toMatch(
      /[\u4e00-\u9fff]/,
    );
});

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {};
    cols = 80;
    rows = 24;
    parser = { registerOscHandler() {} };
    loadAddon() {}
    open() {}
    reset() {}
    focus() {}
    dispose() {}
    onData() {}
    onBinary() {}
    onResize() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
it.each([
  ["填入命令行", ""],
  ["发送并执行", "\n"],
])("sends no terminal input before %s", async (action, suffix) => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  let socket!: Socket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    send = vi.fn();
    close = vi.fn();
    onmessage!: (message: { data: string }) => void;
    constructor() {
      socket = this;
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  vi.spyOn(api, "request").mockResolvedValue({
    session_id: "session",
    ticket: "ticket",
  });
  const command = hostnameCommand("node");
  wrapper = mount(TerminalPanel, {
    props: {
      deviceId: device.id,
      deviceName: "test",
      initialCommand: { command, title: "修改主机名", warning: "核对映射" },
    },
  });
  await flushPromises();
  expect(button(action).element.disabled).toBe(true);
  expect(button("复制命令").element.disabled).toBe(false);
  expect(wrapper.text()).toContain("核对映射");
  socket.onmessage({
    data: JSON.stringify({
      type: "terminal.ready",
      body: { backend: "agent" },
    }),
  });
  await flushPromises();
  const inputs = () =>
    socket.send.mock.calls
      .map(([frame]) => JSON.parse(frame))
      .filter((frame) => frame.type === "terminal.input")
      .map((frame) => atob(frame.body.data));
  expect(inputs()).toEqual([]);
  await button(action).trigger("click");
  expect(inputs()).toEqual([command + suffix]);
  if (suffix) expect(wrapper.find(".pending-command").exists()).toBe(false);
  else expect(button("发送并执行").element.disabled).toBe(true);
});
