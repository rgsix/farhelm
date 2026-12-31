import { computed, reactive, ref, shallowRef, watch } from "vue";
import { api, ApiError } from "./api/client";
import type { Device, User } from "./api/types";
import { fileBase, type FileAction, type Folder } from "./files";
import type { Container } from "./docker";
import { stacksPath, type Stack } from "./docker-stacks";
import { validGatewayRoot } from "./cert-https-sites";
import type { ServicePage } from "./services";
import { certError, type ReloadKind } from "./cert-center";

export const certActions = ["read", "write", "upload", "permissions"] as const;
export type RootSettings = Folder & {
  grants: {
    kind: "role" | "group" | "user";
    id: string;
    actions: FileAction[];
  }[];
};

export function rootSettingsPath(deviceId: string) {
  return fileBase(deviceId) + "/settings";
}

export const defaultCertDir = (id: string) => "var/lib/farhelm-certs/" + id;

export function validCertSubdir(dir: string) {
  return (
    !dir ||
    (!/[:$\\\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]|\.\./.test(dir) &&
      dir.split("/").every((part) => part && part !== "."))
  );
}
export const subdirError =
  "请填写相对子目录，不可包含空段、点段、双点、反斜杠、冒号、$ 或控制字符。";

function writable(root: Folder) {
  return certActions.every((action) => root.actions.includes(action));
}

export async function deploymentRoots(
  device: Device,
  user: User,
  includeSettings = false,
) {
  let live: Folder[] | undefined;
  // Only /roots probes the current connection and initializes the built-in root.
  if (device.control_online !== false) {
    try {
      const { roots } = await api.request<{ roots: Folder[] }>(
        fileBase(device.id) + "/roots",
      );
      live = roots.filter(writable);
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "AGENT_OFFLINE")) throw e;
    }
  }
  const builtin = live?.find((root) => root.builtin);
  if (
    (live?.length && !includeSettings) ||
    user.role !== "admin" ||
    user.api_token_id
  )
    return { roots: live ?? [], builtin, settings: undefined };

  // Settings are admin-only. The root's action ceiling applies without a self grant.
  const { roots: settings } = await api.request<{ roots: RootSettings[] }>(
    rootSettingsPath(device.id),
  );
  // A stored / may belong to an earlier Agent or be read-only on this connection.
  const roots = settings.filter((r) => writable(r) && (!live || !r.builtin));
  return { roots: builtin ? [builtin, ...roots] : roots, builtin, settings };
}

export function useCertRoots(
  device: () => Device | undefined,
  user: User,
  { gateway = false, initialRootId = "" } = {},
) {
  const selected = computed(device);
  const rootId = ref(initialRootId);
  const roots = shallowRef<Folder[]>([]);
  const builtin = shallowRef<Folder>();
  const settings = shallowRef<RootSettings[]>();
  const loading = ref(false);
  const error = ref("");
  const reload = ref(0);
  const granted = ref("");
  const allowedPath = (root: Folder) => !gateway || validGatewayRoot(root.path);

  function refresh(id = "") {
    granted.value = id;
    reload.value++;
  }

  watch(
    [() => selected.value?.id, () => selected.value?.control_online, reload],
    async ([id], [previous], cleanup) => {
      let active = true;
      cleanup(() => {
        active = false;
      });
      const current = selected.value;
      if (id !== previous) granted.value = "";
      const preferred =
        granted.value || (previous && previous !== id ? "" : rootId.value);
      roots.value = [];
      builtin.value = undefined;
      settings.value = undefined;
      error.value = "";
      loading.value = !!current;
      if (!current) {
        // An edit can mount before the device list arrives.
        if (previous) rootId.value = "";
        return;
      }
      rootId.value = "";
      try {
        const result = await deploymentRoots(current, user, id === previous);
        if (!active) return;
        settings.value = result.settings;
        roots.value = result.roots.filter(allowedPath);
        builtin.value = result.builtin;
        if (roots.value.some((r) => r.id === preferred))
          rootId.value = preferred;
        else if (granted.value)
          error.value =
            "授权已保存，当前账号仍无法使用该目录，请刷新并核对文件权限。";
        else if (!preferred && builtin.value) rootId.value = builtin.value.id;
      } catch (e) {
        if (active)
          error.value =
            (granted.value ? "授权已保存，刷新目录失败。" : "") + certError(e);
      } finally {
        if (active) loading.value = false;
      }
    },
    { immediate: true },
  );

  return reactive({
    user,
    gateway,
    device: selected,
    rootId,
    roots,
    builtin,
    root: computed(() => roots.value.find((r) => r.id === rootId.value)),
    settings,
    allowedPath,
    loading,
    error,
    granted,
    refresh,
  });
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
