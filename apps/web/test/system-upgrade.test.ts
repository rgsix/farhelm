import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import App from "../src/App.vue";
import SystemUpgradePanel from "../src/components/SystemUpgradePanel.vue";
import { api, ApiClient, ApiError } from "../src/api/client";
import {
  auditActionLabels,
  auditFields,
  auditOutcome,
  auditSummary,
} from "../src/audit";
import * as clipboard from "../src/clipboard";
import { formatTime } from "../src/model";
import type { UpgradeJob, UpgradeStatus } from "../src/system-upgrade";
import { writeTabSession } from "../src/tab-session";
import status from "../../../contracts/v1/fixtures/valid/system-upgrade-response.json";
import checked from "../../../contracts/v1/fixtures/valid/system-upgrade-check-response.json";
import queued from "../../../contracts/v1/fixtures/valid/system-upgrade-queued.json";
import requested from "../../../contracts/v1/fixtures/valid/audit-system-upgrade-requested.json";
import denied from "../../../contracts/v1/fixtures/valid/audit-system-upgrade-denied.json";

const path = "/system/upgrade";
const release = checked.latest_release;
const job: UpgradeJob = { ...queued.job, v: 1, state: "queued" };
const idle = { ...status, job: null, latest_release: null };
const target = "更新到 " + release.tag;
const password = '[name="password"]';
const totp = '[name="totp_code"]';
let wrapper: VueWrapper;
afterEach(() => {
  wrapper?.unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  api.setToken(null);
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

async function setup(
  overrides: Partial<UpgradeStatus> = {},
  totpEnabled = false,
) {
  vi.useFakeTimers({ now: job.requested_at });
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValue({ ...idle, ...overrides });
  wrapper = mount(SystemUpgradePanel, { props: { totpEnabled } });
  await flushPromises();
  return request;
}
function button(label: string) {
  const match = wrapper.findAll("button").find((b) => b.text() === label);
  if (!match) throw Error("Missing button " + label);
  return match;
}
async function click(label: string) {
  await button(label).trigger("click");
  await flushPromises();
}
async function submit() {
  await wrapper.get("form").trigger("submit");
  await flushPromises();
}

it("describes platform upgrade requests and each denial in the audit log", () => {
  expect(auditActionLabels[requested.action]).toBe("提交平台升级");
  expect(auditSummary(requested)).toBe("v0.3.8 → v0.3.9");
  expect(auditOutcome(requested)).toBe("已请求");
  expect(auditFields(requested)).toEqual([
    { label: "升级请求编号", value: job.request_id },
    { label: "原版本", value: "0.3.8" },
    { label: "目标版本", value: release.tag },
  ]);
  expect(auditActionLabels[denied.action]).toBe("平台升级验证失败");
  expect(auditOutcome(denied)).toBe("失败 / 拒绝");
  for (const [reason, text] of [
    ["INVALID_CREDENTIALS", "密码不正确"],
    ["TOTP_CODE_REQUIRED", "缺少"],
    ["INVALID_TOTP_CODE", "动态码无效或已使用"],
  ]) {
    const event = { ...denied, detail: { reason } };
    expect(auditSummary(event)).toContain(text);
    expect(auditFields(event)).toEqual([
      { label: "原因", value: auditSummary(event) },
    ]);
  }
});

it.each([
  [path, "POST", "INVALID_CREDENTIALS", false],
  [path, "POST", "INVALID_TOTP_CODE", false],
  [path, "POST", "SESSION_INVALID", true],
  [path, "GET", "INVALID_CREDENTIALS", true],
  ["/me", "GET", "INVALID_TOTP_CODE", true],
] as const)(
  "handles 401 for %s %s %s without confusing confirmation and session expiry",
  async (endpoint, method, error, expired) => {
    const client = new ApiClient();
    client.setToken("active");
    client.onUnauthorized = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ error }, { status: 401 })),
    );
    await expect(client.request(endpoint, { method })).rejects.toMatchObject({
      status: 401,
      code: error,
    });
    expect(client.onUnauthorized).toHaveBeenCalledTimes(expired ? 1 : 0);
  },
);

