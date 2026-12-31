<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api } from "../api/client";
import type { Device, User } from "../api/types";
import {
  certError,
  deploymentPath,
  reloadLabels,
  type Deployment,
  type DeploymentConfig,
  type ReloadAction,
  type ReloadKind,
} from "../cert-center";
import {
  deploymentRoots,
  reloadOptions,
  servicesPath,
} from "../cert-deployment";
import type { Folder } from "../files";
import { actionLabels, type ServiceDetail } from "../services";

const props = defineProps<{
  certId: string;
  row?: Deployment;
  devices: Device[];
  user: User;
}>();
const emit = defineEmits<{
  close: [];
  saved: [];
  saving: [value: boolean];
  roots: [roots: Folder[]];
}>();
const current = props.row;
const deviceId = ref(current?.device_id ?? "");
const rootId = ref(current?.root_id ?? "");
const dir = ref(current?.target_dir ?? "");
const certFile = ref(current?.cert_filename ?? "fullchain.pem");
const keyFile = ref(current?.key_filename ?? "privkey.pem");
const auto = ref(current?.auto_deploy ?? true);
const kind = ref<ReloadKind>(current?.reload_kind ?? "none");
const target = ref(current?.reload_target ?? "");
const action = ref<ReloadAction | "">(current?.reload_action ?? "");
const saving = ref(false);
const error = ref("");

const device = computed(() =>
  props.devices.find((item) => item.id === deviceId.value),
);
const roots = ref<Folder[]>([]);
const fromSettings = ref(false);
const loadingRoots = ref(false);
const rootsError = ref("");
watch(
  device,
  async (selected, previous, cleanup) => {
    let active = true;
    cleanup(() => {
      active = false;
    });
    if (previous) rootId.value = "";
    roots.value = [];
    fromSettings.value = false;
    rootsError.value = "";
    loadingRoots.value = !!selected;
    if (!selected) return;
    try {
      const result = await deploymentRoots(selected, props.user);
      if (!active) return;
      roots.value = result.roots;
      fromSettings.value = result.fromSettings;
      if (!roots.value.some((root) => root.id === rootId.value))
        rootId.value = "";
      emit("roots", result.roots);
    } catch (e) {
      if (active) rootsError.value = certError(e);
    } finally {
      if (active) loadingRoots.value = false;
    }
  },
  { immediate: true },
);

const options = ref<{ id: string; name: string }[]>([]);
const partial = ref(false);
const query = ref("");
const search = ref("");
const loadingOptions = ref(false);
const optionsError = ref("");
watch([deviceId, kind], () => {
  target.value = query.value = search.value = "";
});
watch(search, (value, _, cleanup) => {
  const timer = window.setTimeout(() => {
    query.value = value.trim();
  }, 250);
  cleanup(() => window.clearTimeout(timer));
});
watch(
  [deviceId, kind, query],
  async ([id, type, q], _, cleanup) => {
    let active = true;
    cleanup(() => {
      active = false;
    });
    options.value = [];
    optionsError.value = "";
    loadingOptions.value = !!id && type !== "none";
    if (!loadingOptions.value) return;
    try {
      const result = await reloadOptions(id, type, q);
      if (!active) return;
      options.value = result.items;
      partial.value = result.partial;
      if (!options.value.some((item) => item.id === target.value))
        target.value = "";
    } catch (e) {
      if (active) optionsError.value = certError(e);
    } finally {
      if (active) loadingOptions.value = false;
    }
  },
  { immediate: true },
);

const actions = ref<ReloadAction[]>([]);
const loadingActions = ref(false);
const actionsError = ref("");
watch(
  [deviceId, kind, target],
  async ([id, type, unit], _, cleanup) => {
    let active = true;
    cleanup(() => {
      active = false;
    });
    actions.value = [];
    action.value = "";
    actionsError.value = "";
    loadingActions.value = !!id && type === "systemd_service" && !!unit;
    if (!loadingActions.value) return;
    try {
      const result = await api.request<ServiceDetail>(
        servicesPath(id) + "/" + encodeURIComponent(unit),
      );
      if (!active) return;
      actions.value = result.actions.filter(
        (a) => a === "reload" || a === "restart",
      );
      const previous =
        current?.device_id === id && current.reload_target === unit
          ? current.reload_action
          : null;
      if (previous && actions.value.includes(previous)) action.value = previous;
      else if (!previous && actions.value.length === 1)
        action.value = actions.value[0];
      if (!actions.value.length)
        actionsError.value = "该服务未授权重载或重启，请检查服务授权。";
    } catch (e) {
      if (active) actionsError.value = certError(e);
    } finally {
      if (active) loadingActions.value = false;
    }
  },
  { immediate: true },
);

