import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { api } from "../src/api/client";
import ProcessActions from "../src/components/ProcessActions.vue";
import TaskDetail from "../src/components/TaskDetail.vue";
import type { Task } from "../src/api/types";
const row = {
  name: "worker",
  pid: 42,
  ppid: 1,
  state: "S",
  ref: "a".repeat(32),
  cpu: 210,
  rss: 1024,
  virtual_bytes: 4096,
  user: "dev",
  uid: 501,
  threads: 4,
  started_at: Date.now() - 45000,
  blocked: null,
  service: null,
};
const props = {
  base: "/devices/one/processes",
  row,
  deviceName: "test",
  stale: false,
  canForce: true,
};
const pin = {
  row,
  signal: "Term",
  confirmation: "approval",
  task_id: "test",
  remaining_ms: 15000,
};
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("only after a running TERM receipt, force needs its own approval and a matching PID", async () => {
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValueOnce(pin)
    .mockResolvedValueOnce({
      task_id: "test",
      signal: "Term",
      result: { outcome: "running" },
    })
    .mockResolvedValueOnce({ ...pin, signal: "Kill", task_id: "other" });
  const w = mount(ProcessActions, { props });
  const click = async (name: string) => {
    await w
      .findAll("button")
      .find((b) => b.text() === name)!
      .trigger("click");
    await flushPromises();
  };
  expect(w.text()).not.toContain("强制结束");
  await click("请求结束");
  expect(
    w.get(".actions button:last-child").attributes("disabled"),
  ).toBeDefined();
  await w.get("input").setValue("process stuck");
  await click("确认发送");
  expect(request).toHaveBeenCalledTimes(2);
  await click("强制结束");
  expect(request.mock.calls[2]?.[1]?.body).toMatchObject({
    signal: "Kill",
    previous: "test",
  });
  await w.get("input").setValue("second reason");
  const pid = w.get("input[inputmode=numeric]");
  await pid.setValue("12");
  expect(
    w.get(".actions button:last-child").attributes("disabled"),
  ).toBeDefined();
  await pid.setValue("42");
  expect(
    w.get(".actions button:last-child").attributes("disabled"),
  ).toBeUndefined();
  await w.setProps({ canForce: false });
  expect(w.find("input").exists()).toBe(false);
  expect(request).toHaveBeenCalledTimes(3);
  w.unmount();
});
it("discards expired approvals without submitting", async () => {
  vi.useFakeTimers();
  const request = vi.spyOn(api, "request").mockResolvedValue(pin);
  const w = mount(ProcessActions, { props });
  await w.get("button").trigger("click");
  await flushPromises();
  await vi.advanceTimersByTimeAsync(15500);
  expect(w.text()).toContain("过期");
  expect(w.find("input").exists()).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  w.unmount();
});
it("does not present a signal task as a cancellable command", () => {
  const task = {
    task_id: "one",
    actor_id: "a",
    action: "process.signal",
    target: row.ref,
    pid: 42,
    signal: "Term",
    status: "UNKNOWN",
    result: {
      outcome: "unknown",
      audit_complete: false,
      started_at: 1,
      finished_at: 2,
      status: "UNKNOWN",
    },
  } as Task;
  const w = mount(TaskDetail, {
    props: {
      task,
      user: { id: "a", username: "admin", role: "admin", device_scope: "*" },
    },
  });
  expect(w.text()).toContain("SIGTERM");
  expect(w.text()).toContain("结果不确定");
  expect(w.text()).not.toContain("输出对象");
  expect(w.text()).not.toContain("请求取消");
  w.unmount();
});
