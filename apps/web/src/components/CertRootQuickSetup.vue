<script setup lang="ts">
import { computed, ref } from "vue";
import { api } from "../api/client";
import type { User } from "../api/types";
import { certError } from "../cert-center";
import { validGatewayRoot } from "../cert-https-sites";
import {
  certActions,
  rootSettingsPath,
  type RootSettings,
} from "../cert-deployment";
import { copyText } from "../clipboard";
import type { FileAction } from "../files";
import AppIcon from "./ui/AppIcon.vue";

const props = defineProps<{
  deviceId: string;
  user: User;
  roots: RootSettings[];
  gateway?: boolean;
}>();
const emit = defineEmits<{
  authorized: [id: string];
  saving: [value: boolean];
  refresh: [];
}>();
const selected = ref(props.roots[0]?.id);
const root = computed(() => props.roots.find((r) => r.id === selected.value));
const adding = ref(false);
const name = ref("证书目录");
const path = ref("");
const saving = ref(false);
const error = ref("");
const copied = ref("");
const command =
  "sudo mkdir -p /srv/farhelm-certs && sudo chown <agent用户> /srv/farhelm-certs";

async function copyCommand() {
  try {
    await copyText(command);
    copied.value = "已复制，请替换 Agent 用户和示例路径。";
  } catch {
    copied.value = "复制失败，请手动复制示例命令。";
  }
}

function complete(actions: FileAction[] = []) {
  return [...new Set([...actions, ...certActions])];
}
async function authorize(existing?: RootSettings) {
  if (saving.value) return;
  error.value = "";
  if (!existing) {
    if (!name.value) {
      error.value = certError("INVALID_NAME");
      return;
    }
    if (!path.value.startsWith("/") || path.value.length < 2) {
      error.value = "请填写宿主机上已存在的专用目录绝对路径。";
      return;
    }
    if (props.gateway && !validGatewayRoot(path.value)) {
      error.value = "网关目录不能包含冒号、$、控制字符或换行符。";
      return;
    }
  }
  // PUT replaces the complete grant list. Keep unrelated subjects and extra actions.
  const grants = (existing?.grants ?? []).map(({ id, kind, actions }) => ({
    id,
    kind,
    actions,
  }));
  const mine = grants.find((g) => g.kind === "user" && g.id === props.user.id);
  if (mine) mine.actions = complete(mine.actions);
  else grants.push({ kind: "user", id: props.user.id, actions: complete() });
  saving.value = true;
  emit("saving", true);
  try {
    const { id } = await api.request<{ id: string }>(
      rootSettingsPath(props.deviceId),
      {
        method: "PUT",
        body: {
          v: 1,
          ...(existing && { id: existing.id }),
          revision: existing?.revision ?? 0,
          name: existing?.name ?? name.value,
          path: existing?.path ?? path.value,
          actions: complete(existing?.actions),
          grants,
        },
      },
    );
    emit("authorized", id);
  } catch (e) {
    error.value = certError(e);
  } finally {
    saving.value = false;
    emit("saving", false);
  }
}
</script>
<template>
  <div class="cert-quick-setup">
    <div v-if="root" class="cert-target">
      <label
        >待补齐权限的目录
        <select v-model="selected" name="grant_root_id" :disabled="saving">
          <option v-for="item in roots" :key="item.id" :value="item.id">
            {{ item.name }} · {{ item.path }}
          </option>
        </select>
      </label>
      <p class="cert-meta">
        保留原授权，为当前账号
        {{ user.username }}
        补齐浏览、修改、上传和改权权限。请确认该目录适合存放私钥。
      </p>
      <div>
        <button
          type="button"
          class="button secondary small"
          :disabled="saving"
          @click="authorize(root)"
        >
          一键补齐此目录证书权限
        </button>
      </div>
    </div>
    <button
      type="button"
      class="text-button"
      :aria-expanded="adding"
      :disabled="saving"
      @click="
        adding = !adding;
        error = '';
      "
    >
      <AppIcon :name="adding ? 'chevron-down' : 'plus'" :size="14" />
      新增并授权证书目录
    </button>
    <div v-if="adding" class="cert-target">
      <label
        >目录名称
        <input
          v-model.trim="name"
          name="root_name"
          maxlength="80"
          @keydown.enter.prevent="authorize()"
        />
      </label>
      <label
        >宿主机已有目录的绝对路径
        <input
          v-model.trim="path"
          name="root_path"
          maxlength="2048"
          placeholder="/srv/farhelm-certs"
          @keydown.enter.prevent="authorize()"
        />
      </label>
      <p class="cert-meta">
        请使用 Agent
        账号可写的独立目录。若尚未创建，可在宿主机执行以下示例，请先替换 Agent
        用户和路径。
      </p>
      <code class="cert-paths mono">{{ command }}</code>
      <div class="cert-actions">
        <button type="button" class="text-button" @click="copyCommand">
          <AppIcon name="copy" :size="14" />复制建目录命令
        </button>
        <span role="status">{{ copied }}</span>
      </div>
      <p class="cert-meta">
        验证通过后将为 {{ user.username }} 授予浏览、修改、上传和改权权限。
      </p>
      <div>
        <button
          type="button"
          class="button secondary small"
          :disabled="saving"
          @click="authorize()"
        >
          验证并授权
        </button>
      </div>
    </div>
    <p v-if="saving" role="status">正在验证目录并保存授权…</p>
    <div v-if="error" role="alert" class="notice danger cert-actions">
      {{ error }}
      <button type="button" class="text-button" @click="emit('refresh')">
        刷新目录
      </button>
    </div>
  </div>
</template>