it.each([
  ["native-systemd", true, "网页一键更新已启用", "仅支持官方最新正式版"],
  ["native-systemd", false, "网页一键更新已禁用", "命令行更新"],
  ["other", false, "非原生 systemd 部署", "支持检查新版本"],
] as const)(
  "reads version and capabilities for %s with web upgrades %s",
  async (deployment_mode, web_upgrade_enabled, label, help) => {
    const request = await setup({ deployment_mode, web_upgrade_enabled });
    expect(request.mock.calls[0][0]).toBe(path);
    expect(request.mock.calls[0][1]?.method ?? "GET").toBe("GET");
    expect(wrapper.text()).toContain("v" + status.current_version);
    expect(wrapper.text()).toContain(label);
    expect(wrapper.text()).toContain(help);
    expect(wrapper.text()).not.toContain("暂未发布");
    expect(button("检查更新").attributes("disabled")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request).toHaveBeenCalledOnce();
  },
);

it("offers a manual retry after initial connection failure, without assuming a restart", async () => {
  const request = vi
    .spyOn(api, "request")
    .mockRejectedValueOnce(new ApiError("offline", 0))
    .mockResolvedValueOnce(idle);
  wrapper = mount(SystemUpgradePanel, { props: { totpEnabled: false } });
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain(
    "读取版本与更新状态失败",
  );
  expect(wrapper.text()).not.toContain("正在等待恢复连接");
  await click("重新读取");
  expect(request).toHaveBeenCalledTimes(2);
  expect(wrapper.text()).toContain("v" + status.current_version);
});

it("checks explicitly and renders GitHub release metadata and untrusted notes as plain text", async () => {
  const request = await setup();
  const notes =
    "<img src=x onerror=alert(1)>\n<script>alert(2)</script>\n  text";
  request.mockResolvedValueOnce({
    ...checked,
    latest_release: { ...release, notes },
  });
  await click("检查更新");
  expect(request).toHaveBeenLastCalledWith(path + "/check", {
    method: "POST",
    body: { v: 1 },
  });
  expect(wrapper.text()).toContain(release.tag);
  expect(wrapper.text()).toContain(release.name);
  expect(wrapper.text()).toContain(formatTime(release.published_at));
  expect(wrapper.get("a").attributes()).toMatchObject({
    href: release.html_url,
    target: "_blank",
    rel: "noopener noreferrer",
  });
  expect(wrapper.get('[aria-label="更新说明"]').element.textContent).toBe(
    notes,
  );
  expect(wrapper.find("img,script").exists()).toBe(false);
  expect(button(target).isVisible()).toBe(true);
  expect(wrapper.find("form").exists()).toBe(false);
});

it("replaces a cached update with the latest check time, then distinguishes no official release", async () => {
  const request = await setup({ latest_release: release });
  request
    .mockResolvedValueOnce({
      ...checked,
      current_version: release.version,
      latest_release: { ...release, update_available: false },
    })
    .mockResolvedValueOnce({
      ...checked,
      latest_release: null,
      no_release: true,
    });
  await click("检查更新");
  expect(wrapper.text()).toContain("当前已是最新正式版");
  expect(wrapper.text()).toContain(formatTime(release.checked_at));
  expect(wrapper.text()).not.toContain(target);
  await click("检查更新");
  expect(wrapper.text()).toContain("官方仓库暂未发布正式版");
  expect(wrapper.text()).not.toContain("当前已是最新正式版");
  expect(wrapper.find("a").exists()).toBe(false);
});

