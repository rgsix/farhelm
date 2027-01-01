<script setup lang="ts">
import { ref, watch } from "vue";
import type { Device } from "../api/types";
import AccessManagementPanel from "./AccessManagementPanel.vue";
import AccessAuthorizationsPanel from "./AccessAuthorizationsPanel.vue";
import AppTabs from "./ui/AppTabs.vue";

type AccessTab = "rules" | "users" | "groups" | "roles" | "effective";

const props = defineProps<{
  currentUserId: string;
  devices: Device[];
  deviceId?: string;
}>();
const emit = defineEmits<{ clearDevice: []; selfReset: [] }>();
const tab = ref<AccessTab>(props.deviceId ? "rules" : "users");
watch(
  () => props.deviceId,
  (value) => {
    if (value) {
      tab.value = "rules";
    }
  },
);
const tabItems = [
  { id: "users", label: "用户" },
  { id: "groups", label: "用户组" },
  { id: "roles", label: "角色" },
  { id: "rules", label: "设备访问授权" },
  { id: "effective", label: "权限核对" },
] as const;
</script>

<template>
  <div class="access-control">
    <AppTabs
      class="control-tabs"
      :items="tabItems"
      :model-value="tab"
      label="访问控制分类"
      @update:model-value="tab = $event as AccessTab"
    />
    <p v-if="deviceId && tab === 'rules'" class="scope-notice">
      当前设备：{{
        devices.find((device) => device.id === deviceId)?.name ?? deviceId
      }}
      <button class="text-button" @click="emit('clearDevice')">
        查看全部设备授权
      </button>
    </p>
    <AccessAuthorizationsPanel
      v-if="tab === 'rules' || tab === 'effective'"
      :key="tab"
      :device-id="tab === 'rules' ? deviceId : undefined"
      :effective="tab === 'effective'"
    /><AccessManagementPanel
      v-else
      :key="tab"
      :current-user-id="currentUserId"
      :devices="devices"
      :section="tab"
      @effective="tab = 'effective'"
      @self-reset="emit('selfReset')"
    />
  </div>
</template>

<style scoped>
.control-tabs {
  margin-bottom: 16px;
}
.scope-notice {
  margin: 0 0 14px;
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
</style>
