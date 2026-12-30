import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import App from "../src/App.vue";
import TotpSettingsPanel from "../src/components/TotpSettingsPanel.vue";
import AccessManagementPanel from "../src/components/AccessManagementPanel.vue";
import { api, ApiError } from "../src/api/client";
import { qrMatrix, qrSvgPath } from "../src/qrcode";
import { readTabSession, writeTabSession } from "../src/tab-session";

const account = {
  id: "u1",
  username: "demo",
  role: "admin",
  device_scope: "*",
  totp_enabled: false,
};
const secret = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const uri = `otpauth://totp/Farhelm:demo?secret=${secret}&issuer=Farhelm&algorithm=SHA1&digits=6&period=30`;
const recovery_codes = Array.from(
  { length: 8 },
  (_, i) => "ABCD-234" + (i + 2),
);
let wrapper: VueWrapper;
afterEach(() => {
  wrapper?.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  api.setToken(null);
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});
function button(label: string) {
  const match = wrapper.findAll("button").find((b) => b.text() === label);
  if (!match) throw Error("Missing button " + label);
  return match;
}
function consoleApi(enabled = false, api_token_id?: string) {
  const user = { ...account, totp_enabled: enabled, api_token_id };
  return vi.spyOn(api, "request").mockImplementation(async (path, options) => {
    if (path === "/login")
      return enabled
        ? {
            v: 1,
            mfa_required: true,
            challenge_token: "short-lived",
            expires_at: Date.now() + 300000,
          }
        : { user, access_token: "session" };
    if (path === "/login/totp") {
      const code = (options?.body as { code: string }).code;
      if (code === "000000")
        throw new ApiError("invalid", 401, "INVALID_TOTP_CODE");
      if (code === "111111")
        throw new ApiError("已过期", 401, "MFA_CHALLENGE_EXPIRED");
      return { user, access_token: "session" };
    }
    if (path === "/me") return user;
    if (path === "/me/totp")
      return { enabled, enabled_at: null, recovery_remaining: 0 };
    return {
      device_groups: [],
      devices: [],
      tasks: [],
      sessions: [],
      audit: [],
    };
  });
}
async function submit() {
  await wrapper.get("form").trigger("submit");
  await flushPromises();
}
async function login() {
  await wrapper.get('[name="username"]').setValue("demo");
  await wrapper.get('[name="password"]').setValue("test-password");
  await submit();
}
it("keeps the challenge out of tab storage, focuses MFA, permits retry and only stores a verified session", async () => {
  const request = consoleApi(true);
  wrapper = mount(App, { attachTo: document.body });
  await login();
  expect(wrapper.get("h2").text()).toBe("两步验证");
  expect(document.activeElement).toBe(wrapper.get('[name="code"]').element);
  expect(wrapper.find('[name="password"]').exists()).toBe(false);
  expect(readTabSession()).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  await wrapper.get('[name="code"]').setValue("000000");
  await submit();
  expect(wrapper.get('[role="alert"]').text()).toContain("无效");
  await wrapper.get('[name="code"]').setValue(recovery_codes[0]);
  await submit();
  expect(request).toHaveBeenCalledWith("/login/totp", {
    method: "POST",
    body: { v: 1, challenge_token: "short-lived", code: recovery_codes[0] },
  });
  expect(readTabSession()?.token).toBe("session");
  expect(wrapper.find(".totp-dot").exists()).toBe(true);
  expect(wrapper.find(".totp-reminder").exists()).toBe(false);
});
it("returns to password login on demand or when a challenge expires", async () => {
  consoleApi(true);
  wrapper = mount(App);
  await login();
  await button("返回重新登录").trigger("click");
  expect(
    (wrapper.get('[name="password"]').element as HTMLInputElement).value,
  ).toBe("");
  await login();
  await wrapper.get('[name="code"]').setValue("111111");
  await submit();
  expect(wrapper.find('[name="password"]').exists()).toBe(true);
  expect(wrapper.text()).toContain("已过期");
});
it("keeps recommendations optional, opens settings on demand and honors dismissal across a tab refresh", async () => {
  consoleApi();
  wrapper = mount(App, { global: { stubs: { teleport: true } } });
  await login();
  expect(wrapper.get(".totp-reminder").text()).toContain("建议开启");
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  await button("立即开启").trigger("click");
  await flushPromises();
  expect(wrapper.find('[name="current_password"]').exists()).toBe(true);
  await wrapper.get('[aria-label="关闭设置"]').trigger("click");
  await button("稍后提醒").trigger("click");
  expect(wrapper.find(".totp-reminder").exists()).toBe(false);
  wrapper.unmount();
  wrapper = mount(App);
  await flushPromises();
  expect(wrapper.find(".totp-reminder").exists()).toBe(false);
  expect(wrapper.find('[aria-label="两步验证"]').exists()).toBe(true);
});
it("never suggests binding or opens settings for an API principal", async () => {
  writeTabSession({ token: "api", view: "devices" });
  consoleApi(false, "token");
  wrapper = mount(App);
  await flushPromises();
  expect(wrapper.find(".totp-reminder").exists()).toBe(false);
  expect(wrapper.find('[aria-label="两步验证"]').exists()).toBe(false);
});
async function panel(enabled: boolean) {
  const request = vi.spyOn(api, "request").mockImplementation(async (path) => {
    if (path === "/me/totp")
      return {
        enabled,
        enabled_at: enabled ? 1700000000000 : null,
        recovery_remaining: enabled ? 5 : 0,
      };
    if (path === "/me/totp/setup") return { secret, otpauth_uri: uri };
    if (path === "/me/totp/disable") return { enabled: false };
    return { enabled: true, enabled_at: Date.now(), recovery_codes };
  });
  wrapper = mount(TotpSettingsPanel, {
    props: { username: "demo" },
    global: { stubs: { teleport: true } },
  });
  await flushPromises();
  return request;
}
it("renders the QR with a four-module quiet zone, clears secrets and displays recovery codes once", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const request = await panel(false);
  await wrapper.get('[name="current_password"]').setValue("pass");
  await submit();
  expect(request).toHaveBeenCalledWith("/me/totp/setup", {
    method: "POST",
    body: { v: 1, current_password: "pass" },
  });
  const svg = wrapper.get(".totp-qr");
  const matrix = qrMatrix(uri);
  expect(svg.attributes("viewBox")).toBe(
    `-4 -4 ${matrix.length + 8} ${matrix.length + 8}`,
  );
  expect(svg.get("path").attributes("d")).toBe(qrSvgPath(matrix));
  expect(wrapper.text()).toContain(secret);
  await button("复制密钥").trigger("click");
  expect(writeText).toHaveBeenCalledWith(secret);
  await wrapper.get('[name="code"]').setValue("012345");
  await submit();
  expect(request).toHaveBeenCalledWith("/me/totp/enable", {
    method: "POST",
    body: { v: 1, code: "012345" },
  });
  expect(wrapper.text()).not.toContain(secret);
  expect(wrapper.text()).toContain("仅展示一次");
  expect(wrapper.findAll(".recovery-list code").map((el) => el.text())).toEqual(
    recovery_codes,
  );
  await button("复制全部恢复码").trigger("click");
  expect(writeText).toHaveBeenCalledWith(recovery_codes.join("\n"));
  await button("我已保存").trigger("click");
  expect(wrapper.emitted("close")).toHaveLength(1);
});
it.each(["disable", "recovery-codes"])(
  "protects %s with password and code",
  async (op) => {
    const request = await panel(true);
    expect(wrapper.text()).toContain("5 个");
    await button(op === "disable" ? "关闭两步验证" : "重新生成恢复码").trigger(
      "click",
    );
    const code = op === "disable" ? recovery_codes[0] : "012345";
    await wrapper.get('[name="current_password"]').setValue("pass");
    await wrapper.get('[name="code"]').setValue(code);
    await submit();
    expect(request).toHaveBeenCalledWith("/me/totp/" + op, {
      method: "POST",
      body: { v: 1, current_password: "pass", code },
    });
    if (op === "disable") expect(wrapper.text()).toContain("两步验证已关闭");
    else expect(wrapper.findAll(".recovery-list code")).toHaveLength(8);
  },
);
it("requires admin confirmation before resetting an enabled user with the displayed revision", async () => {
  const user = {
    ...account,
    enabled: true,
    revision: 3,
    totp_enabled: true,
    group_ids: [],
    role_names: [],
    effective_device_scope: "*",
  };
  const request = vi.spyOn(api, "request").mockResolvedValue({
    users: [user, { ...user, id: "u2", totp_enabled: false }],
    roles: [],
    groups: [],
    device_groups: [],
  });
  const confirm = vi
    .spyOn(window, "confirm")
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true);
  wrapper = mount(AccessManagementPanel, {
    props: { currentUserId: "admin", devices: [] },
  });
  await flushPromises();
  expect(wrapper.text()).toContain("2FA 已开启");
  expect(wrapper.text()).toContain("2FA 未开启");
  expect(wrapper.findAll('[aria-label^="重置 2FA"]')).toHaveLength(1);
  await button("重置 2FA").trigger("click");
  expect(request).toHaveBeenCalledTimes(1);
  await button("重置 2FA").trigger("click");
  await flushPromises();
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledWith("/users/u1/totp/reset", {
    method: "POST",
    body: { v: 1, revision: 3 },
  });
});
it.each(["L", "M"] as const)(
  "encodes QR %s byte capacities with finder, timing and version boundaries",
  (level) => {
    const limits =
      level === "L"
        ? [17, 32, 53, 78, 106, 134, 154, 192, 230, 271]
        : [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
    limits.forEach((limit, index) => {
      const matrix = qrMatrix("a".repeat(limit), level);
      const n = 21 + 4 * index;
      expect(matrix.length).toBe(n);
      expect(
        matrix.every(
          (row) =>
            row.length === n && row.every((bit) => typeof bit === "boolean"),
        ),
      ).toBe(true);
      for (const [x, y] of [
        [0, 0],
        [0, n - 7],
        [n - 7, 0],
      ]) {
        expect(
          matrix.slice(y, y + 7).map((row) =>
            row
              .slice(x, x + 7)
              .map(Number)
              .join(""),
          ),
        ).toEqual([
          "1111111",
          "1000001",
          "1011101",
          "1011101",
          "1011101",
          "1000001",
          "1111111",
        ]);
      }
      expect(matrix[6][8]).toBe(true);
      expect(matrix[6][9]).toBe(false);
      expect(matrix[n - 8][8]).toBe(true);
      if (index < 9)
        expect(qrMatrix("a".repeat(limit + 1), level).length).toBe(n + 4);
      else
        expect(() => qrMatrix("a".repeat(limit + 1), level)).toThrow(
          RangeError,
        );
    });
    expect(qrMatrix("测".repeat(6), level).length).toBe(25);
  },
);

it("preserves independently decoded provisioning symbols including version and ECC bits", () => {
  // Both test symbols were decoded to the complete URI with macOS Core Image.
  const sample = uri.replace("Farhelm:demo", "Farhelm:test%40example.com");
  const digest = (level: "L" | "M") =>
    createHash("sha256")
      .update(JSON.stringify(qrMatrix(sample, level)))
      .digest("hex");
  expect(digest("L")).toBe(
    "84c81ff18901fb5a1b41dc90d7cf371e12765d2d84164df5e8199852495ca20d",
  );
  expect(digest("M")).toBe(
    "f5980b2cd89a149a56c087d318272c47ce72dd31c4578b59217e99f35e341e6d",
  );
});
