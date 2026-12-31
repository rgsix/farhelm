<script setup lang="ts">
import { onMounted, ref } from "vue";
import { ApiError, api } from "../api/client";
import { actionLabels, type Action, type ServiceDetail } from "../services";
import type { HealthResponse } from "../api/types";
const props = defineProps<{
  base: string;
  detail: ServiceDetail;
  admin: boolean;
  editHealth: boolean;
}>();
const emit = defineEmits<{ saved: [] }>();
type Grant = {
  kind: "role" | "group" | "user";
  id: string;
  actions: (Action | "logs")[];
};
type Directory = {
  revision: number;
  grants: Grant[];
  subjects: (Omit<Grant, "actions"> & { name: string })[];
};
const choices = { ...actionLabels, logs: "日志" },
  labels = { role: "角色", group: "用户组", user: "用户" };
const config = ref<Directory>(),
  health = ref<HealthResponse>(),
  ids = ref([...props.detail.binding.ids]),
  chosen = ref(""),
  busy = ref(false),
  error = ref("");
const url = props.base + "/services/" + encodeURIComponent(props.detail.unit);
onMounted(async () => {
  try {
    if (props.admin)
      config.value = await api.request<Directory>(url + "/authorizations");
    if (props.editHealth) {
      health.value = await api.request<HealthResponse>(
        props.base + "/health-checks",
      );
      ids.value = ids.value.filter((id) =>
        health.value!.checks.some((c) => c.enabled && c.id === id),
      );
    }
  } catch (e) {
    error.value = (e as Error).message;
  }
});
function add() {
  const c = config.value!,
    s = c.subjects.find((s) => s.kind + "/" + s.id === chosen.value);
  if (s && !c.grants.some((g) => g.kind === s.kind && g.id === s.id))
    c.grants.push({ kind: s.kind, id: s.id, actions: [] });
  chosen.value = "";
}
async function save(
  mode: "bindings" | "authorizations",
  confirmRestore = false,
) {
  busy.value = true;
  error.value = "";
  try {
    const body =
      mode === "bindings"
        ? {
            revision: props.detail.binding.revision,
            health_revision: health.value!.revision,
            ids: ids.value,
          }
        : {
            revision: config.value!.revision,
            grants: config.value!.grants,
            ...(confirmRestore ? { confirm_restore_default: true } : {}),
          };
    await api.request(url + "/" + mode, {
      method: "PUT",
      body: { v: 1, ...body },
    });
    emit("saved");
  } catch (e) {
    if (
      mode === "authorizations" &&
      !confirmRestore &&
      e instanceof ApiError &&
      e.code === "SERVICE_POLICY_RESTORES_DEFAULT"
    ) {
      if (
        window.confirm(
          "此操作将清空部分非管理员在本设备上的最后一条服务授权规则；若其具备服务管理或重启角色权限，将恢复为默认可控制设备全部服务。如需撤销其访问权，请到权限管理中移除设备或服务权限。确认仍要保存吗？",
        )
      ) {
        busy.value = false;
        await save("authorizations", true);
        return;
      }
      error.value =
        "已取消保存。如需彻底撤销成员的服务控制权，请在权限管理中调整其设备范围或角色权限。";
      return;
    }
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <p v-if="error" class="notice warning" role="alert">{{ error }}</p>
  <fieldset v-if="health" :disabled="busy">
    <legend>关联健康检查</legend>
    <p class="muted">
      只选本设备的已启用检查。HTTP 或 TCP 检查用于复检业务，systemd
      只反映服务状态。
    </p>
    <label v-for="c in health.checks.filter((c) => c.enabled)" :key="c.id"
      ><input type="checkbox" v-model="ids" :value="c.id" /> {{ c.name }} ·
      {{ c.probe.kind }}</label
    >
    <p v-if="!health.checks.some((c) => c.enabled)" class="muted">
      请先在设备概览中配置检查。
    </p>
    <button class="button secondary small" @click="save('bindings')">
      保存关联
    </button>
  </fieldset>
  <fieldset v-if="config" :disabled="busy">
    <legend>此服务的访问授权</legend>
    <p class="muted">
      管理员及拥有对应服务角色权限的成员默认可直接操作服务。仅需开放日志或对特定成员收窄单服务权限时在此配置。
    </p>
    <p class="field-hint">
      日志需单独授权。匹配规则后，普通成员只能在本设备上执行明确授权的服务操作。移除最后一条匹配规则会恢复角色默认权限。
    </p>
    <div v-for="(g, i) in config.grants" :key="g.kind + g.id" class="grant">
      <b
        >{{ labels[g.kind] }} ·
        {{
          config.subjects.find((s) => s.id === g.id && s.kind === g.kind)
            ?.name || "已失效，请移除"
        }}</b
      >
      <button class="text-button" @click="config.grants.splice(i, 1)">
        移除
      </button>
      <div>
        <label v-for="(title, a) in choices" :key="a"
          ><input type="checkbox" v-model="g.actions" :value="a" />{{
            title
          }}</label
        >
      </div>
    </div>
    <select aria-label="添加授权对象" v-model="chosen" @change="add">
      <option value="">添加用户、组或角色</option>
      <option
        v-for="s in config.subjects"
        :key="s.kind + s.id"
        :value="s.kind + '/' + s.id"
      >
        {{ labels[s.kind] }} · {{ s.name }}
      </option>
    </select>
    <button
      class="button secondary small"
      :disabled="config.grants.some((g) => g.actions.length === 0)"
      @click="save('authorizations')"
    >
      保存授权
    </button>
  </fieldset>
</template>
<style scoped>
fieldset {
  border: 1px solid var(--border);
  margin: 12px 0;
  padding: 12px;
  min-width: 0;
  border-radius: 8px;
}
legend {
  font-weight: 600;
}
label {
  display: flex;
  gap: 5px;
  align-items: center;
  margin: 6px 0;
}
input[type="checkbox"] {
  margin: 0;
  width: auto;
  accent-color: var(--accent);
}
.grant {
  padding: 8px 0;
  border-top: 1px solid var(--border);
}
.grant > div {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.grant button {
  float: right;
}
select {
  max-width: 100%;
  margin: 6px 8px 6px 0;
}
</style>
