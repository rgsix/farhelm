import { nextTick, type ObjectDirective } from "vue";

const dialogs: HTMLElement[] = [];
const cleanup = new WeakMap<HTMLElement, () => void>();
export function frontDialog(el: HTMLElement) {
  return dialogs.at(-1) === el && !document.querySelector("dialog[open]");
}

function controls(el: HTMLElement) {
  return [
    ...el.querySelectorAll<HTMLElement>(
      'button, input:not([type="hidden"]), select, textarea, a[href], summary, [tabindex], [contenteditable="true"]',
    ),
  ].filter(
    (item) =>
      item.tabIndex >= 0 &&
      !item.matches(":disabled") &&
      !item.closest('[hidden],[inert],[aria-hidden="true"]') &&
      item.checkVisibility?.({ visibilityProperty: true }) !== false,
  );
}

// Custom overlays can be stacked. Native modal dialogs (including the file
// editor) own keyboard focus in the browser's top layer until they close.
export const vDialogFocus: ObjectDirective<HTMLElement, boolean | undefined> = {
  mounted(el, { value }) {
    if (value === false || !el.isConnected) return;
    const previous = document.activeElement;
    dialogs.push(el);
    el.tabIndex = -1;
    function enter() {
      const items = controls(el);
      const target =
        items.find((item) => item.hasAttribute("autofocus")) ??
        items.find((item) =>
          item.matches(
            "input:not([type=checkbox],[type=radio],[type=file],[readonly]),textarea:not([readonly]),select",
          ),
        ) ??
        items[0] ??
        el;
      target.focus({ preventScroll: true });
    }
    function keepFocus(e: FocusEvent) {
      if (frontDialog(el) && e.target instanceof Node && !el.contains(e.target))
        enter();
    }
    function cycle(e: KeyboardEvent) {
      if (e.key !== "Tab" || e.defaultPrevented || !frontDialog(el)) return;
      const items = controls(el);
      const current = document.activeElement;
      if (
        !items.length ||
        current === el ||
        !el.contains(current) ||
        current === (e.shiftKey ? items[0] : items.at(-1))
      ) {
        e.preventDefault();
        ((e.shiftKey ? items.at(-1) : items[0]) ?? el).focus();
      }
    }
    document.addEventListener("focusin", keepFocus);
    document.addEventListener("keydown", cycle);
    void nextTick(() => {
      if (frontDialog(el) && !el.contains(document.activeElement)) enter();
    });
    cleanup.set(el, () => {
      const top = dialogs.at(-1) === el;
      dialogs.splice(dialogs.indexOf(el), 1);
      document.removeEventListener("focusin", keepFocus);
      document.removeEventListener("keydown", cycle);
      if (top && previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    });
  },
  unmounted(el) {
    cleanup.get(el)?.();
    cleanup.delete(el);
  },
};
