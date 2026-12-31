import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import partialSync from "../../../contracts/v1/fixtures/valid/agent-releases-response.json";
import AgentInstallPanel from "../src/components/AgentInstallPanel.vue";
import { api } from "../src/api/client";
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const options = {
  server_url: "https://fleet.example.com",
  architectures: ["aarch64", "x86_64"],
};
const noPackages = { ...options, architectures: [] };
const onePackage = { ...options, architectures: ["aarch64"] };
const syncing = {
  v: 1,
  releases: [],
  sync: {
    ...partialSync.sync,
    state: "syncing",
    last_error: null,
    retry_after: null,
  },
};
it("generates once on explicit form submit, copies the command and reports real online status", async () => {
  vi.useFakeTimers();
  let resolve!: (value: any) => void;
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(options)
    .mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    )
    .mockResolvedValueOnce({ status: "registered" })
    .mockResolvedValueOnce({ status: "online" });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const wrapper = mount(AgentInstallPanel);
  await flushPromises();
  expect(wrapper.get('[role="dialog"]').text()).toContain(
    "添加设备 · Agent 接入",
  );
  expect(request).toHaveBeenCalledTimes(1);
  expect(wrapper.get<HTMLInputElement>('input[type="url"]').element.value).toBe(
    options.server_url,
  );
  expect(wrapper.text()).toContain("平台访问地址");
  await wrapper.get("input").setValue("new-linux");
  await wrapper.get("form").trigger("submit");
  await wrapper.get("form").trigger("submit");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1][1]?.body).toMatchObject({
    name: "new-linux",
    run_user: "farhelm",
    start_mode: "auto",
    allow_sudo: false,
  });
  expect(request.mock.calls[1][1]?.body).not.toHaveProperty("server_url");
  resolve({
    id: "install-id",
    command: "bash -c 'example-command'",
    expires_at: Date.now() + 60000,
    server_url: "https://updated.example.com",
  });
  await flushPromises();
  expect(wrapper.text()).toContain("设备已注册，等待 Agent 上线");
  expect(wrapper.text()).toContain("https://updated.example.com");
  expect(wrapper.text()).not.toContain(options.server_url);
  await wrapper
    .findAll("button")
    .find((b) => b.text() === "复制安装命令")!
    .trigger("click");
  expect(writeText).toHaveBeenCalledWith("bash -c 'example-command'");
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.emitted("added")).toHaveLength(1);
  expect(wrapper.text()).toContain("设备已注册并在线");
  wrapper.unmount();
  await vi.advanceTimersByTimeAsync(10000);
  expect(request).toHaveBeenCalledTimes(4);
});
it("requires an address and allows a local entry even without a system default", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce({ ...options, server_url: "" })
    .mockResolvedValueOnce({
      id: "local-install",
      command: "local-command",
      expires_at: Date.now() + 60000,
      server_url: "https://192.168.1.100:8444",
    })
    .mockResolvedValue({ status: "waiting" });
  const wrapper = mount(AgentInstallPanel);
  await flushPromises();
  await wrapper.get("input").setValue("new-linux");
  await wrapper.get("form").trigger("submit");
  expect(request).toHaveBeenCalledTimes(1);
  expect(wrapper.text()).toContain("请填写本台设备可访问的 HTTPS 地址");
  expect(
    wrapper.get("button.button.primary").attributes("disabled"),
  ).toBeDefined();
  await wrapper.get('input[type="url"]').setValue("https://192.168.1.100:8444");
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(request.mock.calls[1]).toEqual([
    "/agent-installations",
    expect.objectContaining({
      method: "POST",
      body: expect.objectContaining({
        server_url: "https://192.168.1.100:8444",
      }),
    }),
  ]);
  expect(request.mock.calls.some(([url]) => url === "/settings")).toBe(false);
  wrapper.unmount();
});
it("lets an SSH device override the default and restore it without changing system settings", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(options)
    .mockResolvedValueOnce({
      id: "bound-local",
      command: "local-command",
      expires_at: Date.now() + 60000,
      server_url: "https://192.168.1.100:8444",
    })
    .mockResolvedValue({ status: "waiting" });
  const wrapper = mount(AgentInstallPanel, {
    props: { device: { id: "ssh-device", name: "Local server" } },
  });
  await flushPromises();
  const address = wrapper.get<HTMLInputElement>('input[type="url"]');
  expect(address.attributes("readonly")).toBeUndefined();
  expect(address.element.value).toBe(options.server_url);
  await address.setValue("https://192.168.1.100:8444");
  await wrapper
    .findAll("button")
    .find((b) => b.text() === "恢复系统地址")!
    .trigger("click");
  expect(address.element.value).toBe(options.server_url);
  await address.setValue("https://192.168.1.100:8444");
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(request.mock.calls[1][1]?.body).toMatchObject({
    device_id: "ssh-device",
    server_url: "https://192.168.1.100:8444",
  });
  expect(request.mock.calls.some(([url]) => url === "/settings")).toBe(false);
  expect(wrapper.text()).toContain("https://192.168.1.100:8444");
  wrapper.unmount();
});
it("waits without clicks, enables the first ready architecture and keeps edits while completing the list", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(noPackages)
    .mockResolvedValueOnce(syncing)
    .mockResolvedValueOnce(onePackage)
    .mockResolvedValueOnce({ ...syncing, releases: partialSync.releases })
    .mockResolvedValueOnce(options);
  const wrapper = mount(AgentInstallPanel);
  await flushPromises();
  const generate = wrapper.get("button.button.primary");
  expect(wrapper.text()).toContain(
    "正在自动获取官方 Agent 安装包，就绪后将自动开放安装…",
  );
  expect(wrapper.text()).not.toContain("手动上传");
  expect(generate.attributes("disabled")).toBeDefined();
  await wrapper.get("input").setValue("new-linux");
  await wrapper.get('input[type="url"]').setValue("https://other.example.com");
  await vi.advanceTimersByTimeAsync(1999);
  expect(request.mock.calls).toEqual([
    ["/agent-install/options"],
    ["/agent-releases"],
  ]);
  await vi.advanceTimersByTimeAsync(1);
  expect(generate.attributes("disabled")).toBeUndefined();
  expect(wrapper.text()).toContain("平台已提供：aarch64");
  expect(wrapper.text()).toContain("正在后台补齐其他架构安装包…");
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.text()).toContain("aarch64、x86_64");
  expect(wrapper.text()).not.toContain("正在后台补齐");
  expect(wrapper.get<HTMLInputElement>("input").element.value).toBe(
    "new-linux",
  );
  expect(wrapper.get<HTMLInputElement>('input[type="url"]').element.value).toBe(
    "https://other.example.com",
  );
  await vi.advanceTimersByTimeAsync(6000);
  expect(request.mock.calls.slice(2)).toEqual([
    ["/agent-install/options"],
    ["/agent-releases"],
    ["/agent-install/options"],
  ]);
  wrapper.unmount();
});
it("can issue a command immediately with one architecture even before the sync response arrives", async () => {
  vi.useFakeTimers();
  let finishCheck!: (value: typeof syncing) => void;
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(onePackage)
    .mockImplementationOnce(
      () => new Promise<typeof syncing>((resolve) => (finishCheck = resolve)),
    )
    .mockResolvedValueOnce({
      id: "ready",
      command: "install-ready",
      expires_at: Date.now() + 60000,
      server_url: options.server_url,
    })
    .mockResolvedValueOnce({ status: "online" });
  const wrapper = mount(AgentInstallPanel);
  await flushPromises();
  expect(
    wrapper.get("button.button.primary").attributes("disabled"),
  ).toBeUndefined();
  await wrapper.get("input").setValue("new-linux");
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(request.mock.calls[2]).toEqual([
    "/agent-installations",
    expect.objectContaining({ method: "POST" }),
  ]);
  expect(wrapper.get<HTMLTextAreaElement>("textarea").element.value).toBe(
    "install-ready",
  );
  finishCheck(syncing);
  await flushPromises();
  await vi.advanceTimersByTimeAsync(4000);
  expect(request).toHaveBeenCalledTimes(4);
  wrapper.unmount();
});
it("rechecks options when one package was saved between reads even if the sync ended in error", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(noPackages)
    .mockResolvedValueOnce(partialSync)
    .mockResolvedValueOnce(onePackage);
  const wrapper = mount(AgentInstallPanel);
  await flushPromises();
  expect(request.mock.calls[2]).toEqual(["/agent-install/options"]);
  expect(wrapper.text()).toContain("平台已提供：aarch64");
  expect(wrapper.text()).not.toContain("手动上传");
  expect(
    wrapper.get("button.button.primary").attributes("disabled"),
  ).toBeUndefined();
  await vi.advanceTimersByTimeAsync(4000);
  expect(request).toHaveBeenCalledTimes(3);
  wrapper.unmount();
});
it.each([
  [{ ...syncing.sync, enabled: false, state: "idle" }, "已关闭自动联网同步"],
  [partialSync.sync, "正式版缺少安装包"],
  [{ ...syncing.sync, state: "up_to_date" }, "平台尚未准备 Agent 安装包"],
] as const)(
  "guides manual upload without issuing a command when no packages are ready (%s)",
  async (sync, hint) => {
    vi.useFakeTimers();
    const request = vi
      .spyOn(api, "request")
      .mockResolvedValueOnce(noPackages)
      .mockResolvedValueOnce({ ...syncing, sync });
    const wrapper = mount(AgentInstallPanel);
    await flushPromises();
    expect(wrapper.text()).toContain(hint);
    expect(wrapper.text()).toContain(
      "「Agent 升级 → 升级包管理」手动上传安装包",
    );
    expect(
      wrapper.get("button.button.primary").attributes("disabled"),
    ).toBeDefined();
    await wrapper.get("form").trigger("submit");
    await vi.advanceTimersByTimeAsync(6000);
    expect(request.mock.calls).toEqual([
      ["/agent-install/options"],
      ["/agent-releases"],
    ]);
    wrapper.unmount();
  },
);
it("stops waiting on a failed sync while keeping the first architecture usable", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(onePackage)
    .mockResolvedValueOnce({ ...syncing, releases: partialSync.releases })
    .mockResolvedValueOnce(onePackage)
    .mockResolvedValueOnce(partialSync);
  const wrapper = mount(AgentInstallPanel);
  await flushPromises();
  expect(wrapper.text()).toContain("正在后台补齐其他架构安装包…");
  expect(
    wrapper.get("button.button.primary").attributes("disabled"),
  ).toBeUndefined();
  await vi.advanceTimersByTimeAsync(6000);
  expect(wrapper.text()).not.toContain("正在后台补齐");
  expect(wrapper.text()).toContain("平台已提供：aarch64");
  expect(
    wrapper.get("button.button.primary").attributes("disabled"),
  ).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(4);
  wrapper.unmount();
});
it("bounds automatic waiting to 90 seconds", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockImplementation(
      async <T>(path: string) =>
        (path === "/agent-install/options" ? noPackages : syncing) as T,
    );
  const wrapper = mount(AgentInstallPanel);
  await flushPromises();
  await vi.advanceTimersByTimeAsync(90_000);
  expect(wrapper.text()).toContain("等待安装包就绪已超时");
  expect(wrapper.text()).toContain("升级包管理");
  const count = request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(request).toHaveBeenCalledTimes(count);
  wrapper.unmount();
});
it("clears the package poll and deadline on close", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(noPackages)
    .mockResolvedValueOnce(syncing);
  const wrapper = mount(AgentInstallPanel);
  await flushPromises();
  expect(wrapper.text()).toContain("正在自动获取");
  wrapper.unmount();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(100_000);
  expect(request).toHaveBeenCalledTimes(2);
});
it("binds installation to an existing SSH device and reports promotion only after Agent is online", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(options)
    .mockResolvedValueOnce({
      id: "bound-install",
      command: "bound-command",
      expires_at: Date.now() + 60000,
      server_url: options.server_url,
    })
    .mockResolvedValueOnce({ status: "registered" })
    .mockResolvedValueOnce({ status: "online" });
  const wrapper = mount(AgentInstallPanel, {
    props: { device: { id: "existing-ssh", name: "Production" } },
  });
  await flushPromises();
  expect(wrapper.text()).toContain("安装 Agent · Production");
  expect(wrapper.get<HTMLInputElement>("input").element.value).toBe(
    "Production",
  );
  expect(wrapper.get("input").attributes("readonly")).toBeDefined();
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(request.mock.calls[1][1]?.body).toMatchObject({
    device_id: "existing-ssh",
  });
  expect(request.mock.calls[1][1]?.body).not.toHaveProperty("name");
  expect(wrapper.text()).toContain("原 SSH 仍可使用");
  expect(wrapper.emitted("added")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.text()).toContain("原 SSH 已保留为备用");
  expect(wrapper.emitted("added")).toHaveLength(1);
  wrapper.unmount();
});
it("explains recovery for an already registered Agent without issuing a duplicate command", async () => {
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(options)
    .mockRejectedValueOnce(new Error("AGENT_ALREADY_REGISTERED"));
  const wrapper = mount(AgentInstallPanel, {
    props: { device: { id: "existing", name: "Server" } },
  });
  await flushPromises();
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain(
    "无需重复安装；原 SSH 仍可使用",
  );
  expect(wrapper.find("textarea").exists()).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
  wrapper.unmount();
});
