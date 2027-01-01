<script setup lang="ts">
import { vDialogFocus, frontDialog } from "../../dialog-focus";
import { ref, onBeforeUnmount, onMounted } from "vue";

const props = withDefaults(
  defineProps<{
    variant?: "modal" | "drawer";
    size?: "sm" | "md" | "lg";
    label?: string;
    dismissible?: boolean;
  }>(),
  {
    variant: "drawer",
    size: "md",
    label: "",
    dismissible: true,
  },
);

const emit = defineEmits<{ close: [] }>();

const overlay = ref<HTMLElement>();
function onKeydown(event: KeyboardEvent) {
  if (
    event.key === "Escape" &&
    props.dismissible &&
    !event.defaultPrevented &&
    overlay.value &&
    (!overlay.value.isConnected || frontDialog(overlay.value))
  ) {
    event.stopPropagation();
    emit("close");
  }
}

onMounted(() => {
  window.addEventListener("keydown", onKeydown);
});
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <Teleport to="body">
    <div
      ref="overlay"
      class="app-overlay"
      :class="[`is-${variant}`]"
      v-dialog-focus
      role="dialog"
      aria-modal="true"
      :aria-label="label || undefined"
      @click.self="dismissible && emit('close')"
    >
      <div class="app-overlay-shell" :class="[`is-${variant}`, `size-${size}`]">
        <slot />
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.app-overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-drawer, 80);
  background: rgba(15, 23, 42, 0.45);
  display: flex;
}
.app-overlay.is-drawer {
  justify-content: flex-end;
  align-items: stretch;
}
.app-overlay.is-modal {
  z-index: var(--z-modal, 90);
  justify-content: center;
  align-items: center;
  padding: 20px;
}
.app-overlay-shell {
  background: var(--surface, #ffffff);
  box-shadow: var(--shadow-overlay);
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-width: 100%;
  overflow: auto;
  overscroll-behavior: contain;
}
.app-overlay-shell.is-drawer {
  height: 100%;
  border-left: 1px solid var(--border);
}
.app-overlay-shell.is-drawer.size-sm {
  width: min(100%, 460px);
}
.app-overlay-shell.is-drawer.size-md {
  width: min(100%, 580px);
}
.app-overlay-shell.is-drawer.size-lg {
  width: min(100%, 740px);
}
.app-overlay-shell.is-modal {
  border-radius: var(--radius-lg, 12px);
  border: 1px solid var(--border);
  max-height: calc(100vh - 40px);
}
.app-overlay-shell.is-modal.size-sm {
  width: min(100%, 440px);
}
.app-overlay-shell.is-modal.size-md {
  width: min(100%, 560px);
}
.app-overlay-shell.is-modal.size-lg {
  width: min(100%, 760px);
}
.app-overlay-shell :deep(> .panel) {
  border: 0;
  border-radius: 0;
  box-shadow: none;
  flex: 1 0 auto;
}
</style>