it.each([
  [new ApiError("offline"), "检查更新失败"],
  [
    new ApiError("upstream", 502, "RELEASE_CHECK_FAILED"),
    "无法获取 GitHub 正式版",
  ],
  [new ApiError("slow down", 429, "RATE_LIMIT"), "请求过于频繁"],
] as const)(
  "reports check failures without entering restart polling: %s",
  async (failure, message) => {
    const request = await setup();
    request.mockRejectedValueOnce(failure);
    await click("检查更新");
    expect(wrapper.get('[role="alert"]').text()).toContain(message);
    expect(button("检查更新").attributes("disabled")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(6000);
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it.each(["native-systemd", "other"] as const)(
  "copies only the tagged CLI command when disabled on %s",
  async (deployment_mode) => {
    const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue();
    await setup({
      deployment_mode,
      web_upgrade_enabled: false,
      latest_release: release,
    });
    expect(wrapper.text()).not.toContain(target);
    expect(wrapper.text().includes("拉取新镜像")).toBe(
      deployment_mode === "other",
    );
    const command = "sudo farhelm-upgrade --ref " + release.tag;
    expect(wrapper.get("code").text()).toBe(command);
    await click("复制命令");
    expect(copy).toHaveBeenCalledWith(command);
    expect(wrapper.text()).toContain("更新命令已复制");
    copy.mockRejectedValueOnce(new Error("blocked"));
    await click("复制命令");
    expect(wrapper.text()).toContain("请手动复制");
  },
);

it("requires a password, clears cancelled input and omits TOTP when disabled", async () => {
  const request = await setup({ latest_release: release });
  await click(target);
  expect(wrapper.text()).toContain("非 root");
  expect(wrapper.text()).toContain("5–15 秒");
  expect(wrapper.text()).toContain("离线备份 SQLite");
  expect(wrapper.text()).toContain("自动回滚");
  expect(wrapper.get(password).attributes()).toMatchObject({
    type: "password",
    required: "",
    autocomplete: "current-password",
  });
  expect(wrapper.find(totp).exists()).toBe(false);
  await submit();
  expect(request).toHaveBeenCalledOnce();
  await wrapper.get(password).setValue("cancel me");
  await click("取消");
  await click(target);
  expect(wrapper.get<HTMLInputElement>(password).element.value).toBe("");
  await wrapper.get(password).setValue("test password");
  request.mockResolvedValueOnce(queued);
  await submit();
  expect(request).toHaveBeenLastCalledWith(path, {
    method: "POST",
    body: { v: 1, target_tag: release.tag, password: "test password" },
  });
  expect(wrapper.text()).toContain("排队等待升级器接管");
  expect(wrapper.find("form").exists()).toBe(false);
});

it("requires exactly six digits, preserves leading zeros, clears both fields before the response and submits once", async () => {
  const request = await setup({ latest_release: release }, true);
  await click(target);
  expect(wrapper.get(totp).attributes()).toMatchObject({
    required: "",
    inputmode: "numeric",
    maxlength: "6",
    autocomplete: "one-time-code",
  });
  expect(wrapper.text()).toContain("不支持恢复码");
  await wrapper.get(password).setValue("admin password");
  for (const invalid of ["", "12345", "abcd12", "1234567", "ABCD-1234"]) {
    await wrapper.get(totp).setValue(invalid);
    expect(button("确认更新").attributes("disabled")).toBeDefined();
    await submit();
  }
  expect(request).toHaveBeenCalledOnce();
  let finish!: (result: unknown) => void;
  request.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await wrapper.get(totp).setValue("012345");
  await submit();
  await submit();
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith(path, {
    method: "POST",
    body: {
      v: 1,
      target_tag: release.tag,
      password: "admin password",
      totp_code: "012345",
    },
  });
  expect(wrapper.get<HTMLInputElement>(password).element.value).toBe("");
  expect(wrapper.get<HTMLInputElement>(totp).element.value).toBe("");
  finish(queued);
  await flushPromises();
  expect(wrapper.find("form").exists()).toBe(false);
  expect(wrapper.text()).not.toContain(target);
  request.mockResolvedValueOnce({
    ...status,
    job: { ...job, state: "building" },
  });
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.text()).toContain("构建新版控制台");
});

it.each([
  ["INVALID_CREDENTIALS", 401, "当前管理员密码不正确"],
  ["TOTP_CODE_REQUIRED", 400, "缺少两步验证"],
  ["INVALID_TOTP_CODE", 401, "动态码无效或已使用"],
  ["WEB_UPGRADE_DISABLED", 409, "网页一键更新已禁用"],
  ["UPGRADE_ALREADY_IN_PROGRESS", 409, "已有升级任务"],
  ["INVALID_UPGRADE_TARGET", 400, "目标必须是官方正式版"],
  ["UPGRADE_NOT_NEWER", 409, "目标版本不高于当前版本"],
  ["UPGRADE_TARGET_MISMATCH", 409, "最新正式版已变更"],
  ["RELEASE_CHECK_FAILED", 502, "无法获取 GitHub"],
  ["RATE_LIMIT", 429, "请求过于频繁"],
  ["UPGRADE_STORAGE_FAILURE", 503, "无法写入升级请求"],
  ["INTERACTIVE_LOGIN_REQUIRED", 403, "管理员账号登录网页"],
  ["AUDIT_STORAGE_FAILURE", 503, "审计记录写入失败"],
  ["AUDIT_STORAGE_LOW", 507, "审计存储空间不足"],
  ["REVISION_CONFLICT", 409, "账号验证信息已变更"],
] as const)(
  "localizes %s and clears failed confirmation input",
  async (code, httpStatus, message) => {
    const request = await setup({ latest_release: release }, true);
    await click(target);
    await wrapper.get(password).setValue("wrong password");
    await wrapper.get(totp).setValue("112233");
    request.mockRejectedValueOnce(new ApiError("rejected", httpStatus, code));
    await submit();
    expect(wrapper.get('[role="alert"]').text()).toContain(message);
    expect(wrapper.text()).not.toContain(code);
    for (const field of wrapper.findAll<HTMLInputElement>("input"))
      expect(field.element.value).toBe("");
    if (code === "UPGRADE_TARGET_MISMATCH")
      expect(wrapper.text()).not.toContain(target);
  },
);

it("does not retry an unconfirmed submission", async () => {
  const request = await setup({ latest_release: release });
  await click(target);
  await wrapper.get(password).setValue("test password");
  request.mockRejectedValueOnce(new ApiError("offline", 0));
  await submit();
  expect(wrapper.get('[role="alert"]').text()).toContain(
    "无法确认升级请求是否已提交",
  );
  expect(wrapper.find("form").exists()).toBe(false);
  expect(wrapper.text()).not.toContain(target);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(request).toHaveBeenCalledTimes(2);
});

it("monitors an already running upgrade without retrying the competing submission", async () => {
  const request = await setup({ latest_release: release });
  await click(target);
  await wrapper.get(password).setValue("test password");
  request
    .mockRejectedValueOnce(
      new ApiError("conflict", 409, "UPGRADE_ALREADY_IN_PROGRESS"),
    )
    .mockResolvedValueOnce(status)
    .mockResolvedValueOnce({ ...status, job: { ...job, state: "building" } });
  await submit();
  expect(wrapper.text()).toContain("排队等待升级器接管");
  expect(wrapper.find("form").exists()).toBe(false);
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.text()).toContain("构建新版控制台");
  expect(request.mock.calls.map(([, opts]) => opts?.method ?? "GET")).toEqual([
    "GET",
    "POST",
    "GET",
    "GET",
  ]);
});

it("warns on a stale watcher but only permits resubmission after five minutes in the queue", async () => {
  const stale = { ...job, requested_at: job.requested_at - 298_000 };
  const request = await setup({
    latest_release: release,
    job: stale,
    watcher_stale: true,
  });
  expect(wrapper.get(".notice.warning").text()).toContain("请求排队超时");
  expect(wrapper.get(".notice.warning code").text()).toBe(
    "systemctl status farhelm-upgrade.path",
  );
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.text()).not.toContain(target);
  await vi.advanceTimersByTimeAsync(2000);
  await click(target);
  await wrapper.get(password).setValue("test password");
  request.mockResolvedValueOnce({
    ...status,
    job: { ...job, state: "validating" },
  });
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.find("form").exists()).toBe(false);
  expect(wrapper.text()).not.toContain(target);
  expect(wrapper.text()).toContain("核验官方正式版");
});

