<script setup lang="ts">
export type IconName =
  | "devices"
  | "alerts"
  | "terminals"
  | "tasks"
  | "audit"
  | "upgrades"
  | "settings"
  | "access"
  | "api"
  | "apps"
  | "container"
  | "overview"
  | "performance"
  | "disks"
  | "network"
  | "processes"
  | "services"
  | "files"
  | "workbench"
  | "activity"
  | "refresh"
  | "plus"
  | "logout"
  | "lock"
  | "close"
  | "menu"
  | "panel-left"
  | "chevron-down"
  | "chevron-right"
  | "arrow-left"
  | "copy"
  | "search"
  | "server";

withDefaults(
  defineProps<{
    name: IconName;
    size?: number;
  }>(),
  { size: 17 },
);
</script>

<template>
  <svg
    class="app-icon"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <template v-if="name === 'devices' || name === 'server'">
      <rect x="3" y="4" width="18" height="6.5" rx="1.5" />
      <rect x="3" y="13.5" width="18" height="6.5" rx="1.5" />
      <circle cx="7" cy="7.25" r="0.8" fill="currentColor" stroke="none" />
      <circle cx="7" cy="16.75" r="0.8" fill="currentColor" stroke="none" />
      <path d="M11 7.25h6M11 16.75h6" />
    </template>
    <template v-else-if="name === 'alerts'">
      <path d="M6 9.5a6 6 0 1 1 12 0v3.5l1.7 3H4.3L6 13V9.5Z" />
      <path d="M9.7 19a2.5 2.5 0 0 0 4.6 0" />
    </template>
    <template v-else-if="name === 'terminals'">
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      <path d="m7.5 10 3 2.5-3 2.5M12.5 15h4" />
    </template>
    <template v-else-if="name === 'tasks'">
      <path d="M9 6h11M9 12h11M9 18h11" />
      <path d="m4 6 1.2 1.2L7 5.4M4 12l1.2 1.2L7 11.4M4 18l1.2 1.2L7 17.4" />
    </template>
    <template v-else-if="name === 'audit'">
      <path d="M12 3 5 6v5.5c0 4.4 3 8.1 7 9.5 4-1.4 7-5.1 7-9.5V6l-7-3Z" />
      <path d="m9.2 12.2 2 2 3.8-4" />
    </template>
    <template v-else-if="name === 'upgrades'">
      <path d="M12 16V5" />
      <path d="m7.5 9.5 4.5-4.5 4.5 4.5" />
      <path d="M5 19h14" />
    </template>
    <template v-else-if="name === 'settings'">
      <circle cx="12" cy="12" r="3" />
      <path
        d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"
      />
    </template>
    <template v-else-if="name === 'access'">
      <circle cx="9.5" cy="8" r="3.2" />
      <path d="M3.5 19a6 6 0 0 1 12 0" />
      <path d="M16.5 11.5a2.5 2.5 0 1 0 0-5M17.5 19a4.5 4.5 0 0 0-2.1-3.8" />
    </template>
    <template v-else-if="name === 'api'">
      <circle cx="8" cy="14.5" r="3.5" />
      <path d="m10.8 11.7 7.7-7.7M15.5 7l2 2M18 4.5l2 2" />
    </template>
    <template v-else-if="name === 'apps'">
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
    </template>
    <template v-else-if="name === 'container'">
      <path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z" />
      <path d="M4 7.5 12 12l8-4.5M12 12v9" />
    </template>
    <template v-else-if="name === 'overview'">
      <rect x="3.5" y="4" width="7.5" height="9" rx="1.5" />
      <rect x="13.5" y="4" width="7" height="5.5" rx="1.5" />
      <rect x="13.5" y="12" width="7" height="8" rx="1.5" />
      <rect x="3.5" y="15.5" width="7.5" height="4.5" rx="1.5" />
    </template>
    <template v-else-if="name === 'performance'">
      <path d="M3 16.5 8.5 11l4 3.5L20.5 6.5" />
      <path d="M15.5 6.5h5v5" />
    </template>
    <template v-else-if="name === 'disks'">
      <ellipse cx="12" cy="6.5" rx="7.5" ry="3" />
      <path d="M4.5 6.5v11c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-11" />
      <path d="M4.5 12c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3" />
    </template>
    <template v-else-if="name === 'network'">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5a13 13 0 0 1 0 17M12 3.5a13 13 0 0 0 0 17" />
    </template>
    <template v-else-if="name === 'processes'">
      <rect x="7" y="7" width="10" height="10" rx="1.5" />
      <path
        d="M9.5 3v4M14.5 3v4M9.5 17v4M14.5 17v4M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4"
      />
    </template>
    <template v-else-if="name === 'services'">
      <path d="M4.5 7h15M4.5 12h15M4.5 17h10" />
      <circle cx="18.5" cy="17" r="1.5" />
    </template>
    <template v-else-if="name === 'files'">
      <path
        d="M3.5 6.5A1.5 1.5 0 0 1 5 5h4.2l2 2H19a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5v-11Z"
      />
    </template>
    <template v-else-if="name === 'workbench'">
      <path d="m8 6 10 6-10 6V6Z" />
    </template>
    <template v-else-if="name === 'activity'">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </template>
    <template v-else-if="name === 'refresh'">
      <path d="M20 5v5h-5" />
      <path d="M19.4 14.5A8 8 0 1 1 18.6 8L20 10" />
    </template>
    <template v-else-if="name === 'plus'">
      <path d="M12 5v14M5 12h14" />
    </template>
    <template v-else-if="name === 'logout'">
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="m16 17 5-5-5-5M21 12H9" />
    </template>
    <template v-else-if="name === 'lock'">
      <rect x="5" y="10.5" width="14" height="10" rx="2" />
      <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
    </template>
    <template v-else-if="name === 'close'">
      <path d="M18 6 6 18M6 6l12 12" />
    </template>
    <template v-else-if="name === 'menu'">
      <path d="M4 7h16M4 12h16M4 17h16" />
    </template>
    <template v-else-if="name === 'panel-left'">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </template>
    <template v-else-if="name === 'chevron-down'">
      <path d="m6 9 6 6 6-6" />
    </template>
    <template v-else-if="name === 'chevron-right'">
      <path d="m9 6 6 6-6 6" />
    </template>
    <template v-else-if="name === 'arrow-left'">
      <path d="M19 12H5M11 6l-6 6 6 6" />
    </template>
    <template v-else-if="name === 'copy'">
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
    </template>
    <template v-else-if="name === 'search'">
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-4.2-4.2" />
    </template>
  </svg>
</template>

<style scoped>
.app-icon {
  flex: none;
  display: inline-block;
  vertical-align: middle;
}
</style>
