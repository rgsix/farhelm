import { mount } from "@vue/test-utils";
import { expect, it } from "vitest";
import { nextTick } from "vue";
import AppOverlay from "../src/components/ui/AppOverlay.vue";

it("keeps keyboard focus inside the top drawer and restores the trigger", async () => {
  const opener = document.body.appendChild(document.createElement("button"));
  opener.focus();
  const overlay = mount(AppOverlay, {
    attachTo: document.body,
    props: { label: "设置时区" },
    slots: {
      default:
        '<button id="close">关闭</button><input id="zone"><button disabled>不可用</button>',
    },
  });
  await nextTick();
  const zone = document.getElementById("zone")!;
  const close = document.getElementById("close")!;
  const tab = (shiftKey = false) =>
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey,
        bubbles: true,
        cancelable: true,
      }),
    );
  expect(document.activeElement).toBe(zone);
  tab();
  expect(document.activeElement).toBe(close);
  tab(true);
  expect(document.activeElement).toBe(zone);
  const inner = mount(AppOverlay, {
    attachTo: document.body,
    props: { label: "确认" },
    slots: { default: "<button>返回</button>" },
  });
  await nextTick();
  opener.focus();
  expect(document.activeElement?.textContent).toBe("返回");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(inner.emitted("close")).toHaveLength(1);
  expect(overlay.emitted("close")).toBeUndefined();
  inner.unmount();
  expect(document.activeElement).toBe(zone);
  overlay.unmount();
  expect(document.activeElement).toBe(opener);
  opener.remove();
});
