import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import AgentReleasePanel from "../src/components/AgentReleasePanel.vue";
import AgentUpgradePanel from "../src/components/AgentUpgradePanel.vue";
import { api, ApiError } from "../src/api/client";
import type { AgentRelease, AgentReleases } from "../src/agent-releases";
import { formatTime } from "../src/model";
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const manifest = {
  version: "0.3.0",
  arch: "aarch64",
  sha256: "a".repeat(64),
  size: 128,
  upgrade_protocol: 1,
} as const;
const release: AgentRelease = {
  version: manifest.version,
  arch: manifest.arch,
  sha256: manifest.sha256,
  size: 128,
  enabled: true,
  source: "upload",
  created_at: 1,
};
const official: AgentRelease = { ...release, source: "sync" };
function catalog(
  sync: Partial<AgentReleases["sync"]> = {},
  releases: AgentRelease[] = [],
): AgentReleases {
  return {
    v: 1,
    releases,
    sync: {
      enabled: true,
      state: "idle",
      last_checked_at: null,
      last_synced_at: null,
      latest_remote_version: null,
      retry_after: null,
      last_error: null,
      ...sync,
    },
  };
}
const current = {
  state: "up_to_date",
  last_checked_at: 1_800_000_000_000,
  latest_remote_version: official.version,
} as const;
async function choose(w: ReturnType<typeof mount>, index: number, file: File) {
  const input = w.findAll('input[type="file"]')[index]!;
  Object.defineProperty(input.element, "files", {
    configurable: true,
    value: [file],
  });
  await input.trigger("change");
  await flushPromises();
}
const jsonFile = (body: unknown) => {
  const file = new File([JSON.stringify(body)], "agent.json");
  Object.defineProperty(file, "text", {
    value: async () => JSON.stringify(body),
  });
  return file;
};
it("shows the latest official version, last check and all package sources", async () => {
  vi.spyOn(api, "request").mockResolvedValue(
    catalog(current, [
      official,
      { ...release, arch: "x86_64", sha256: "b".repeat(64) },
      {
        ...release,
        version: "0.2.9",
        source: "directory",
        sha256: "c".repeat(64),
      },
    ]),
  );
  const w = mount(AgentReleasePanel);
  await flushPromises();
  const status = w.get('[role="status"]').text();
  expect(status).toContain("官方自动同步");
  expect(status).toContain("已自动同步官方正式版 v0.3.0");
  expect(status).toContain(formatTime(current.last_checked_at));
  expect(
    w.findAll("tbody tr").map((row) => row.get("td:nth-child(3) small").text()),
  ).toEqual(["官方同步", "手动上传", "本地目录"]);
  expect(w.emitted("changed")).toBeUndefined();
  w.unmount();
});
it("polls at two seconds, refreshes upgrades only on new digests and stops on completion", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(catalog({ state: "syncing" }))
    .mockResolvedValueOnce(catalog({ state: "syncing" }))
    .mockResolvedValue(catalog(current, [official]));
  const w = mount(AgentReleasePanel);
  await flushPromises();
  expect(w.text()).toContain("正在后台自动同步官方最新 Agent 安装包…");
  expect(w.text()).not.toContain("立即检查同步");
  await vi.advanceTimersByTimeAsync(1999);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledTimes(2);
  expect(w.emitted("changed")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2000);
  expect(w.emitted("changed")).toHaveLength(1);
  expect(w.get("tbody").text()).toContain("官方同步");
  expect(w.text()).toContain("立即检查同步");
  await vi.advanceTimersByTimeAsync(6000);
  expect(request.mock.calls).toEqual(Array(3).fill(["/agent-releases"]));
  w.unmount();
});
it("refreshes a pending upgrade snapshot when only one architecture synced", async () => {
  vi.useFakeTimers();
  let complete = false;
  let resolveSnapshot!: () => void;
  const pending = new Promise<void>((resolve) => (resolveSnapshot = resolve));
  vi.spyOn(api, "request").mockImplementation(async <T>(path: string) => {
    if (path === "/agent-releases")
      return (
        complete
          ? catalog(
              { state: "error", last_error: "AGENT_SYNC_ASSET_MISSING" },
              [official],
            )
          : catalog({ state: "syncing" })
      ) as T;
    if (path === "/device-groups") return { device_groups: [] } as T;
    const releases = complete ? [official] : [];
    if (!complete) await pending;
    return { releases, devices: [], jobs: [] } as T;
  });
  const w = mount(AgentUpgradePanel);
  await flushPromises();
  complete = true;
  await vi.advanceTimersByTimeAsync(2000);
  expect(w.text()).toContain("正式版缺少安装包");
  resolveSnapshot();
  await flushPromises();
  expect(
    w.get<HTMLSelectElement>('[aria-label="目标版本"]').element.value,
  ).toBe(official.version);
  w.unmount();
});
it.each([
  ["AGENT_SYNC_FAILED", "同步失败，请稍后重试"],
  ["AGENT_SYNC_RATE_LIMITED", "官方下载服务限流"],
  ["AGENT_SYNC_ASSET_MISSING", "正式版缺少安装包"],
  ["AGENT_SYNC_CHECKSUM_MISMATCH", "安装包校验失败"],
  ["AGENT_SYNC_UNTRUSTED_REDIRECT", "下载地址不受信任"],
])(
  "explains %s and the absolute retry time without blocking uploads",
  async (code, description) => {
    const retry = 1_800_000_900_000;
    vi.spyOn(api, "request").mockResolvedValue(
      catalog({ state: "error", last_error: code, retry_after: retry }, [
        official,
      ]),
    );
    const w = mount(AgentReleasePanel);
    await flushPromises();
    expect(w.text()).toContain(description);
    expect(w.text()).not.toContain(code);
    expect(w.text()).toContain(`下次重试 ${formatTime(retry)}`);
    expect(w.text()).toContain("已就绪的安装包与手动上传不受影响");
    expect(w.get("fieldset").attributes("disabled")).toBeUndefined();
    expect(w.text()).toContain("立即检查同步");
    w.unmount();
  },
);
it("explains offline mode without offering an online check", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValue(catalog({ enabled: false }));
  const w = mount(AgentReleasePanel);
  await flushPromises();
  expect(w.text()).toContain(
    "已关闭自动联网同步（FLEET_AGENT_AUTO_SYNC=0），可通过下方手动上传安装包",
  );
  expect(w.text()).not.toContain("立即检查同步");
  await vi.advanceTimersByTimeAsync(4000);
  expect(request).toHaveBeenCalledTimes(1);
  w.unmount();
});
it("requests a manual check with only v, then polls and cancels on unmount", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(catalog())
    .mockResolvedValue(catalog({ state: "syncing" }));
  const w = mount(AgentReleasePanel);
  await flushPromises();
  await w.get(".release-sync button").trigger("click");
  await flushPromises();
  expect(request.mock.calls[1]).toEqual([
    "/agent-releases/sync",
    { method: "POST", body: { v: 1 } },
  ]);
  expect(w.text()).toContain("正在后台自动同步");
  await vi.advanceTimersByTimeAsync(2000);
  expect(request.mock.calls[2]).toEqual(["/agent-releases"]);
  w.unmount();
  await vi.advanceTimersByTimeAsync(6000);
  expect(request).toHaveBeenCalledTimes(3);
});
it.each([
  [429, "RATE_LIMIT", "检查同步过于频繁，请稍后重试"],
  [403, "INTERACTIVE_LOGIN_REQUIRED", "请使用管理员账号登录网页"],
] as const)(
  "explains manual sync rejection %s and preserves the list",
  async (status, code, hint) => {
    vi.spyOn(api, "request")
      .mockResolvedValueOnce(catalog(current, [official]))
      .mockRejectedValueOnce(new ApiError("rejected", status, code));
    const w = mount(AgentReleasePanel);
    await flushPromises();
    await w.get(".release-sync button").trigger("click");
    await flushPromises();
    expect(w.get('[role="alert"]').text()).toContain(hint);
    expect(w.get("tbody").text()).toContain("官方同步");
    expect(
      w.get(".release-sync button").attributes("disabled"),
    ).toBeUndefined();
    w.unmount();
  },
);
it("reads manifest, uploads raw file and exact metadata once, then refreshes versions", async () => {
  vi.spyOn(api, "request")
    .mockResolvedValueOnce(catalog())
    .mockResolvedValue(catalog({}, [release]));
  let resolve!: (v: any) => void;
  const upload = vi
    .spyOn(api, "upload")
    .mockImplementation(() => new Promise((r) => (resolve = r)));
  const w = mount(AgentReleasePanel);
  await flushPromises();
  const binary = new File([new Uint8Array(128)], "agent-linux-aarch64");
  await choose(w, 0, jsonFile(manifest));
  await choose(w, 1, binary);
  expect(w.text()).toContain("v0.3.0 · aarch64");
  await w.get("form").trigger("submit");
  await w.get("form").trigger("submit");
  expect(upload).toHaveBeenCalledTimes(1);
  expect(upload).toHaveBeenCalledWith(
    "/agent-releases/" + manifest.sha256,
    binary,
    manifest,
  );
  resolve({ v: 1, release });
  await flushPromises();
  expect(w.emitted("changed")).toHaveLength(1);
  expect(w.text()).toContain("已保存");
  w.unmount();
});
it("rejects invalid manifests and mismatched sizes before uploading; lost responses allow the same safe retry", async () => {
  vi.spyOn(api, "request").mockResolvedValue(catalog());
  const upload = vi
    .spyOn(api, "upload")
    .mockRejectedValueOnce(new ApiError("lost", 0))
    .mockResolvedValue({ release });
  const w = mount(AgentReleasePanel);
  await flushPromises();
  await choose(w, 0, jsonFile({ ...manifest, arch: "other" }));
  expect(w.text()).toContain("版本清单无效");
  await choose(w, 0, jsonFile(manifest));
  await choose(w, 1, new File(["short"], "agent"));
  await w.get("form").trigger("submit");
  expect(w.text()).toContain("大小与版本清单不一致");
  expect(upload).not.toHaveBeenCalled();
  await choose(w, 1, new File([new Uint8Array(128)], "agent"));
  await w.get("form").trigger("submit");
  await flushPromises();
  expect(w.text()).toContain("上传结果未确认");
  await w.get("form").trigger("submit");
  await flushPromises();
  expect(upload).toHaveBeenCalledTimes(2);
  expect(upload.mock.calls[0]).toEqual(upload.mock.calls[1]);
  w.unmount();
});
it("disables a release with an explicit desired state and refreshes after uncertainty", async () => {
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(catalog({}, [release]))
    .mockRejectedValueOnce(new ApiError("lost", 0))
    .mockResolvedValueOnce(catalog({}, [{ ...release, enabled: false }]));
  const w = mount(AgentReleasePanel);
  await flushPromises();
  await w.get('[aria-label="停用 0.3.0 aarch64"]').trigger("click");
  await flushPromises();
  expect(request.mock.calls[1]).toEqual([
    "/agent-releases/" + manifest.sha256,
    { method: "POST", body: { v: 1, enabled: false } },
  ]);
  expect(w.find('[aria-label="启用 0.3.0 aarch64"]').exists()).toBe(true);
  w.unmount();
});
