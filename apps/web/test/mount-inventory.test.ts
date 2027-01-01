import { diskForMount } from "../src/composables/useInventory";
import { expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { api } from "../src/api/client";
import MountInventory from "../src/components/MountInventory.vue";
it("shares one capacity reading while keeping individual mount histories and file targets", async () => {
  const request = vi.spyOn(api, "request").mockResolvedValue({
    items: ["/etc/a", "/etc/b"].map((name) => ({
      id: name,
      name,
      source: "/dev/vdb1",
      fs: "ext4",
      shared: true,
      used_percent: 84,
      total_bytes: 100,
      used_bytes: 84,
      available_bytes: 16,
    })),
    removed: [],
  });
  const w = mount(MountInventory, {
    props: { device: "d", files: true, modelValue: { range: "7d" } },
    global: { stubs: { ResourceHistory: true } },
  });
  try {
    await flushPromises();
    expect(w.findAll(".capacity")).toHaveLength(1);
    await w.findAll("details button")[1]!.trigger("click");
    expect(w.emitted("mount")?.at(-1)).toEqual(["/etc/b", "/dev/vdb1"]);
    await w.get("p button").trigger("click");
    expect(w.emitted("files")?.at(-1)).toEqual(["/etc/b"]);
  } finally {
    w.unmount();
    request.mockRestore();
  }
});

it("selects only a unique matching disk, preferring literal names to known whole-disk parents", () => {
  const items = ["vda", "vdb", "nvme0n1", "mmcblk0", "domain"].map((name) => ({
    id: name,
    name,
  }));
  expect(diskForMount(items, "vdb1")?.name).toBe("vdb");
  expect(diskForMount(items, "nvme0n1p2")?.name).toBe("nvme0n1");
  expect(diskForMount(items, "mmcblk0p4")?.name).toBe("mmcblk0");
  expect(diskForMount(items, "vdc1")).toBeUndefined();
  expect(diskForMount(items, "domain1")).toBeUndefined();
  expect(diskForMount([...items, items[1]!], "vdb2")).toBeUndefined();
  expect(diskForMount([...items, { id: "p", name: "vdb1" }], "vdb1")?.id).toBe(
    "p",
  );
});
