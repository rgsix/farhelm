import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { webcrypto } from "node:crypto";
import HealthChecksPanel from "../src/components/HealthChecksPanel.vue";
import { api } from "../src/api/client";
import type { Device, HealthResponse, User } from "../src/api/types";
const device: Device = {
  id: "device",
  name: "Test Linux",
  control_online: true,
  business_healthy: null,
  private_data_reachable: null,
  last_seen: null,
  revoked_at: null,
  agent_version: "test",
};
const user: User = {
  id: "admin",
  username: "admin",
  role: "admin",
  device_scope: "*",
};
const response: HealthResponse = {
  v: 1,
  revision: 0,
  supported: true,
  device_online: true,
  checks: [],
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe("health check configuration", () => {
  it("closes on Escape outside text composition and restores focus to the opener", async () => {
    vi.spyOn(api, "request").mockResolvedValue(response);
    const opener = document.body.appendChild(document.createElement("button"));
    opener.focus();
    const wrapper = mount(HealthChecksPanel, {
      attachTo: document.body,
      props: { device, user },
    });
    await flushPromises();
    const close = wrapper.get('[aria-label="关闭健康检查"]');
    expect(document.activeElement).toBe(close.element);
    await close.trigger("keydown", { key: "Escape", isComposing: true });
    expect(wrapper.emitted("close")).toBeUndefined();
    await close.trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
  it("keeps the dialog open while saving, then accepts Escape after the save button loses focus", async () => {
    vi.stubGlobal("crypto", webcrypto);
    let finish!: (v: HealthResponse) => void;
    const saving = new Promise<HealthResponse>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(api, "request")
      .mockResolvedValueOnce(response)
      .mockReturnValueOnce(saving);
    const wrapper = mount(HealthChecksPanel, {
      attachTo: document.body,
      props: { device, user },
    });
    await flushPromises();
    await wrapper.get("form button").trigger("click");
    await wrapper.get('input[type="url"]').setValue("http://127.0.0.1/healthz");
    await wrapper.get("form").trigger("submit");
    await wrapper.get('[role="dialog"]').trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("close")).toBeUndefined();
    finish({ ...response, revision: 1 });
    await flushPromises();
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
  });
  it("saves UI fields and keeps unsaved changes out of manual probing", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const request = vi.spyOn(api, "request").mockResolvedValue(response);
    const wrapper = mount(HealthChecksPanel, { props: { device, user } });
    await flushPromises();
    expect(wrapper.text()).toContain("尚未配置健康检查");
    expect(wrapper.text()).toContain("没有检查项时显示“未配置”");
    expect(wrapper.text()).not.toContain("未知");
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "添加检查")!
      .trigger("click");
    await wrapper
      .find('input[type="url"]')
      .setValue("http://127.0.0.1:8080/healthz");
    expect(
      wrapper
        .findAll("button")
        .find((b) => b.text() === "立即探测")!
        .attributes("disabled"),
    ).toBeDefined();
    request.mockImplementation(async (_path, options) => {
      const body = options?.body as any;
      return {
        ...response,
        revision: 1,
        checks: body.checks.map((c: any) => ({
          ...c,
          result: {
            status: "unknown",
            reason: "AWAITING_RESULT",
            last_checked_at: null,
            duration_ms: null,
            consecutive_failures: 0,
          },
        })),
      };
    });
    await wrapper.find("form").trigger("submit");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("/devices/device/health-checks", {
      method: "PUT",
      body: {
        v: 1,
        revision: 0,
        checks: [
          expect.objectContaining({
            probe: {
              kind: "http",
              url: "http://127.0.0.1:8080/healthz",
              expected_status: 200,
              body_contains: "",
            },
          }),
        ],
      },
    });
    expect(wrapper.text()).toContain("配置已保存");
    expect(wrapper.get(".check-result strong").text()).toBe("暂无结果");
    expect(wrapper.emitted("changed")).toHaveLength(1);
    wrapper.unmount();
  });
  it("distinguishes disabled checks from a pending or saved empty configuration", async () => {
    const disabled: HealthResponse = {
      ...response,
      revision: 1,
      checks: [
        {
          id: "test",
          name: "本机服务",
          enabled: false,
          interval_secs: 30,
          timeout_ms: 3000,
          failure_threshold: 1,
          probe: { kind: "tcp", host: "127.0.0.1", port: 80 },
          result: {
            status: "disabled",
            reason: "DISABLED",
            last_checked_at: null,
            duration_ms: null,
            consecutive_failures: 0,
          },
        },
      ],
    };
    vi.spyOn(api, "request")
      .mockResolvedValueOnce(disabled)
      .mockResolvedValue({ ...response, revision: 2 });
    const wrapper = mount(HealthChecksPanel, { props: { device, user } });
    await flushPromises();
    expect(wrapper.get(".check-result strong").text()).toBe("已停用");
    expect(wrapper.get(".check-result").text()).not.toContain("连续失败");
    await wrapper.get(".check-heading button").trigger("click");
    expect(wrapper.get(".health-empty").text()).toContain("保存后将移除");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(wrapper.get(".health-empty").text()).toBe("尚未配置健康检查。");
    expect(wrapper.get('[role="status"]').text()).toBe("配置已保存");
    expect(wrapper.text()).not.toContain("等待设备探测");
    wrapper.unmount();
  });
  it("read-only roles see results without config or execution actions", async () => {
    vi.spyOn(api, "request").mockResolvedValue(response);
    const wrapper = mount(HealthChecksPanel, {
      props: { device, user: { ...user, role: "auditor" } },
    });
    await flushPromises();
    expect(wrapper.text()).toContain("当前账号仅可查看");
    expect(wrapper.text()).not.toContain("添加检查");
    expect(wrapper.text()).not.toContain("立即探测");
    expect(wrapper.text()).not.toContain("保存配置");
    wrapper.unmount();
  });
});
