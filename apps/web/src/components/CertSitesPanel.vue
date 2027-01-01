<script setup lang="ts">
import { computed, onMounted, reactive, ref, shallowRef, watch } from "vue";
import { api } from "../api/client";
import type { Device, TaskStatus, User } from "../api/types";
import {
  certificatesPath,
  type CertificateSummary,
  certificateLabels,
  certError,
  deploymentLabels,
} from "../cert-center";
import {
  canBindSite,
  activeAgent,
  changeSite,
  gatewayAddress,
  gatewayConfig,
  gatewayPath,
  siteChangeError,
  sitePath,
  sitesPath,
  siteUrl,
  validGateway,
  type DeleteResult,
  type GatewayResult,
  type HttpsGateway,
  type HttpsSite,
  type SiteList,
  type SiteResult,
} from "../cert-https-sites";
import { useListResource } from "../composables/useListResource";
import AppIcon from "./ui/AppIcon.vue";
import AppOverlay from "./ui/AppOverlay.vue";
import CertGatewayFields from "./CertGatewayFields.vue";
import CertGatewayTask from "./CertGatewayTask.vue";
import CertSiteDrawer from "./CertSiteDrawer.vue";

defineProps<{ user: User }>();
const {
  items: certificates,
  loading: checking,
  error: certErrorMessage,
  load: checkCertificates,
} = useListResource<CertificateSummary>(certificatesPath, "items", certError);
onMounted(checkCertificates);
const emit = defineEmits<{
  create: [source: "manual" | "acme_dns"];
  task: [id: string];
}>();
const {
  items: devices,
  load: loadDevices,
  error: deviceError,
} = useListResource<Device>("/devices", "devices", certError);
onMounted(loadDevices);
const deviceNames = computed(
  () => new Map(devices.value.map((d) => [d.id, d.name])),
);
const search = ref("");
const query = ref("");
const deviceId = ref("");
const loading = ref(false);
const loadError = ref("");
const problem = ref("");
const response = shallowRef<SiteList>();
const gateways = computed(
  () => new Map(response.value?.gateways.map((g) => [g.device_id, g])),
);
const sites = computed(() =>
  (response.value?.items ?? []).map((site) => ({
    site,
    url: siteUrl(site, gateways.value.get(site.device_id)),
  })),
);
const url = computed(() => {
  const params = new URLSearchParams();
  if (deviceId.value) params.set("device_id", deviceId.value);
  if (query.value) params.set("q", query.value);
  return sitesPath + (params.size ? "?" + params : "");
});
const refreshId = ref(0);
function reload() {
  refreshId.value++;
}
function refresh() {
  void checkCertificates();
  query.value = search.value.trim();
  void loadDevices();
  reload();
}
watch(search, (text, _, cleanup) => {
  const timer = window.setTimeout(() => {
    query.value = text.trim();
  }, 250);
  cleanup(() => window.clearTimeout(timer));
});
watch(
  [url, refreshId],
  async ([path], [previous], cleanup) => {
    const controller = new AbortController();
    cleanup(() => controller.abort());
    if (path !== previous) response.value = undefined;
    loading.value = true;
    loadError.value = "";
    try {
      const list = await api.request<SiteList>(path, {
        signal: controller.signal,
      });
      if (!controller.signal.aborted) response.value = list;
    } catch (e) {
      if (!controller.signal.aborted) loadError.value = certError(e);
    } finally {
      if (!controller.signal.aborted) loading.value = false;
    }
  },
  { immediate: true },
);

