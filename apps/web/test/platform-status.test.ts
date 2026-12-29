import { afterEach, it, vi, expect } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { api } from "../src/api/client";
import PlatformStatusPanel from "../src/components/PlatformStatusPanel.vue";
import status from "../../../contracts/v1/fixtures/valid/platform-status.json";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("loads only on demand, pauses on hide, aborts stale data and resumes", async () => {
  vi.useFakeTimers();
  let hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  const request = vi.spyOn(api, "request").mockResolvedValue(status);
  const panel = mount(PlatformStatusPanel);
  expect(request).not.toHaveBeenCalled();
  await panel.get("header button").trigger("click");
  await flushPromises();
  expect(panel.text()).toContain("运行正常");
  await vi.advanceTimersByTimeAsync(15001);
  expect(request).toHaveBeenCalledTimes(2);
  hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(31000);
  expect(request).toHaveBeenCalledTimes(2);
  hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  await flushPromises();
  expect(request).toHaveBeenCalledTimes(3);
  let release!: (v: unknown) => void;
  request.mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  await panel.findAll("[aria-pressed]")[0]!.trigger("click");
  const stale = request.mock.calls.at(-1)![1]?.signal;
  await panel.findAll("[aria-pressed]")[3]!.trigger("click");
  expect(stale?.aborted).toBe(true);
  expect(request.mock.calls.at(-1)![0]).toContain("minutes=1440");
  release({ ...status, devices: { ...status.devices, online: 12345 } });
  await flushPromises();
  expect(panel.text()).not.toContain("12345");
  panel.unmount();
  await vi.advanceTimersByTimeAsync(31000);
  expect(request).toHaveBeenCalledTimes(5);
});
it("warns about storage pressure and clears inaccessible data on failure with backoff", async () => {
  vi.useFakeTimers();
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValue({ ...status, storage: { ...status.storage, free: 1 } });
  const panel = mount(PlatformStatusPanel);
  await panel.get("header button").trigger("click");
  await flushPromises();
  expect(panel.text()).toContain("可用空间不足");
  request.mockRejectedValue(new Error("denied"));
  await vi.advanceTimersByTimeAsync(15001);
  expect(panel.text()).toContain("无法获取平台状态");
  expect(panel.text()).not.toContain("可用空间不足");
  await vi.advanceTimersByTimeAsync(16000);
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(15000);
  expect(request).toHaveBeenCalledTimes(3);
  panel.unmount();
});
