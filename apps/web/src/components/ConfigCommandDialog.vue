<script setup lang="ts">
import { ref, watch } from "vue";
import type { ConfigCommand } from "../config-command";
import { copyText } from "../clipboard";
import AppOverlay from "./ui/AppOverlay.vue";

const props = defineProps<{
  title: string;
  command: string;
  warning?: string;
  resilient?: boolean;
  error?: string;
  canTerminal: boolean;
  available: boolean;
}>();
const emit = defineEmits<{ close: []; terminal: [command: ConfigCommand] }>();
const notice = ref("");
watch(
  () => props.command,
  () => (notice.value = ""),
);
async function copy() {
  if (!props.command) return;
  try {
    await copyText(props.command);
    notice.value = "命令已复制。";
  } catch {
    notice.value = "复制失败，请手动选择并复制命令。";
  }
}
function open() {
  if (!props.command || !props.canTerminal || !props.available) return;
  emit("terminal", {
    title: props.title,
    command: props.command,
    warning: props.warning,
  });
  emit("close");
}
</script>
<template>
  <AppOverlay :label="title" @close="emit('close')">
    <section class="management-form">
      <div class="row-actions">
        <h2>{{ title }}</h2>
        <button class="text-button spacer" @click="emit('close')">关闭</button>
      </div>
      <slot />
      <p v-if="warning" class="notice-bar warn">{{ warning }}</p>
      <p v-if="error" class="notice-bar error" role="alert">{{ error }}</p>
      <p v-if="resilient && command" class="notice-bar">
        已启用抗断连保护：通过认证开始执行后，即使误关网页或断网，配置也会在服务器后台完整跑完。
      </p>
      <label v-if="command"
        >命令预览
        <textarea
          readonly
          :value="command"
          rows="6"
          spellcheck="false"
        ></textarea>
      </label>
      <p v-if="!canTerminal" class="notice-bar">
        当前账号无终端权限，请复制命令后手动执行。
      </p>
      <p v-else-if="!available" class="notice-bar">
        终端暂不可用，请复制命令或等待设备上线。
      </p>
      <p v-else class="meta">
        打开终端后需要再次确认。终端输出将录制，请勿在配置中包含凭据。
      </p>
      <div class="row-actions">
        <button
          v-if="canTerminal"
          class="button primary"
          :disabled="!command || !available"
          @click="open"
        >
          在网页终端打开
        </button>
        <button class="button secondary" :disabled="!command" @click="copy">
          复制命令
        </button>
        <span role="status">{{ notice }}</span>
      </div>
    </section>
  </AppOverlay>
</template>
<style scoped src="../styles/docker-management.css"></style>
<style scoped>
textarea {
  display: block;
  width: 100%;
  margin-top: 8px;
  min-height: 100px;
  max-height: 45vh;
  resize: vertical;
  font: var(--text-sm)/1.6 var(--font-mono);
  font-variant-numeric: tabular-nums;
  background: var(--surface-code);
  overflow-wrap: anywhere;
}
</style>