const ready = computed(
  () =>
    !!device.value &&
    roots.value.some((r) => r.id === rootId.value) &&
    (kind.value === "none" ||
      (options.value.some((o) => o.id === target.value) &&
        (kind.value !== "systemd_service" ||
          (!!action.value && actions.value.includes(action.value))))),
);
async function save() {
  if (saving.value || !ready.value) return;
  if (
    certFile.value === keyFile.value ||
    [certFile.value, keyFile.value].some(
      (value) =>
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.includes(".."),
    )
  ) {
    error.value = certError("INVALID_CERT_FILENAME");
    return;
  }
  if (
    dir.value &&
    (/^[A-Za-z]:|\\|\.\./.test(dir.value) ||
      dir.value.split("/").some((segment) => !segment || segment === "."))
  ) {
    error.value = "请使用相对子目录，不可包含绝对路径、反斜杠、空段或点段。";
    return;
  }
  const config: DeploymentConfig = {
    device_id: deviceId.value,
    root_id: rootId.value,
    target_dir: dir.value,
    cert_filename: certFile.value,
    key_filename: keyFile.value,
    auto_deploy: auto.value,
    reload_kind: kind.value,
    reload_target: kind.value === "none" ? null : target.value,
    reload_action:
      kind.value === "none"
        ? null
        : kind.value === "systemd_service"
          ? action.value || null
          : "restart",
  };
  saving.value = true;
  emit("saving", true);
  error.value = "";
  try {
    await api.request(deploymentPath(props.certId, current?.id), {
      method: current ? "PUT" : "POST",
      body: { v: 1, ...config, ...(current && { revision: current.revision }) },
    });
    emit("saved");
  } catch (e) {
    error.value = certError(e);
  } finally {
    saving.value = false;
    emit("saving", false);
  }
}
</script>
<template>
  <form class="cert-target cert-fields" @submit.prevent="save">
    <h3>{{ current ? "编辑分发目标" : "新增分发目标" }}</h3>
    <fieldset class="cert-fields" :disabled="saving">
      <label
        >Agent 设备
        <select v-model="deviceId" name="device_id" required>
          <option value="" disabled>
            {{ devices.length ? "请选择设备" : "暂无可用的 Agent 设备" }}
          </option>
          <option v-for="item in devices" :key="item.id" :value="item.id">
            {{ item.name }}{{ item.control_online === false ? "（离线）" : "" }}
          </option>
        </select>
      </label>
      <div>
        <label
          >文件根目录
          <select
            v-model="rootId"
            name="root_id"
            required
            :disabled="!device || loadingRoots"
          >
            <option value="" disabled>
              {{ loadingRoots ? "正在读取目录…" : "请选择专用可写目录" }}
            </option>
            <option v-for="root in roots" :key="root.id" :value="root.id">
              {{ root.name }} · {{ root.path }}
            </option>
          </select>
        </label>
        <p v-if="rootsError" class="notice danger" role="alert">
          {{ rootsError }}
        </p>
        <p
          v-if="device && !loadingRoots && (fromSettings || !roots.length)"
          class="notice warning"
        >
          {{
            roots.length
              ? "当前按文件设置列出目录，分发时将重新核验在线权限。"
              : "暂无可用的文件根目录。"
          }}
          请在设备的文件访问设置中配置专用可写目录，授予浏览、修改、上传和改权权限。
        </p>
        <p class="field-hint">
          私钥权限为 0600。请限制目录的读取、下载和备份权限。
        </p>
      </div>
      <label
        >相对子目录<input
          v-model.trim="dir"
          name="target_dir"
          maxlength="2048"
          placeholder="留空表示根目录，例如 sites/example.com"
      /></label>
      <div class="cert-columns">
        <label
          >证书文件名<input
            v-model.trim="certFile"
            name="cert_filename"
            required
            maxlength="255"
        /></label>
        <label
          >私钥文件名<input
            v-model.trim="keyFile"
            name="key_filename"
            required
            maxlength="255"
        /></label>
      </div>
      <label class="cert-toggle"
        ><input
          v-model="auto"
          name="auto_deploy"
          type="checkbox"
        />签发、续签或替换后自动分发</label
      >
      <label
        >重载方式
        <select v-model="kind" name="reload_kind">
          <option v-for="(label, key) in reloadLabels" :key="key" :value="key">
            {{ label }}
          </option>
        </select>
      </label>
      <template v-if="kind !== 'none'">
        <p v-if="kind === 'docker_stack'" class="notice">
          可配合应用模板库的「Caddy HTTPS 反向代理」使用。将 SSL_DIR
          指向证书所在目录，分发后重启服务栈。
        </p>
        <p v-else-if="kind === 'docker_container'" class="notice">
          文件写入成功后将重启所选容器。
        </p>
        <label v-if="kind === 'systemd_service' && (partial || query)"
          >筛选系统服务
          <input
            v-model="search"
            type="search"
            maxlength="128"
            placeholder="仅显示部分服务，可输入名称缩小范围"
          />
        </label>
        <label
          >{{ reloadLabels[kind] }}
          <select
            v-model="target"
            name="reload_target"
            :disabled="!device || loadingOptions"
            required
          >
            <option value="" disabled>
              {{
                loadingOptions
                  ? "正在加载…"
                  : !device
                    ? "请先选择设备"
                    : options.length
                      ? "请选择重载目标"
                      : "暂无可用目标"
              }}
            </option>
            <option
              v-for="option in options"
              :key="option.id"
              :value="option.id"
            >
              {{ option.name }}
            </option>
          </select>
        </label>
        <p v-if="optionsError" class="notice danger" role="alert">
          {{ optionsError }}
        </p>
        <label v-if="kind === 'systemd_service'"
          >服务操作
          <select
            v-model="action"
            name="reload_action"
            :disabled="!actions.length"
            required
          >
            <option value="" disabled>
              {{ loadingActions ? "正在读取授权…" : "请选择服务操作" }}
            </option>
            <option v-for="verb in actions" :key="verb" :value="verb">
              {{ actionLabels[verb] }}
            </option>
          </select>
        </label>
        <p v-if="actionsError" class="notice danger" role="alert">
          {{ actionsError }}
        </p>
      </template>
    </fieldset>
    <p v-if="error" class="notice danger" role="alert">{{ error }}</p>
    <div class="form-actions">
      <button
        type="button"
        class="button secondary"
        :disabled="saving"
        @click="emit('close')"
      >
        取消
      </button>
      <button type="submit" class="button primary" :disabled="!ready || saving">
        保存目标
      </button>
    </div>
  </form>
</template>
