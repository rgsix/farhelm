<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api } from "../api/client";
import type { Device, HealthResponse } from "../api/types";
const props = defineProps<{
  device: Device;
  ready: boolean;
  single: boolean;
  revision: number;
}>();
defineEmits<{ open: [] }>();
const fallback = ref<Device["health_configuration"]>();
// Older consoles lack the configuration summary. Only inspect a single device.
watch(
  () =>
    [
      props.device.id,
      props.revision,
      props.single,
      props.ready,
      props.device.business_healthy,
      props.device.health_configuration,
    ] as const,
  async (_, __, cleanup) => {
    fallback.value = undefined;
    if (
      !props.ready ||
      !props.single ||
      props.device.revoked_at ||
      props.device.health_configuration ||
      props.device.business_healthy !== null ||
      props.device.connection_kind === "ssh"
    )
      return;
    let live = true;
    cleanup(() => {
      live = false;
    });
    try {
      const { checks } = await api.request<HealthResponse>(
        "/devices/" + encodeURIComponent(props.device.id) + "/health-checks",
      );
      if (live && checks)
        fallback.value = !checks.length
          ? "unconfigured"
          : checks.some((c) => c.enabled)
            ? "enabled"
            : "disabled";
    } catch {
      /* Keep an unknown state if the check list is unavailable. */
    }
  },
  { immediate: true },
);
const label = computed(() => {
  if (!props.ready) return "待刷新";
  const config = props.device.health_configuration ?? fallback.value;
  if (config === "unconfigured") return "未配置";
  if (config === "disabled") return "已停用";
  return props.device.business_healthy == null
    ? "暂无结果"
    : props.device.business_healthy
      ? "健康"
      : "异常";
});
</script>
<template>
  <button
    class="text-button small"
    aria-label="健康检查"
    v-if="device.connection_kind !== 'ssh' && !device.revoked_at"
    :disabled="!ready"
    @click="$emit('open')"
  >
    业务 · {{ label }} ›
  </button>
  <span v-else class="muted small">业务检查不适用</span>
</template>