it("ignores a late poll of the expired queue after a new submission", async () => {
  const stale = { ...job, requested_at: job.requested_at - 301_000 };
  const request = await setup({
    latest_release: release,
    job: stale,
    watcher_stale: true,
  });
  await click(target);
  await wrapper.get(password).setValue("test password");
  let finish!: (v: unknown) => void;
  request.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await vi.advanceTimersByTimeAsync(2000);
  const read = request.mock.calls.at(-1)![1]?.signal;
  const nextJob = {
    ...job,
    request_id: "new-upgrade-request",
    requested_at: Date.now(),
  };
  request.mockResolvedValueOnce({ v: 1, job: nextJob });
  await submit();
  expect(read?.aborted).toBe(true);
  finish(status);
  await flushPromises();
  expect(wrapper.text()).not.toContain("请求排队超时");
  expect(wrapper.text()).not.toContain(target);
  request.mockResolvedValueOnce({
    ...status,
    job: { ...nextJob, state: "building" },
  });
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.text()).toContain("构建新版控制台");
  expect(request).toHaveBeenCalledTimes(4);
});

it("follows each step at two-second intervals and stops on unmount", async () => {
  const request = await setup({ job, latest_release: release });
  expect(wrapper.text()).toContain("排队等待升级器接管");
  expect(wrapper.get("progress").attributes()).toMatchObject({
    value: "1",
    max: "6",
  });
  expect(wrapper.text()).not.toContain(target);
  await vi.advanceTimersByTimeAsync(1999);
  expect(request).toHaveBeenCalledOnce();
  for (const [state, label, value] of [
    ["validating", "核验官方正式版", "2"],
    ["downloading", "下载正式版源码", "3"],
    ["building", "构建新版控制台", "4"],
    ["backing_up", "停服并离线备份数据库", "5"],
    ["restarting", "切换版本并重启", "6"],
  ]) {
    request.mockResolvedValueOnce({ ...status, job: { ...job, state } });
    await vi.advanceTimersByTimeAsync(value === "2" ? 1 : 2000);
    expect(wrapper.text()).toContain(label);
    expect(wrapper.get("progress").attributes("value")).toBe(value);
    expect(wrapper.text()).not.toContain(target);
  }
  wrapper.unmount();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(request).toHaveBeenCalledTimes(6);
  for (const [url, options] of request.mock.calls) {
    expect(url).toBe(path);
    expect(options?.method ?? "GET").toBe("GET");
  }
});