const drawer = shallowRef<{ row?: HttpsSite }>();
const editing = shallowRef<HttpsGateway>();
const config = ref(gatewayConfig());
const removing = shallowRef<HttpsSite>();
const saving = ref(false);
const receipts = reactive(
  new Map<
    string,
    {
      taskId: string;
      title: string;
      pending: boolean;
      sync: boolean;
    }
  >(),
);
const unsynced = reactive(
  new Map<string, { title: string; taskId: string | null }>(),
);
function locked(id: string) {
  return (
    saving.value ||
    loading.value ||
    !!loadError.value ||
    receipts.get(id)?.pending
  );
}
function openGateway(gateway: HttpsGateway) {
  problem.value = "";
  config.value = gatewayConfig(gateway);
  editing.value = gateway;
}
function closeModal() {
  editing.value = undefined;
  removing.value = undefined;
  problem.value = "";
}
function finished(id: string, status: TaskStatus) {
  const receipt = receipts.get(id);
  if (!receipt) return;
  receipt.pending = false;
  if (
    status === "SUCCEEDED" &&
    (receipt.sync || unsynced.get(id)?.taskId === receipt.taskId)
  )
    unsynced.delete(id);
  reload();
}

async function apply(
  id: string,
  title: string,
  send: () => Promise<GatewayResult | DeleteResult>,
  sync = false,
) {
  if (locked(id)) return;
  saving.value = true;
  problem.value = "";
  try {
    const result = await send();
    closeModal();
    receipts.delete(id);
    if ("gateway_synced" in result && !result.gateway_synced)
      unsynced.set(id, { title, taskId: result.task_id });
    if (result.task_id)
      receipts.set(id, { taskId: result.task_id, title, sync, pending: true });
  } catch (e) {
    problem.value = siteChangeError(e);
    if (editing.value || removing.value) {
      // Never replay a change against a newer revision without a fresh confirmation.
      editing.value = undefined;
      removing.value = undefined;
    }
  } finally {
    saving.value = false;
    reload();
  }
}
function changeGateway(gateway: HttpsGateway, sync: boolean) {
  if (!sync && !validGateway(config.value)) {
    problem.value = certError("INVALID_GATEWAY_CONFIG");
    return;
  }
  const id = gateway.device_id;
  void apply(
    id,
    (deviceNames.value.get(id) ?? id) +
      (sync ? " · 同步网关" : " · 修改网关端口"),
    () =>
      changeSite<GatewayResult>(
        gatewayPath(id) + (sync ? "/sync" : ""),
        sync ? "POST" : "PUT",
        { revision: gateway.revision, ...(!sync && config.value) },
      ),
    sync,
  );
}
function toggle(site: HttpsSite) {
  void apply(
    site.device_id,
    site.domain + (site.enabled ? " · 停用站点" : " · 启用站点"),
    () =>
      changeSite<SiteResult>(sitePath(site.id), "PUT", {
        revision: site.revision,
        enabled: !site.enabled,
      }),
  );
}
function remove(site: HttpsSite) {
  void apply(site.device_id, site.device_name + " · 删除 " + site.domain, () =>
    changeSite<DeleteResult>(sitePath(site.id), "DELETE", {
      revision: site.revision,
    }),
  );
}
</script>
<template>
  <section aria-label="HTTPS 站点">
    <form class="cert-toolbar" role="search" @submit.prevent="refresh">
      <input
        v-model="search"
        name="q"
        type="search"
        maxlength="256"
        aria-label="搜索域名、上游、证书或设备"
        placeholder="搜索域名、上游、证书或设备"
      />
      <select v-model="deviceId" name="device_id" aria-label="筛选设备">
        <option value="">全部设备</option>
        <option
          v-for="device in devices.filter(activeAgent)"
          :key="device.id"
          :value="device.id"
        >
          {{ device.name }}
        </option>
      </select>
      <button
        class="button secondary cert-spacer"
        type="submit"
        :disabled="loading"
      >
        <AppIcon name="refresh" :size="14" />刷新
      </button>
      <button
        class="button primary"
        type="button"
        v-if="certificates.some(canBindSite)"
        :disabled="saving || checking"
        @click="drawer = {}"
      >
        <AppIcon name="plus" :size="16" />一键绑定 HTTPS 站点
      </button>
    </form>
    <p v-if="certErrorMessage" role="alert" class="notice danger">
      无法读取可绑定证书。{{ certErrorMessage }}
      <button class="text-button" @click="checkCertificates()">重试</button>
    </p>
    <p v-else-if="checking" class="muted">正在检查可绑定的证书…</p>
    <div v-else-if="!certificates.some(canBindSite)" class="notice neutral">
      暂无可绑定的证书。先签发或上传业务证书，再选择设备和上游服务。
      <button class="button primary small" @click="emit('create', 'acme_dns')">
        DNS 签发
      </button>
      <button class="button secondary small" @click="emit('create', 'manual')">
        上传 PEM
      </button>
    </div>
    <p v-if="loadError || deviceError" role="alert" class="notice danger">
      {{ loadError || deviceError }}
    </p>
    <p v-if="problem && !editing" role="alert" class="notice danger">
      {{ problem }}
    </p>
    <p v-if="saving && !editing && !removing" class="notice" role="status">
      正在准备网关配置，等待设备回执…
    </p>
    <div
      v-for="[id, deletion] in unsynced"
      :key="id"
      class="notice warning"
      role="alert"
    >
      <strong>{{ deletion.title }}</strong>
      <p v-if="deletion.taskId">
        站点记录已删除，但网关任务未能投递，设备上的旧配置可能仍在服务。请先核对任务回执和设备状态，再点「立即同步」。
      </p>
      <p v-else>
        站点记录已删除，但设备当前离线，上线后请在网关卡片点「立即同步」以更新配置。设备上的旧配置可能仍在服务。
      </p>
    </div>
    <CertGatewayTask
      v-for="[id, receipt] in receipts"
      :key="receipt.taskId"
      :task-id="receipt.taskId"
      :title="receipt.title"
      @task="emit('task', $event)"
      @finished="finished(id, $event)"
    >
      <button type="button" class="text-button" @click="receipts.delete(id)">
        关闭提示
      </button>
    </CertGatewayTask>
    <section
      v-if="response?.gateways.length"
      class="cert-gateways"
      aria-label="设备共享网关"
    >
      <h3>设备共享网关</h3>
      <div class="cert-gateway-grid">
        <article
          v-for="gateway in response.gateways"
          :key="gateway.device_id"
          class="cert-target"
        >
          <header class="cert-line">
            <strong>{{
              deviceNames.get(gateway.device_id) ?? gateway.device_id
            }}</strong>
            <span class="cert-badge"
              >{{ gateway.site_count }} 个站点 · 版本
              {{ gateway.revision }}</span
            >
          </header>
          <div>
            监听 <span class="mono">{{ gatewayAddress(gateway) }}</span
            >（HTTP / HTTPS）
          </div>
          <div class="cert-meta">
            证书目录 <span class="mono">{{ gateway.certs_host_dir }}</span>
          </div>
          <p v-if="!gateway.stack_id" class="text-warning">
            托管栈缺失，请立即同步以重建网关。
          </p>
          <div class="cert-actions">
            <button
              class="text-button"
              :disabled="locked(gateway.device_id)"
              @click="openGateway(gateway)"
            >
              修改端口
            </button>
            <button
              class="text-button"
              :disabled="locked(gateway.device_id)"
              @click="changeGateway(gateway, true)"
            >
              立即同步
            </button>
          </div>
        </article>
      </div>
    </section>
    <div v-if="sites.length" class="table-scroll">
      <table class="cert-table" aria-label="HTTPS 站点列表">
        <thead>
          <tr>
            <th>站点域名 / 设备</th>
            <th>上游服务</th>
            <th>绑定证书</th>
            <th>证书分发</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="{ site, url: preview } in sites" :key="site.id">
            <td>
              <a
                v-if="preview"
                class="cert-site-preview"
                :href="preview"
                target="_blank"
                rel="noopener noreferrer"
                :title="'在新标签页打开 ' + preview"
                >{{ site.domain }}</a
              >
              <strong v-else>{{ site.domain }}</strong>
              <span class="cert-meta">{{ site.device_name }}</span>
            </td>
            <td class="mono">{{ site.upstream }}</td>
            <td>
              {{ site.cert_name }}
              <div class="cert-meta">
                <span class="cert-badge" :data-status="site.cert_status">{{
                  certificateLabels[site.cert_status]
                }}</span>
              </div>
            </td>
            <td>
              <span
                v-if="site.deployment_status"
                class="cert-badge"
                :data-status="site.deployment_status"
              >
                {{ deploymentLabels[site.deployment_status] }}
              </span>
              <span v-else class="text-warning">目标缺失，请同步网关</span>
            </td>
            <td>
              <span
                class="cert-badge"
                :data-status="site.enabled ? 'valid' : 'idle'"
                >{{ site.enabled ? "已启用" : "已停用" }}</span
              >
            </td>
            <td>
              <div class="cert-actions">
                <button
                  class="text-button"
                  :disabled="locked(site.device_id)"
                  @click="drawer = { row: site }"
                >
                  编辑
                </button>
                <button
                  class="text-button"
                  :disabled="locked(site.device_id)"
                  @click="toggle(site)"
                >
                  {{ site.enabled ? "停用" : "启用" }}
                </button>
                <button
                  class="text-button text-danger"
                  :disabled="locked(site.device_id)"
                  @click="
                    removing = site;
                    problem = '';
                  "
                >
                  删除
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else-if="!loadError" class="cert-empty" role="status">
      {{
        loading
          ? "正在读取 HTTPS 站点…"
          : query || deviceId
            ? "没有符合筛选条件的站点"
            : "暂无 HTTPS 站点。选择证书和设备，绑定域名并指定上游服务。"
      }}
    </p>
    <CertSiteDrawer
      v-if="drawer"
      v-bind="drawer"
      :user="user"
      @changed="reload"
      @close="drawer = undefined"
      @task="emit('task', $event)"
    />
    <AppOverlay
      v-if="editing"
      label="修改网关端口"
      variant="modal"
      size="sm"
      :dismissible="!saving"
      @close="closeModal"
    >
      <form class="cert-form" @submit.prevent="changeGateway(editing, false)">
        <h2>修改网关端口</h2>
        <p class="notice warning">
          将重新部署「{{
            deviceNames.get(editing.device_id) ?? editing.device_id
          }}」的共享网关，影响该设备上所有已启用的站点。
        </p>
        <fieldset :disabled="saving">
          <CertGatewayFields v-model="config" />
        </fieldset>
        <p v-if="problem" role="alert" class="notice danger">{{ problem }}</p>
        <div class="form-actions">
          <button
            type="button"
            class="button secondary"
            :disabled="saving"
            @click="closeModal"
          >
            取消
          </button>
          <button
            type="submit"
            class="button primary"
            :disabled="locked(editing.device_id)"
          >
            {{ saving ? "正在提交…" : "保存并部署" }}
          </button>
        </div>
      </form>
    </AppOverlay>
    <AppOverlay
      v-if="removing"
      label="删除 HTTPS 站点"
      variant="modal"
      size="sm"
      :dismissible="!saving"
      @close="closeModal"
    >
      <form class="cert-form" @submit.prevent="remove(removing)">
        <h2>删除 HTTPS 站点</h2>
        <p>
          确认删除「{{ removing.device_name }}」上的站点
          {{ removing.domain }}？将保留证书分发目标及设备文件。
        </p>
        <div class="form-actions">
          <button
            type="button"
            class="button secondary"
            :disabled="saving"
            @click="closeModal"
          >
            取消
          </button>
          <button
            type="submit"
            class="button danger-outline"
            :disabled="locked(removing.device_id)"
          >
            {{ saving ? "正在删除…" : "确认删除" }}
          </button>
        </div>
      </form>
    </AppOverlay>
  </section>
</template>
