<script setup lang="ts">
import { ref, watch } from "vue";
import { api } from "../api/client";
const props = defineProps<{ ready: boolean; id: string }>();
const activeAlerts = ref<number>();
watch(
  [() => props.ready, () => props.id],
  ([ready, id], _, cleanup) => {
    let live = true;
    activeAlerts.value = undefined;
    if (!ready) return;
    async function read() {
      if (document.hidden) return;
      try {
        const data = await api.request<{ total: number; degraded?: boolean }>(
          "/devices/" + encodeURIComponent(id) + "/alerts?limit=1",
        );
        if (live) activeAlerts.value = data.degraded ? undefined : data.total;
      } catch {
        if (live) activeAlerts.value = undefined;
      }
    }
    void read();
    const timer = window.setInterval(read, 30000);
    cleanup(() => {
      live = false;
      clearInterval(timer);
    });
  },
  { immediate: true },
);
</script>
<template>
  <button class="text-button small" :disabled="!ready">
    当前告警 {{ activeAlerts ?? "—" }} ›
  </button>
</template>