it("never overlaps pending reads and aborts them when leaving settings", async () => {
  const request = await setup({ job });
  let finish!: (v: unknown) => void;
  request.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await vi.advanceTimersByTimeAsync(8000);
  expect(request).toHaveBeenCalledTimes(2);
  wrapper.unmount();
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  finish(status);
  await flushPromises();
  await vi.advanceTimersByTimeAsync(4000);
  expect(request).toHaveBeenCalledTimes(2);
});

const success = {
  ...idle,
  current_version: release.version,
  job: {
    ...job,
    state: "succeeded",
    to_version: release.version,
    backup_dir: "backup-20261231",
    finished_at: job.updated_at + 20_000,
  },
};
const reconnecting = "控制台正在备份并重启切换到新版本，正在等待恢复连接…";

it("keeps update checks available when an older completed job no longer matches the running version", async () => {
  const request = await setup({
    job: { ...success.job, state: "succeeded" },
    current_version: "0.4.0",
  });
  expect(wrapper.text()).toContain("上次升级记录与当前运行版本不一致");
  expect(wrapper.text()).not.toContain("已升级到");
  request.mockResolvedValueOnce({
    ...checked,
    current_version: "0.4.0",
    latest_release: { ...release, update_available: false },
  });
  await click("检查更新");
  expect(wrapper.text()).toContain("当前已是最新正式版");
});

