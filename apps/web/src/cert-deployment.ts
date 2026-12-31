import { api, ApiError } from "./api/client";
import type { Device, User } from "./api/types";
import { fileBase, type FileAction, type Folder } from "./files";
import type { Container } from "./docker";
import { stacksPath, type Stack } from "./docker-stacks";
import { hasPermission } from "./model";
import type { ServicePage } from "./services";
import type { ReloadKind } from "./cert-center";

const required = ["read", "write", "upload", "permissions"] as const;
type RootSettings = Folder & {
  grants: {
    kind: "role" | "group" | "user";
    id: string;
    actions: FileAction[];
  }[];
};

export async function deploymentRoots(device: Device, user: User) {
  const base = fileBase(device.id);
  if (device.control_online !== false) {
    try {
      const { roots } = await api.request<{ roots: Folder[] }>(base + "/roots");
      const writable = roots.filter((root) =>
        required.every((action) => root.actions.includes(action)),
      );
      if (writable.length) return { roots: writable, fromSettings: false };
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "AGENT_OFFLINE")) throw e;
    }
  }
  // Settings expose the root's ceiling. Only offer grants belonging to this account.
  const { roots } = await api.request<{ roots: RootSettings[] }>(
    base + "/settings",
  );
  const subjects = new Set([
    "user/" + user.id,
    ...(user.role_ids ?? []).map((id) => "role/" + id),
    ...(user.group_ids ?? []).map((id) => "group/" + id),
  ]);
  return {
    fromSettings: true,
    roots: roots.filter((root) =>
      required.every(
        (action) =>
          root.actions.includes(action) &&
          hasPermission(user, `files.${action}`, device.id) &&
          root.grants.some(
            (grant) =>
              subjects.has(grant.kind + "/" + grant.id) &&
              grant.actions.includes(action),
          ),
      ),
    ),
  };
}

export const servicesPath = (id: string) =>
  "/devices/" + encodeURIComponent(id) + "/services";
export async function reloadOptions(
  device: string,
  kind: ReloadKind,
  search: string,
) {
  if (kind === "systemd_service") {
    const path =
      servicesPath(device) +
      "?operable=true" +
      (search ? "&q=" + encodeURIComponent(search) : "");
    const page = await api.request<ServicePage>(path);
    const items = [...page.items];
    if (items.length < page.total && page.snapshot) {
      const next = await api.request<ServicePage>(
        path +
          "&limit=100&offset=" +
          items.length +
          "&snapshot=" +
          encodeURIComponent(page.snapshot),
      );
      items.push(...next.items);
    }
    return {
      items: items.map(({ unit }) => ({ id: unit, name: unit })),
      partial: page.partial || items.length < page.total,
    };
  }
  const path =
    kind === "docker_stack"
      ? stacksPath(device)
      : "/devices/" + encodeURIComponent(device) + "/docker/containers";
  const { items } = await api.request<{ items: (Stack | Container)[] }>(path);
  return { items: items.map(({ id, name }) => ({ id, name })), partial: false };
}
