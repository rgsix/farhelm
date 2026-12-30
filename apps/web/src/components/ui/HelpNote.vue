<script setup lang="ts">
withDefaults(
  defineProps<{
    summary?: string;
    open?: boolean;
  }>(),
  { summary: "查看说明与边界", open: false },
);
</script>

<template>
  <details class="help-note" :open="open || undefined">
    <summary>{{ summary }}</summary>
    <div class="help-note-body">
      <slot />
    </div>
  </details>
</template>

<style scoped>
.help-note {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-subtle);
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.help-note summary {
  cursor: pointer;
  padding: 8px 12px;
  font-weight: 500;
  color: var(--text-secondary);
  list-style: none;
  display: flex;
  align-items: center;
  gap: 6px;
  user-select: none;
}
.help-note summary::-webkit-details-marker {
  display: none;
}
.help-note summary::before {
  content: "▸";
  color: var(--text-muted);
  transition: transform 0.15s ease;
  display: inline-block;
}
.help-note[open] summary::before {
  transform: rotate(90deg);
}
.help-note summary:hover {
  color: var(--text-primary);
}
.help-note-body {
  padding: 0 12px 10px 24px;
  display: grid;
  gap: 6px;
  line-height: 1.65;
  color: var(--text-muted);
}
.help-note-body :deep(p) {
  margin: 0;
}
</style>
