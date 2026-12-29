import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/api/client";
import { locate, permission, uniqueName, type Folder } from "../src/files";
import { cancel, enqueue, jobs, resetFiles, maxFile } from "../src/file-queue";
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
