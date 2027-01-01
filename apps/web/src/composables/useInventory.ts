import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from "vue";
import { api } from "../api/client";
import { paths, type Kind } from "../resource-history";
export type Resource = { id: string; name: string };
type Catalog<T> = {
  items: T[];
  source: "agent" | "ssh" | null;
  checked_at: number | null;
  status?: string;
  stale?: boolean;
  supports_short?: boolean;
  removed: (Resource & { checked_at: number })[];
  storage: "ok" | "degraded";
  truncated: boolean;
};

// The I/O catalog usually reports whole disks. Only strip a partition
// suffix for a known Linux device family and require a unique catalog match.
export function diskForMount(items: Resource[], name: string) {
  const exact = items.filter((item) => item.name === name);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const parent =
    name.match(/^((?:sd|hd|xvd|vd)[a-z]+)[1-9]\d*$/)?.[1] ??
    name.match(/^((?:nvme\d+n|mmcblk|md|loop)\d+)p[1-9]\d*$/)?.[1];
  if (!parent) return;
  const disks = items.filter((item) => item.name === parent);
  return disks.length === 1 ? disks[0] : undefined;
}

export function useInventory<T extends Resource>(
  device: string,
  kind: Exclude<Kind, "host">,
  revision: () => unknown,
  initial = "",
  initialName?: string,
) {
  const inventory = shallowRef<Catalog<T>>(),
    error = ref(""),
    selected = ref(initial);
  const current = computed(() =>
    inventory.value?.items.find((v) => v.id === selected.value),
  );
  const historic = computed(() =>
    inventory.value?.removed.find((v) => v.id === selected.value),
  );
  let token = 0,
    timer: number;
  async function update() {
    if (document.hidden) return;
    const run = ++token;
    try {
      const response = await api.request<Catalog<T>>(
        "/devices/" + encodeURIComponent(device) + "/" + paths[kind],
      );
      if (run !== token) return;
      if (
        kind === "disks" &&
        !inventory.value &&
        !selected.value &&
        initialName
      )
        selected.value = diskForMount(response.items, initialName)?.id ?? "";
      inventory.value = response;
      error.value = "";
      if (!current.value && !historic.value)
        selected.value = response.items[0]?.id ?? response.removed[0]?.id ?? "";
    } catch (e) {
      if (run !== token) return;
      inventory.value = undefined;
      selected.value = "";
      error.value = e instanceof Error ? e.message : "明细读取失败";
    }
  }
  watch(revision, update);
  onMounted(() => {
    void update();
    document.addEventListener("visibilitychange", update);
    timer = window.setInterval(update, kind === "mounts" ? 60000 : 15000);
  });
  onBeforeUnmount(() => {
    token++;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", update);
  });
  return { inventory, error, selected, current, historic };
}
