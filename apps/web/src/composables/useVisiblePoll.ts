import { onBeforeUnmount } from "vue";

// Start after the panel's initial load so that resume cannot race that load.
export function useVisiblePoll(refresh: () => Promise<void>, interval: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false,
    polling = false;
  function schedule() {
    clearTimeout(timer);
    if (!document.hidden && !disposed) timer = setTimeout(poll, interval);
  }
  async function poll() {
    clearTimeout(timer);
    if (document.hidden || polling || disposed) return;
    polling = true;
    try {
      await refresh();
    } finally {
      polling = false;
      schedule();
    }
  }
  onBeforeUnmount(() => {
    disposed = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", poll);
  });
  return () => {
    if (disposed) return;
    document.addEventListener("visibilitychange", poll);
    schedule();
  };
}
