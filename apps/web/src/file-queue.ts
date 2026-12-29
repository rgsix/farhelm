import { shallowReactive } from "vue";
import { api, ApiError } from "./api/client";
import { message, join, fileBase, type Location } from "./files";
export const chunk = 1048576,
  maxFile = 512 * chunk,
  memoryLimit = 64 * chunk;
export const phases = {
  waiting: "等待中",
  preparing: "准备中",
  active: "传输中",
  checking: "校验中",
  committing: "提交中",
  done: "已完成",
  cancelled: "已取消",
  failed: "失败",
  unknown: "结果待确认",
};
type Phase = keyof typeof phases;
type Input = {
  device: string;
  loc: Location;
  name: string;
  size: number;
  revision: number;
  source?: File;
  version?: string;
  save?: FileSystemFileHandle;
};
export type Job = Input & {
  key: string;
  direction: "upload" | "download";
  phase: Phase;
  bytes: number;
  speed: number;
  id?: string;
  error: string;
  digest?: string;
  stop: boolean;
  running: boolean;
};
export const jobs = shallowReactive<Job[]>([]);
export const active = (r: Job) =>
  !["done", "failed", "cancelled", "unknown"].includes(r.phase);
export const streamPicker = () =>
  (
    window as Window & {
      showSaveFilePicker?: (options: {
        suggestedName: string;
      }) => Promise<FileSystemFileHandle>;
    }
  ).showSaveFilePicker;
const hex = (data: Uint8Array) =>
  Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
