import { api } from "./api/client";
export const fileBase = (device: string) =>
  "/devices/" + encodeURIComponent(device) + "/files";
export const labels = {
  read: "浏览",
  preview: "预览",
  download: "下载",
  upload: "上传",
  write: "修改",
  delete: "删除",
  permissions: "改权",
  backup: "备份",
  restore: "恢复",
  purge: "彻底删除",
};
export type FileAction = keyof typeof labels;
export type Folder = {
  id: string;
  name: string;
  path: string;
  builtin?: boolean;
  mount: string | null;
  revision: number;
  actions: FileAction[];
};
export type Location = { root_id: string; path: string };
export type Entry = {
  name: string;
  kind: "dir" | "link" | "blocked" | "file";
  size: number;
  modified: number;
  mode: number;
  user_name?: string;
  group_name?: string;
  uid: number;
  gid: number;
  version: string;
};
export type Listing = {
  total: number;
  version: string;
  partial: boolean;
  entries: Entry[];
  mount: string | null;
  free: number;
};
export const types = {
  dir: "目录",
  file: "文件",
  link: "符号链接",
  blocked: "受限文件",
};
export const join = (parent: string, name: string) =>
  parent === "/"
    ? "/" + name.replace(/^\/+/, "")
    : [parent, name].filter(Boolean).join("/");
export const parent = (path: string) => path.split("/").slice(0, -1).join("/");
export const imageName = (name: string) =>
  /\.(png|jpg|jpeg|gif|webp)$/i.test(name);
export function locate(roots: Folder[], path: string): Location {
  if (!path.startsWith("/")) throw Error("请输入完整的绝对路径");
  const absolute = path.replace(/\/{2,}/g, "/").replace(/\/$/, "") || "/";
  // Prefer a matching custom root, which may have its own mount and actions.
  const root =
    roots.find(
      (r) => absolute === r.path || absolute.startsWith(r.path + "/"),
    ) ?? roots.find((r) => r.path === "/");
  if (!root) throw Error("此路径不在已开放的目录中");
  return {
    root_id: root.id,
    path: absolute.slice(root.path === "/" ? 1 : root.path.length + 1),
  };
}
export function permission(mode: number) {
  const s = "rwxrwxrwx".split("").map((c, i) => (mode & (256 >> i) ? c : "-"));
  for (const [bit, i, c] of [
    [0o4000, 2, "s"],
    [0o2000, 5, "s"],
    [0o1000, 8, "t"],
  ] as const)
    if (mode & bit) s[i] = s[i] === "-" ? c.toUpperCase() : c;
  return mode.toString(8).padStart(4, "0") + "  " + s.join("");
}
export function uniqueName(name: string, used: Set<string>) {
  let n = 1,
    candidate = name,
    i = name.lastIndexOf(".");
  if (i <= 0) i = name.length;
  while (used.has(candidate))
    candidate = name.slice(0, i) + " (" + n++ + ")" + name.slice(i);
  return candidate;
}
export const post = <T>(device: string, verb: string, params: object) =>
  api.request<T>(fileBase(device) + "/" + verb, {
    method: "POST",
    body: { v: 1, ...params },
  });
export const message = (e: unknown) =>
  e instanceof Error ? e.message : "文件请求失败";

export const changeLabels = {
  upload: "上传新文件",
  create: "新建文件",
  mkdir: "新建目录",
  edit: "编辑文件",
  replace: "上传替换",
  rename: "重命名",
  copy: "复制",
  move: "移动",
  chmod: "修改权限",
  chgrp: "修改所属组",
  backup: "创建备份",
  restore: "恢复版本",
  trash: "移至回收站",
  untrash: "恢复文件",
  purge: "彻底删除",
  lock: "锁定版本",
  unlock: "解除锁定",
};
export type ChangeVerb = Exclude<keyof typeof changeLabels, "upload">;
export type FileTaskAction = `file.${keyof typeof changeLabels}`;
export function fileTaskLabel(action: FileTaskAction) {
  return changeLabels[action.slice(5) as keyof typeof changeLabels];
}
