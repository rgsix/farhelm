import { api, ApiError } from "./api/client";
import {
  type Entry,
  type Folder,
  type ChangeVerb,
  fileBase,
  post,
} from "./files";
import { chunk, maxFile, streamPicker, memoryLimit } from "./file-queue";
export type Context = { device: string; title: string; root: Folder };
export type Snapshot = {
  id: string;
  series: string;
  path: string;
  op: ChangeVerb;
  kind: "file" | "dir";
  at: number;
  actor_name: string | null;
  actor: string;
  size: number;
  count: number;
  sha256: string | null;
  locked: boolean;
  metadata: boolean;
  mode: number;
  gid: number;
  uid: number;
  name: string | null;
  note: string | null;
  trash: boolean;
};
export type Source = {
  path: string;
  entry?: Entry;
  record?: Snapshot;
  file?: File;
};
export type Plan = {
  op: ChangeVerb;
  path: string;
  version?: string;
  to?: string;
  target_version?: string;
  mode?: number;
  gid?: number;
  stage?: string;
  original?: string;
  size?: number;
  digest?: string;
  record?: string;
  with_permissions?: boolean;
  trash?: boolean;
  name?: string;
  note?: string;
  locked?: boolean;
};
export type Pin = {
  id: string;
  confirmation: string;
  expires_at: number;
  size: number;
  count: number;
  before: string | null;
  mode: number | null;
  gid: number | null;
  backup: boolean;
  unit: string | null;
};
export type Outcome = {
  id: string;
  status: string;
  error: string | null;
  can_cancel: boolean;
};
export type Policy = {
  quota: number;
  days: number;
  versions: number;
  trash_days: number;
};
export type TextBase = {
  content: string;
  sha256: string;
  version: string;
  unit: string | null;
};
export const scope = (c: Context) => ({
  root_id: c.root.id,
  revision: c.root.revision,
});
export async function lookup(c: Context, path: string) {
  try {
    return (
      await post<{ entry: Entry }>(c.device, "stat", {
        root_id: c.root.id,
        path,
      })
    ).entry;
  } catch (e) {
    if (e instanceof ApiError && e.code === "FILE_NOT_FOUND") return;
    throw e;
  }
}
export const openText = (c: Context, path: string, version: string) =>
  post<TextBase>(c.device, "edits/open", { ...scope(c), path, version });
export const prepare = (c: Context, plan: Plan) =>
  api.request<Pin>(fileBase(c.device) + "/operations/prepare", {
    method: "POST",
    body: { v: 1, ...scope(c), plan },
    timeoutMs: 135000,
  });
