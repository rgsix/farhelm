<script setup lang="ts">
export interface TabItem<T extends string = string> {
  id: T;
  label: string;
  count?: number;
}

withDefaults(
  defineProps<{
    items: readonly TabItem[];
    modelValue: string | undefined;
    label: string;
    variant?: "underline" | "segmented";
  }>(),
  { variant: "underline" },
);

const emit = defineEmits<{ "update:modelValue": [value: string] }>();
</script>

<template>
  <nav class="app-tabs" :class="`is-${variant}`" :aria-label="label">
    <button
      v-for="item in items"
      :key="item.id"
      type="button"
      class="app-tab-item"
      :aria-current="modelValue === item.id ? 'page' : undefined"
      @click="emit('update:modelValue', item.id)"
    >
      <span>{{ item.label }}</span>
      <span v-if="item.count != null" class="app-tab-count">{{
        item.count
      }}</span>
    </button>
  </nav>
</template>

<style scoped>
.app-tabs {
  display: flex;
  align-items: center;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: thin;
}
.app-tabs.is-underline {
  gap: 4px;
  border-bottom: 1px solid var(--border);
}
.app-tabs.is-underline .app-tab-item {
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  padding: 9px 14px;
  font-size: var(--text-sm);
  font-weight: 500;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-bottom: -1px;
}
.app-tabs.is-underline .app-tab-item:hover {
  color: var(--text-primary);
}
.app-tabs.is-underline .app-tab-item[aria-current="page"] {
  color: var(--accent);
  border-bottom-color: var(--accent);
  font-weight: 600;
}
.app-tabs.is-segmented {
  gap: 4px;
  background: var(--surface-hover);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 3px;
  width: fit-content;
  max-width: 100%;
}
.app-tabs.is-segmented .app-tab-item {
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  padding: 6px 12px;
  border-radius: calc(var(--radius-md) - 3px);
  font-size: var(--text-sm);
  font-weight: 500;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.app-tabs.is-segmented .app-tab-item:hover {
  color: var(--text-primary);
}
.app-tabs.is-segmented .app-tab-item[aria-current="page"] {
  background: var(--surface);
  color: var(--accent);
  font-weight: 600;
  box-shadow: var(--shadow-xs);
}
.app-tab-count {
  font-size: var(--text-xs);
  padding: 0 6px;
  border-radius: var(--radius-pill);
  background: var(--surface-hover);
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.app-tab-item[aria-current="page"] .app-tab-count {
  background: var(--accent-soft);
  color: var(--accent);
}
@media (max-width: 600px) {
  .app-tabs.is-underline {
    flex-wrap: wrap;
    gap: 2px;
  }
  .app-tabs.is-underline .app-tab-item {
    font-size: 13px;
    padding: 9px 8px;
  }
}
</style>
