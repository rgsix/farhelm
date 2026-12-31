<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import type { Device, User } from "../api/types";
import { certError } from "../cert-center";
import { validGatewayRoot } from "../cert-https-sites";
import {
  certRootSettings,
  deploymentRoots,
  type RootSettings,
} from "../cert-deployment";
import type { Folder } from "../files";
import CertRootQuickSetup from "./CertRootQuickSetup.vue";

const props = defineProps<{ device?: Device; user: User; gateway?: boolean }>();
const rootId = defineModel<string>({ required: true });
const emit = defineEmits<{
  roots: [roots: Folder[]];
  saving: [value: boolean];
}>();
const roots = shallowRef<Folder[]>([]);
const settings = shallowRef<RootSettings[]>();
const loading = ref(false);
const error = ref("");
const reload = ref(0);
const granted = ref("");
function allowedPath(root: Folder) {
  return !props.gateway || validGatewayRoot(root.path);
}
const incomplete = computed(() =>
  (settings.value ?? []).filter(
    (item) => allowedPath(item) && !roots.value.some((r) => r.id === item.id),
  ),
);
function authorized(id: string) {
  granted.value = id;
  reload.value++;
}
watch(
  [() => props.device?.id, reload],
  async ([id], [previous], cleanup) => {
    let active = true;
    cleanup(() => {
      active = false;
    });
    const selected = props.device;
    if (id !== previous) granted.value = "";
    const preferred =
      granted.value || (previous && previous !== id ? "" : rootId.value);
    rootId.value = "";
    roots.value = [];
    settings.value = undefined;
    error.value = "";
    loading.value = !!selected;
    if (!selected) return;
    try {
      const result =
        props.gateway || id === previous
          ? await certRootSettings(selected.id, props.user)
          : await deploymentRoots(selected, props.user);
      if (!active) return;
      settings.value = result.settings;
      roots.value = result.roots.filter(allowedPath);
      if (roots.value.some((r) => r.id === preferred)) rootId.value = preferred;
      else if (granted.value)
        error.value =
          "授权已保存，当前账号仍无法使用该目录，请刷新并核对文件权限。";
      else if (props.gateway) rootId.value = roots.value[0]?.id ?? "";
      emit("roots", roots.value);
    } catch (e) {
      if (active)
        error.value =
          (granted.value ? "授权已保存，刷新目录失败。" : "") + certError(e);
    } finally {
      if (active) loading.value = false;
    }
  },
  { immediate: true },
);
</script>
<template>
  <div>
    <label
      >{{ gateway ? "证书目录" : "文件根目录" }}
      <select
        v-model="rootId"
        name="root_id"
        required
        :disabled="!device || loading"
      >
        <option value="" disabled>
          {{ loading ? "正在读取目录…" : "请选择专用可写目录" }}
        </option>
        <option v-for="root in roots" :key="root.id" :value="root.id">
          {{ root.name }} · {{ root.path }}
        </option>
      </select>
    </label>
    <template v-if="device && !loading">
      <div v-if="error" class="notice danger cert-actions" role="alert">
        {{ error }}
        <button type="button" class="text-button" @click="reload++">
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
        <p v-else-if="!gateway" class="notice warning">
          当前按文件设置列出专用可写目录，分发时将重新核验在线权限。
        </p>
        <p v-if="settings.some((row) => !allowedPath(row))" class="field-hint">
          已排除包含冒号、$、控制字符或换行符的目录，网关不支持此类路径。
        </p>
        <CertRootQuickSetup
          :device-id="device.id"
          :user="user"
          :roots="incomplete"
          :gateway="gateway"
          @authorized="authorized"
          @saving="emit('saving', $event)"
          @refresh="reload++"
        />
      </template>
      <button v-else type="button" class="text-button" @click="reload++">
        新增或补齐目录授权
      </button>
    </template>
    <p class="field-hint">
      私钥权限为 0600。请限制目录的读取、下载和备份权限。
    </p>
  </div>
</template>