export function requireName(op: ChangeVerb, count: number, mode?: number) {
  return op === "purge" || (op === "trash" && count > 1) || mode === 511;
}
export function decodeText(content: string) {
  const bom = content.startsWith("\ufeff");
  const raw = bom ? content.slice(1) : content;
  const crlf = raw.includes("\r\n");
  if (
    raw.includes("\0") ||
    /\r(?!\n)/.test(raw) ||
    (crlf && /(^|[^\r])\n/.test(raw))
  )
    throw Error("文件含二进制或混合换行，无法无损编辑。请使用只读预览。");
  return { bom, crlf, text: raw.replace(/\r\n/g, "\n") };
}
export function encodeText(
  text: string,
  format: { bom: boolean; crlf: boolean },
) {
  const value =
    (format.bom ? "\ufeff" : "") +
    (format.crlf ? text.replaceAll("\n", "\r\n") : text);
  if (value.includes("\0") || /[\uD800-\uDFFF]/u.test(value))
    throw Error("文本包含无法保存的字符");
  const blob = new Blob([value]);
  if (blob.size > 524288) throw Error("保存后超过 512 KiB 上限");
  return blob;
}
function hex(data: Uint8Array) {
  return Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function stage(
  c: Context,
  op: "edit" | "replace",
  file: Blob,
  alive: () => boolean,
  progress?: (n: number) => void,
) {
  if (file.size > (op === "edit" ? 524288 : maxFile))
    throw Error("文件大小超过上限");
  const { sha256 } = await import("@noble/hashes/sha2.js");
  const h = sha256.create();
  for (let p = 0; p < file.size; p += chunk) {
    if (!alive()) throw Error("已取消");
    h.update(new Uint8Array(await file.slice(p, p + chunk).arrayBuffer()));
  }
  const digest = hex(h.digest()),
    size = file.size;
  if (!alive()) throw Error("已取消");
  const { id } = await post<{ id: string }>(c.device, "edits/stage", {
    ...scope(c),
    op,
    size,
    sha256: digest,
  });
  try {
    for (let i = 0; i === 0 || i * chunk < size; i++) {
      if (!alive()) throw Error("已取消");
      const { offset } = await api.request<{ offset: number }>(
        fileBase(c.device) + "/edits/stage/" + id + "/" + i,
        { method: "PUT", binary: file.slice(i * chunk, (i + 1) * chunk) },
      );
      if (offset !== Math.min(size, (i + 1) * chunk))
        throw Error("暂存位置不一致");
      progress?.(offset);
    }
    if (!alive()) throw Error("已取消");
    return { stage: id, size, digest };
  } catch (e) {
    await post(c.device, "edits/stage/" + id + "/discard", {}).catch(() => {});
    throw e;
  }
}
export const cancelChange = (c: Context, id: string) =>
  post(c.device, "operations/" + id + "/cancel", {});
export async function commit(
  c: Context,
  p: Pin,
  confirm: string,
  alive: () => boolean,
  update?: (state: Outcome) => void,
) {
  const url = fileBase(c.device) + "/operations";
  if (!alive()) throw Error("已取消");
  if (Date.now() >= p.expires_at) throw Error("确认已过期，请重新检查");
  let result: Outcome;
  try {
    result = await api.request<Outcome>(url, {
      method: "POST",
      body: { v: 1, id: p.id, confirmation: p.confirmation, confirm },
      idempotencyKey: p.id,
    });
  } catch (e) {
    if (e instanceof ApiError && e.status >= 400 && e.status < 500) throw e;
    throw Error("请核对任务 " + p.id + "，结果待确认，请勿重复提交");
  }
  for (let n = 0; n < 480; n++) {
    update?.(result);
    if (result.status === "SUCCEEDED") return result;
    if (["FAILED", "CANCELLED"].includes(result.status))
      throw Error(changeError(result.error));
    if (result.status === "UNKNOWN" || !alive()) break;
    await new Promise<void>((resolve) =>
      window.setTimeout(resolve, n < 20 ? 320 : 700),
    );
    if (!alive()) break;
    try {
      result = await api.request<Outcome>(url + "/" + p.id);
    } catch {
      break;
    }
  }
  throw Error("任务 " + p.id + " 结果待确认，请先核对操作记录");
}
function changeError(code: string | null) {
  const details: Record<string, string> = {
    FILE_CHANGED: "文件或授权已变化，请重新查看差异",
    FILE_CANCELLED: "提交已取消",
    FILE_INTEGRITY: "内容校验失败，未发布文件",
    FILE_QUOTA: "备份配额不足，请先清理历史版本",
    FILE_ATTRIBUTES: "无法安全保留文件权限或扩展属性",
    FILE_NO_SPACE: "备份空间或 inode 不足",
    FILE_EXISTS: "出现同名文件，已有内容保持不变",
    FILE_OWNER: "主机账号无权执行此操作",
  };
  return (code && details[code]) || "文件变更未完成，请核对主机权限及任务记录";
}
export async function downloadSnapshot(
  c: Context,
  r: Snapshot,
  alive: () => boolean,
) {
  const name = r.path.split("/").pop()!;
  let sink: FileSystemWritableFileStream | undefined;
  if (r.size > memoryLimit) {
    const pick = streamPicker();
    if (!pick) throw Error("超过 64 MiB 需使用支持流式保存的浏览器");
    sink = await (
      await pick.call(window, { suggestedName: name })
    ).createWritable();
  }
  try {
    const { sha256 } = await import("@noble/hashes/sha2.js");
    const h = sha256.create();
    const parts: BlobPart[] = [];
    for (let p = 0; p === 0 || p < r.size; p += chunk) {
      if (!alive()) throw Error("已取消");
      const bytes = await api.output(
        fileBase(c.device) + "/versions/" + r.id + "/preview",
        chunk,
        {
          method: "POST",
          body: { v: 1, ...scope(c), offset: p, download: true },
        },
      );
      if (bytes.length !== Math.min(chunk, r.size - p))
        throw Error("文件长度不一致");
      h.update(bytes);
      if (sink) await sink.write(bytes);
      else parts.push(bytes);
    }
    if (!alive() || hex(h.digest()) !== r.sha256)
      throw Error("备份完整性检查失败");
    if (sink) await sink.close();
    else {
      const a = document.createElement("a");
      a.download = name;
      a.href = URL.createObjectURL(
        new Blob(parts, { type: "application/octet-stream" }),
      );
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 15000);
    }
  } catch (e) {
    await sink?.abort().catch(() => {});
    throw e;
  }
}