it("tolerates network and proxy outages and confirms success only on the running target version", async () => {
  const request = await setup({ job: { ...job, state: "backing_up" } });
  for (const error of [
    new TypeError("Failed to fetch"),
    ...[0, 502, 503, 504].map((code) => new ApiError("offline", code)),
  ]) {
    request.mockRejectedValueOnce(error);
    await vi.advanceTimersByTimeAsync(2000);
    expect(wrapper.text()).toContain(reconnecting);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  }
  request.mockResolvedValueOnce(success);
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.text()).not.toContain(reconnecting);
  expect(wrapper.get(".notice.success").text()).toContain(
    "已升级到 " + release.tag,
  );
  expect(wrapper.text()).toContain(success.job.backup_dir);
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  await click("刷新页面加载新版界面");
  expect(reload).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(request).toHaveBeenCalledTimes(7);
});

it.each([
  [
    "rolled_back",
    "新版启动或健康检查失败，已自动回滚到原版本与数据",
    "health check failed",
    "backup-20261231",
  ],
  ["failed", "升级已中止，原服务保持运行", "build failed", null],
] as const)(
  "displays %s and its error after reconnecting, then ends polling",
  async (state, message, error, backup_dir) => {
    const request = await setup({ job: { ...job, state: "restarting" } });
    request
      .mockRejectedValueOnce(new ApiError("offline", 502))
      .mockResolvedValueOnce({
        ...idle,
        job: { ...job, state, error, backup_dir, finished_at: Date.now() },
      });
    await vi.advanceTimersByTimeAsync(2000);
    expect(wrapper.text()).toContain(reconnecting);
    await vi.advanceTimersByTimeAsync(2000);
    expect(wrapper.text()).not.toContain(reconnecting);
    expect(wrapper.text()).toContain(message);
    expect(wrapper.text()).toContain(error);
    if (backup_dir) expect(wrapper.text()).toContain(backup_dir);
    expect(wrapper.text()).not.toContain("刷新页面加载新版界面");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request).toHaveBeenCalledTimes(3);
  },
);

it.each([
  ["missing record", { ...idle, job: null }, "升级请求编号"],
  [
    "unrelated request",
    { ...success, job: { ...success.job, request_id: "other-upgrade" } },
    "升级请求编号",
  ],
  [
    "wrong running version",
    { ...success, current_version: "0.3.7" },
    "版本不一致",
  ],
  [
    "different target",
    {
      ...success,
      current_version: "0.4.0",
      job: {
        ...success.job,
        target_tag: "v0.4.0",
        target_version: "0.4.0",
        to_version: "0.4.0",
      },
    },
    "版本不一致",
  ],
  [
    "rollback to unexpected version",
    {
      ...success,
      job: {
        ...success.job,
        state: "rolled_back",
        to_version: null,
        error: "health check failed",
      },
    },
    "版本不一致",
  ],
] as const)(
  "does not report success on reconnect with %s",
  async (_case, next, message) => {
    const request = await setup({ job: { ...job, state: "restarting" } });
    request
      .mockRejectedValueOnce(new ApiError("gateway", 503))
      .mockResolvedValueOnce(next);
    await vi.advanceTimersByTimeAsync(4000);
    expect(wrapper.get('[role="alert"]').text()).toContain(message);
    expect(wrapper.text()).not.toContain("已升级到");
    expect(wrapper.text()).not.toContain("已自动回滚");
    expect(wrapper.text()).not.toContain("刷新页面加载新版界面");
  },
);

