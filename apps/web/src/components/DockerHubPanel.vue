<script setup lang="ts">
import { ref } from "vue";
import type { User } from "../api/types";
import DevicePicker from "./DevicePicker.vue";
import { hasPermission } from "../model";
import AppTabs from "./ui/AppTabs.vue";
import AppTemplatesPanel from "./AppTemplatesPanel.vue";
import DockerStacksPanel from "./DockerStacksPanel.vue";
import DockerRegistriesPanel from "./DockerRegistriesPanel.vue";

defineProps<{ user: User }>();
const emit = defineEmits<{ device: [id: string]; task: [id: string] }>();
const tab = ref("stacks");
const tabs = [
  { id: "stacks", label: "服务栈" },
  { id: "templates", label: "应用模板" },
  { id: "registries", label: "私有镜像仓库" },
];
</script>
<template>
  <section class="panel" aria-label="容器与部署">
    <div v-if="hasPermission(user, 'devices.read')" style="padding: 12px 16px">
      <DevicePicker
        :model-value="[]"
        label="设备查看容器"
        :multiple="false"
        :show-selection-summary="false"
        @update:model-value="(ids) => ids[0] && emit('device', ids[0])"
      />
    </div>
    <AppTabs v-model="tab" label="容器与部署" :items="tabs" />
    <DockerStacksPanel
      v-if="tab !== 'registries'"
      :user="user"
      @device="emit('device', $event)"
      @task="emit('task', $event)"
      @show-stacks="tab = 'stacks'"
    >
      <template
        v-if="tab === 'templates'"
        #catalog="{ deploy, locked, refresh }"
      >
        <AppTemplatesPanel
          :key="refresh"
          :user="user"
          :locked="locked"
          @deploy="deploy"
        />
      </template>
    </DockerStacksPanel>
    <DockerRegistriesPanel v-else :user="user" />
  </section>
</template>
