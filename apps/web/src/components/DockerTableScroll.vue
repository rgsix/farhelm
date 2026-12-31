<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";

const viewport = ref<HTMLDivElement>();
let observer: ResizeObserver | undefined;
let topbar: Element | null | undefined;

// Horizontal overflow makes the wrapper the sticky scrollport on both axes.
// Express the topbar's bottom in that scrollport as the page scrolls.
function alignHeader() {
  const wrapper = viewport.value;
  const head = wrapper?.querySelector("thead");
  if (!wrapper || !head) return;
  const bottom = topbar?.getBoundingClientRect().bottom ?? 0;
  const offset = Math.max(0, bottom - wrapper.getBoundingClientRect().top);
  head.style.setProperty("--docker-header-top", `${offset}px`);
}

onMounted(() => {
  const wrapper = viewport.value!;
  topbar = wrapper.closest(".workspace")?.querySelector(".topbar");
  alignHeader();
  window.addEventListener("scroll", alignHeader, { passive: true });
  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver(alignHeader);
    if (topbar) observer.observe(topbar);
    if (wrapper.parentElement) observer.observe(wrapper.parentElement);
  }
});
onUnmounted(() => {
  window.removeEventListener("scroll", alignHeader);
  observer?.disconnect();
});
</script>

<template>
  <div ref="viewport" class="table-scroll">
    <slot />
  </div>
</template>

<style scoped>
.table-scroll :deep(table) {
  border-collapse: separate;
  border-spacing: 0;
  font-variant-numeric: tabular-nums;
}
.table-scroll :deep(th),
.table-scroll :deep(td) {
  padding: 10px;
}
.table-scroll :deep(th) {
  position: sticky;
  top: var(--docker-header-top, 0px);
  z-index: 1;
}
.table-scroll :deep(td.actions-cell) {
  width: 1%;
  max-width: none;
}
.table-scroll :deep(.actions-cell > div) {
  gap: 4px 10px;
}
.table-scroll :deep(.nowrap),
.table-scroll :deep(.actions-cell button) {
  white-space: nowrap;
}
@media (min-width: 801px) {
  .table-scroll :deep(.actions-cell > div) {
    flex-wrap: nowrap;
    white-space: nowrap;
  }
}
</style>
