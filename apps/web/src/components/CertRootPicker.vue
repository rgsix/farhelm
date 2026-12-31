<script setup lang="ts">
import { computed, toRefs } from "vue";
import type { useCertRoots } from "../cert-deployment";
import CertRootQuickSetup from "./CertRootQuickSetup.vue";

const { picker } = defineProps<{ picker: ReturnType<typeof useCertRoots> }>();
const emit = defineEmits<{ saving: [value: boolean] }>();
const { rootId, device, roots, settings, loading, error, granted } =
  toRefs(picker);
const incomplete = computed(() =>
  (settings.value ?? []).filter(
    (item) =>
      !item.builtin &&
      picker.allowedPath(item) &&
      !roots.value.some((r) => r.id === item.id),
  ),
);
</script>
<template>
  <p v-if="loading" class="field-hint" role="status">正在读取证书目录…</p>
  <div v-else-if="device">
    <label
      >{{ picker.gateway ? "证书目录" : "文件根目录" }}
      <select
        v-model="rootId"
        name="root_id"
        required
        :disabled="!roots.length"
      >
        <option value="" disabled>请选择专用可写目录</option>
        <option v-for="root in roots" :key="root.id" :value="root.id">
          {{ root.name }} · {{ root.path
          }}{{ root.builtin ? "（系统默认根目录）" : "" }}
        </option>
      </select>
    </label>
    <div v-if="error" class="notice danger cert-actions" role="alert">
      {{ error }}
      <button type="button" class="text-button" @click="picker.refresh()">
        刷新目录
      </button>
    </div>
    <template v-else-if="settings">
      <p v-if="!roots.length" class="notice warning">
        暂无可用的文件根目录。请在下方授权专用可写目录。
      </p>
      <p v-else-if="granted" class="notice success" role="status">
        证书目录已授权并选中。
      </p>
      <p v-else-if="!picker.gateway" class="notice warning">
        当前按文件设置列出专用可写目录，分发时将重新核验在线权限。
      </p>
      <p
        v-if="settings.some((row) => !picker.allowedPath(row))"
        class="field-hint"
      >
        已排除包含冒号、$、控制字符或换行符的目录，网关不支持此类路径。
      </p>
      <CertRootQuickSetup
        :device-id="device.id"
        :user="picker.user"
        :roots="incomplete"
        :gateway="picker.gateway"
        @authorized="picker.refresh"
        @saving="emit('saving', $event)"
        @refresh="picker.refresh()"
      />
    </template>
    <button v-else type="button" class="text-button" @click="picker.refresh()">
      新增或补齐目录授权
    </button>
    <p class="field-hint">
      私钥权限为 0600。请限制目录的读取、下载和备份权限。
    </p>
  </div>
</template>