it("limits each continuous restart outage to five minutes and offers a manual refresh", async () => {
  const request = await setup({ job: { ...job, state: "restarting" } });
  request.mockRejectedValue(new ApiError("offline", 504));
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.text()).toContain(reconnecting);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(wrapper.get('[role="alert"]').text()).toContain("请手动刷新页面");
  expect(button("刷新页面").isVisible()).toBe(true);
  const calls = request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(request).toHaveBeenCalledTimes(calls);
});

it("does not mask a permission error as a restart", async () => {
  const request = await setup({ job });
  request.mockRejectedValueOnce(
    new ApiError("denied", 403, "INTERACTIVE_LOGIN_REQUIRED"),
  );
  await vi.advanceTimersByTimeAsync(6000);
  expect(wrapper.get('[role="alert"]').text()).toContain("管理员账号登录网页");
  expect(wrapper.text()).not.toContain(reconnecting);
  expect(request).toHaveBeenCalledTimes(2);
});

async function mountSettings() {
  writeTabSession({ token: "saved-session", view: "settings" });
  wrapper = mount(App, {
    global: {
      stubs: {
        AlertBell: true,
        TotpSettingsPanel: true,
        PlatformStatusPanel: true,
        SystemSettingsPanel: true,
        ConnectionLimitsPanel: true,
        NetworkSettingsPanel: true,
        CertificateSettingsPanel: true,
      },
    },
  });
  await flushPromises();
}

it("keeps the settings page connected through a simultaneous identity refresh outage and rechecks the session on recovery", async () => {
  vi.useFakeTimers({ now: job.requested_at });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  let offline = false;
  let upgraded = false;
  const request = vi.spyOn(api, "request").mockImplementation(async (url) => {
    if (offline) throw new ApiError("gateway", 503);
    if (url === "/me")
      return {
        id: "u1",
        username: "operator",
        role: "admin",
        device_scope: "*",
      };
    if (url === path)
      return upgraded
        ? success
        : { ...status, job: { ...job, state: "restarting" } };
    return {};
  });
  await mountSettings();
  offline = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(wrapper.text()).toContain(reconnecting);
  expect(wrapper.text()).not.toContain("身份校验刷新失败");
  request.mockClear();
  offline = false;
  upgraded = true;
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.text()).toContain("已升级到 " + release.tag);
  expect(request).toHaveBeenCalledWith("/me");
  expect(wrapper.text()).not.toContain("身份校验刷新失败");
  offline = true;
  await vi.advanceTimersByTimeAsync(8000);
  expect(wrapper.text()).toContain("身份校验刷新失败");
});

it.each([
  ["admin", undefined, true],
  ["admin", "automation-token", false],
  ["business", undefined, false],
] as const)(
  "limits upgrade navigation and requests for %s with token %s",
  async (role, api_token_id, visible) => {
    const user = {
      id: "u1",
      username: "operator",
      role,
      api_token_id,
      totp_enabled: true,
      device_scope: "*",
    };
    const request = vi.spyOn(api, "request").mockImplementation(async (url) => {
      if (url === "/me") return user;
      if (url === path) {
        if (!visible) throw new ApiError("forbidden", 403);
        return { ...idle, latest_release: release };
      }
      return { devices: [], tasks: [], sessions: [], audit: [] };
    });
    await mountSettings();
    const items = wrapper.findAll(".settings-nav-item").map((b) => b.text());
    expect(items.includes("版本与更新")).toBe(visible);
    expect(wrapper.find("#settings-section-upgrade").exists()).toBe(visible);
    expect(wrapper.findComponent(SystemUpgradePanel).exists()).toBe(visible);
    expect(
      request.mock.calls.filter(([url]) => url.startsWith(path)),
    ).toHaveLength(visible ? 1 : 0);
    if (visible) {
      expect(items.indexOf("版本与更新")).toBe(
        items.indexOf("平台运行状态") + 1,
      );
      await click("版本与更新");
      expect(button("版本与更新").attributes("aria-current")).toBe("location");
      await click(target);
      expect(wrapper.find(totp).exists()).toBe(true);
    }
  },
);