const alive = (r: Job) => {
  if (!jobs.includes(r) || r.stop) throw Error("已请求取消");
};
export function resetFiles() {
  jobs.splice(0);
  window.removeEventListener("beforeunload", warn);
}
function warn(e: BeforeUnloadEvent) {
  if (jobs.some(active)) {
    e.preventDefault();
    e.returnValue = true;
  }
}
export function enqueue(entries: Input[]) {
  if (
    !entries.length ||
    entries.length > 20 ||
    entries.some((e) => e.size > maxFile)
  )
    throw Error("一次最多选择 20 个文件，每个文件上限 512 MiB");
  if (jobs.filter(active).length + entries.length > 60)
    throw Error("待传输项目较多，请等待队列完成");
  for (const input of entries) {
    jobs.push(
      shallowReactive<Job>({
        ...input,
        key: crypto.randomUUID(),
        direction: input.source ? "upload" : "download",
        phase: "waiting",
        bytes: 0,
        speed: 0,
        error: "",
        stop: false,
        running: false,
      }),
    );
  }
  window.addEventListener("beforeunload", warn);
  pump();
}
function pump() {
  const running = jobs.filter((r) => r.running);
  for (const r of jobs) {
    if (running.length >= 3) break;
    if (
      r.phase !== "waiting" ||
      r.running ||
      running.filter((x) => x.device === r.device).length >= 2
    )
      continue;
    r.running = true;
    running.push(r);
    void execute(r).finally(() => {
      r.source = undefined;
      r.save = undefined;
      r.running = false;
      if (!jobs.some(active)) window.removeEventListener("beforeunload", warn);
      while (jobs.length > 80) {
        const index = jobs.findIndex((j) => !active(j));
        if (index < 0) break;
        jobs.splice(index, 1);
      }
      pump();
    });
  }
}
export function cancel(r: Job) {
  if (!active(r) || r.phase === "committing") return;
  r.stop = true;
  if (!r.running) {
    r.phase = "cancelled";
    r.source = undefined;
    r.save = undefined;
  }
}
type State = {
  id: string;
  status: string;
  sha256: string | null;
  offset: number;
};
const delay = (n: number) => new Promise((resolve) => setTimeout(resolve, n));
async function retryBlock<T>(r: Job, fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 0) throw e;
    await delay(350);
    alive(r);
    return fn();
  }
}
async function execute(r: Job) {
  const up = r.direction === "upload",
    base = fileBase(r.device) + "/transfers";
  let sink: FileSystemWritableFileStream | undefined,
    url = "";
  try {
    r.phase = "preparing";
    const { sha256 } = await import("@noble/hashes/sha2.js");
    alive(r);
    const hasher = sha256.create();
    if (r.source) {
      for (let p = 0; p < r.size; p += chunk) {
        alive(r);
        hasher.update(
          new Uint8Array(await r.source.slice(p, p + chunk).arrayBuffer()),
        );
      }
      r.digest = hex(hasher.digest());
    } else if (r.save) sink = await r.save.createWritable();
    else if (r.size > memoryLimit)
      throw Error("请使用支持流式保存的浏览器单独下载大文件");
    alive(r);
    const state = await api.request<State>(base, {
      method: "POST",
      idempotencyKey: up ? r.key : undefined,
      body: {
        v: 1,
        root_id: r.loc.root_id,
        revision: r.revision,
        path: join(r.loc.path, r.name),
        size: r.size,
        direction: r.direction,
        ...(up ? { sha256: r.digest } : { version: r.version }),
      },
    });
    r.id = state.id;
    url = base + "/" + state.id;
    alive(r);
    if (state.status !== "active") throw Error("传输未能开始");
    r.phase = "active";
    const buffers: BlobPart[] = [],
      start = performance.now();
    for (let i = 0; r.bytes < r.size; i++) {
      alive(r);
      const path = url + "/chunks/" + i,
        expected = Math.min(r.size, r.bytes + chunk);
      if (r.source) {
        const binary = r.source.slice(r.bytes, expected);
        const out = await retryBlock(r, () =>
          api.request<{ offset: number }>(path, {
            method: "PUT",
            binary,
            timeoutMs: 35000,
          }),
        );
        if (out.offset !== expected) throw Error("分块位置不一致");
      } else {
        const bytes = await retryBlock(r, () =>
          api.output(path, chunk, { timeoutMs: 35000 }),
        );
        alive(r);
        if (bytes.length !== expected - r.bytes)
          throw Error("文件长度发生变化");
        hasher.update(bytes);
        if (sink) await sink.write(bytes);
        else buffers.push(bytes);
      }
      r.bytes = expected;
      r.speed = (r.bytes * 1000) / Math.max(100, performance.now() - start);
    }
    alive(r);
    r.phase = "checking";
    if (!up) r.digest = hex(hasher.digest());
    r.phase = "committing";
    let result = await api.request<State>(url + "/commit", {
      method: "POST",
      body: { v: 1, sha256: r.digest },
    });
    for (let i = 0; result.status === "committing" && i < 24; i++) {
      await delay(500);
      alive(r);
      result = await api.request<State>(url);
    }
    alive(r);
    if (result.status === "failed" || result.status === "cancelled") {
      r.phase = "failed";
      throw Error("服务器未提交文件，请检查目录权限和同名文件");
    }
    if (result.status !== "done" || result.sha256 !== r.digest)
      throw Error("未收到完整的校验回执");
    if (sink) {
      await sink.close();
      sink = undefined;
    } else if (!up) {
      const link = document.createElement("a"),
        ref = URL.createObjectURL(
          new Blob(buffers, { type: "application/octet-stream" }),
        );
      link.download = r.name;
      link.href = ref;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(ref), 15000);
    }
    r.phase = "done";
  } catch (e) {
    const committing = r.phase === "committing";
    r.error = message(e);
    if (sink) await sink.abort().catch(() => {});
    if (!committing && url && jobs.includes(r)) {
      try {
        const res = await api.request<State>(url + "/cancel", {
          method: "POST",
          body: { v: 1 },
        });
        if (r.stop && res.status === "cancelled") {
          r.error = "";
          r.phase = "cancelled";
          return;
        }
      } catch {
        /* Disconnection or revocation also invalidates the transfer lease. */
      }
    }
    if (!url && r.stop) {
      r.phase = "cancelled";
      r.error = "";
      return;
    }
    r.phase = up && committing ? "unknown" : "failed";
    if (r.phase === "unknown")
      r.error += "。请核对原任务和目录，避免重复上传。";
  }
}
