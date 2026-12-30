<script setup lang="ts">
import { ref } from "vue";
import type { User } from "../api/types";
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
