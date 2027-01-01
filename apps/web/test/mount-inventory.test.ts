import { expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { api } from "../src/api/client";
import MountInventory from "../src/components/MountInventory.vue";
it("shares one capacity reading while keeping individual mount histories and file targets", async () => {
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValue({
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
