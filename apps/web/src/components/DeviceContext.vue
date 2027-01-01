<script setup lang="ts">
import { computed } from "vue";
import type { Device } from "../api/types";
import { deviceStatus } from "../device-navigation";
import DevicePicker from "./DevicePicker.vue";

const props = defineProps<{ device: Device; compact?: boolean }>();
const emit = defineEmits<{ back: []; select: [id: string] }>();
const status = computed(() => deviceStatus(props.device));
</script>

<template>
  <div :class="compact ? 'mobile-context' : 'device-context'">
    <button
      v-if="compact"
      type="button"
      class="device-back"
      aria-label="← 返回设备列表"
      title="← 返回设备列表"
      @click="emit('back')"
    >
      ←
    </button>
    <div class="context-card">
      <template v-if="!compact">
        <strong :title="device.name">{{ device.name }}</strong>
        <span class="context-status">
          <span aria-hidden="true" class="dot" :class="status.tone"></span>
          {{ status.label }}
        </span>
      </template>
      <DevicePicker
        label="其他设备"
        :current-device-id="device.id"
        :model-value="[device.id]"
        :multiple="false"
        :show-selection-summary="false"
        :show-device-id="false"
        :compact="true"
        @update:model-value="(ids) => ids[0] && emit('select', ids[0])"
      />
    </div>
  </div>
</template>

<style scoped>
.device-context {
  flex: none;
  max-height: 55dvh;
  overflow: auto;
  scrollbar-width: thin;
  margin-top: 12px;
}
.device-context .context-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
  padding: 10px;
  border: 1px solid var(--sidebar-border);
  border-radius: var(--radius-md);
  background: var(--sidebar-surface);
}
.context-card strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.context-status {
  display: flex;
  gap: 7px;
  align-items: center;
  color: var(--sidebar-text-muted);
  font-size: var(--text-xs);
  margin-bottom: 5px;
}
.dot.ok {
  color: var(--ok-dot);
}
.dot.neutral {
  color: var(--sidebar-indicator);
}
.dot.danger {
  color: var(--danger-fg);
}
.device-context :deep(.button.secondary.picker-trigger) {
  width: 100%;
  background: var(--sidebar-active);
  color: var(--sidebar-text);
  border-color: var(--sidebar-border);
  box-shadow: none;
}
.device-context :deep(.button.secondary.picker-trigger:hover:not(:disabled)),
.device-context :deep(.button.secondary.picker-trigger:focus-visible),
.device-context :deep(.button.secondary.picker-trigger:active:not(:disabled)) {
  background: var(--sidebar-hover);
  color: var(--sidebar-text-active);
  border-color: var(--sidebar-indicator);
}
.device-context :deep(.picker-content) {
  color: var(--text-primary);
  background: var(--surface);
  padding: 8px;
  font-size: var(--text-xs);
}
.device-context :deep(.picker-filters input[type="search"]) {
  min-width: 0;
  flex-basis: 100%;
}
.device-context :deep(.picker-filters select) {
  width: 100%;
}
.mobile-context {
  display: contents;
}
.mobile-context .device-back {
  background: var(--surface);
  border: 1px solid var(--border);
  color: var(--text-primary);
  font-size: var(--text-md);
  padding: 3px 9px;
  border-radius: var(--radius-sm);
}
.mobile-context .context-card:has(.picker-content) {
  width: 100%;
}
.sidebar-collapsed .device-context {
  display: none;
}
</style>
