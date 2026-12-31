<script setup lang="ts">
import { computed, ref, onMounted } from "vue";
import { api } from "../api/client";
import type { User } from "../api/types";
import { useListResource } from "../composables/useListResource";
import { type Registry, stackError } from "../docker-stacks";
import { hasPermission, formatTime } from "../model";
import AppOverlay from "./ui/AppOverlay.vue";
import AppIcon from "./ui/AppIcon.vue";
import DockerTableScroll from "./DockerTableScroll.vue";

const props = defineProps<{ user: User }>();
const isGlobalScope = computed(
  () => props.user.role === "admin" || props.user.device_scope === "*",
);
const canManage = computed(
  () => hasPermission(props.user, "docker.manage") && isGlobalScope.value,
);
const path = "/docker/registries";
const { items, loading, error, load } = useListResource<Registry>(
  path,
  "items",
);
onMounted(load);
const dialog = ref<{ row?: Registry; remove: boolean }>();
const title = computed(() =>
  dialog.value?.remove
    ? "删除私有镜像仓库"
    : dialog.value?.row
      ? "编辑私有镜像仓库"
      : "新增私有镜像仓库",
);
const name = ref(""),
  address = ref(""),
  username = ref(""),
  secret = ref("");
const saving = ref(false),
  problem = ref("");
function open(row?: Registry, remove = false) {
  dialog.value = { row, remove };
  name.value = row?.name ?? "";
  address.value = row?.server_address ?? "";
  username.value = row?.username ?? "";
  secret.value = problem.value = "";
}
function close() {
  secret.value = "";
  dialog.value = undefined;
}
async function save() {
  if (!canManage.value || saving.value || !dialog.value) return;
  const { row, remove } = dialog.value;
  saving.value = true;
  problem.value = "";
  try {
    await api.request(row ? path + "/" + encodeURIComponent(row.id) : path, {
      method: remove ? "DELETE" : row ? "PUT" : "POST",
      body: {
        v: 1,
        ...(row && { revision: row.revision }),
        ...(!remove && {
          name: name.value,
          server_address: address.value,
          username: username.value,
          ...(secret.value && { secret: secret.value }),
        }),
      },
    });
    close();
    await load();
  } catch (e) {
    problem.value = stackError(e);
  } finally {
    saving.value = false;
  }
}
</script>
<template>
  <section class="management" aria-label="私有镜像仓库">
    <div class="toolbar">
      <span
        ><AppIcon name="lock" :size="14" />
        {{
          isGlobalScope
            ? "密码加密保存，部署或拉取重建时下发给目标设备。"
            : "仅显示当前授权设备已关联的私有镜像仓库；全平台仓库由管理员或全局范围维护。"
        }}</span
      >
      <button
        class="button small secondary spacer"
        :disabled="loading"
        @click="load"
      >
        <AppIcon name="refresh" :size="14" />刷新
      </button>
      <button v-if="canManage" class="button primary" @click="open()">
        <AppIcon name="plus" :size="16" />新增仓库
      </button>
    </div>
    <p v-if="error" role="alert" class="notice-bar error">{{ error }}</p>
    <DockerTableScroll v-if="items.length">
      <table aria-label="仓库列表">
        <thead>
          <tr>
            <th>名称</th>
            <th>仓库地址</th>
            <th>用户名</th>
            <th>更新时间</th>
            <th v-if="canManage">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in items" :key="row.id">
            <td>
              <strong>{{ row.name }}</strong>
            </td>
            <td class="mono">{{ row.server_address }}</td>
            <td>{{ row.username }}</td>
            <td class="nowrap">{{ formatTime(row.updated_at) }}</td>
            <td v-if="canManage" class="actions-cell">
              <div class="row-actions">
                <button class="text-button" @click="open(row)">编辑</button
                ><button class="text-button danger" @click="open(row, true)">
                  删除
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </DockerTableScroll>
    <p v-else-if="!error" class="empty" role="status">
      {{ loading ? "正在读取仓库…" : "暂无私有镜像仓库" }}
    </p>
    <AppOverlay
      v-if="dialog && canManage"
      variant="modal"
      size="sm"
      :label="title"
      :dismissible="!saving"
      @close="close"
    >
      <form class="management-form" @submit.prevent="save">
        <h2>{{ title }}</h2>
        <p v-if="dialog.remove">
          确认删除「{{ dialog.row?.name }}」及其登录凭据？此操作无法撤销。
        </p>
        <template v-else>
          <label
            >仓库名称<input v-model.trim="name" required maxlength="128"
          /></label>
          <label
            >仓库地址<input
              v-model.trim="address"
              required
              maxlength="255"
              placeholder="registry.example.com:5000"
          /></label>
          <label
            >用户名<input
              v-model.trim="username"
              required
              maxlength="256"
              autocomplete="off"
          /></label>
          <label
            >密码或访问令牌<input
              v-model="secret"
              type="password"
              autocomplete="new-password"
              :required="!dialog.row"
              maxlength="8192"
              :placeholder="dialog.row ? '留空保留原密码' : ''"
          /></label>
        </template>
        <p v-if="problem" role="alert" class="notice-bar error">
          {{ problem }}
        </p>
        <div class="form-actions">
          <button
            class="button secondary"
            type="button"
            :disabled="saving"
            @click="close"
          >
            取消
          </button>
          <button
            class="button"
            :class="dialog.remove ? 'danger-outline' : 'primary'"
            :disabled="saving"
            type="submit"
          >
            {{ dialog.remove ? "确认删除" : "保存" }}
          </button>
        </div>
      </form>
    </AppOverlay>
  </section>
</template>
<style scoped src="../styles/docker-management.css"></style>
