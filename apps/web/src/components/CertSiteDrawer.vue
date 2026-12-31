<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, watch } from "vue";
import type { Device, User } from "../api/types";
import { join } from "../files";
import {
  defaultCertDir,
  subdirError,
  useCertRoots,
  validCertSubdir,
} from "../cert-deployment";
import {
  certError,
  certificatesPath,
  certificateLabels,
  type CertificateSummary,
} from "../cert-center";
import {
  activeAgent,
  canBindSite,
  changeSite,
  firstGatewayOptions,
  gatewayAddress,
  gatewayConfig,
  publishedPorts,
  siteChangeError,
  sitePath,
  sitesPath,
  validGateway,
  validSiteDomain,
  validSiteUpstream,
  type HttpsGateway,
  type HttpsSite,
  type SiteResult,
} from "../cert-https-sites";
import { useListResource } from "../composables/useListResource";
import AppIcon from "./ui/AppIcon.vue";
import AppOverlay from "./ui/AppOverlay.vue";
import CertGatewayFields from "./CertGatewayFields.vue";
import CertGatewayTask from "./CertGatewayTask.vue";
import CertRootPicker from "./CertRootPicker.vue";

const props = defineProps<{ user: User; certId?: string; row?: HttpsSite }>();
const emit = defineEmits<{ close: []; changed: []; task: [id: string] }>();
const row = props.row;
const title = row ? "编辑 HTTPS 站点" : "一键绑定 HTTPS 站点";
const certId = ref(row?.cert_id ?? props.certId ?? "");
const deviceId = ref(row?.device_id ?? "");
const domain = ref(row?.domain ?? "");
const upstream = ref(row?.upstream ?? "");
const subdir = ref("");
const config = ref(gatewayConfig());
const saving = ref(false);
const authorizing = ref(false);
const busy = computed(() => saving.value || authorizing.value);
const error = ref("");
const result = shallowRef<SiteResult>();

const {
  items: certificates,
  load: loadCerts,
  error: certLoadError,
  loading: loadingCerts,
} = useListResource<CertificateSummary>(certificatesPath, "items", certError);
const {
  items: devices,
  load: loadDevices,
  error: deviceError,
  loading: loadingDevices,
} = useListResource<Device>("/devices", "devices", certError);
const agents = computed(() => devices.value.filter(activeAgent));
const device = computed(() =>
  agents.value.find((d) => d.id === deviceId.value),
);
const cert = computed(() =>
  certificates.value.find((c) => c.id === certId.value),
);
const wildcard = computed(() =>
  cert.value?.domains.find((d) => d.startsWith("*.")),
);
function loadChoices() {
  void loadCerts();
  void loadDevices();
}
onMounted(loadChoices);
watch(cert, (current) => {
  if (row || !current || domain.value) return;
  const exact = current.domains.filter((d) => !d.startsWith("*."));
  if (exact.length === 1) domain.value = exact[0];
});

const {
  items: gateways,
  reset,
  load: loadGateway,
  loading: loadingGateway,
  error: gatewayError,
  updatedAt,
} = useListResource<HttpsGateway>(
  () => sitesPath + "?device_id=" + encodeURIComponent(deviceId.value),
  "gateways",
  certError,
);
const gateway = computed(() =>
  gateways.value.find((g) => g.device_id === deviceId.value),
);
const gatewayKnown = computed(
  () => updatedAt.value != null && !loadingGateway.value && !gatewayError.value,
);
const picker = useCertRoots(
  () =>
    !row &&
    gatewayKnown.value &&
    !gateway.value &&
    device.value?.control_online !== false
      ? device.value
      : undefined,
  props.user,
  { gateway: true },
);
const defaultSubdir = computed(() =>
  picker.root?.builtin ? defaultCertDir("farhelm-gateway") : "farhelm-gateway",
);
const gatewayOptions = computed(() =>
  firstGatewayOptions(picker.root, subdir.value, config.value),
);
const ports = shallowRef<Awaited<ReturnType<typeof publishedPorts>>>();
const loadingPorts = ref(false);
const portsError = ref("");
let portRequest = 0;
watch(
  deviceId,
  (id) => {
    reset();
    subdir.value = "";
    config.value = gatewayConfig();
    error.value = "";
    portRequest++;
    ports.value = undefined;
    loadingPorts.value = false;
    portsError.value = "";
    if (id) void loadGateway();
  },
  { immediate: true, flush: "sync" },
);

async function readPorts() {
  const request = ++portRequest;
  loadingPorts.value = true;
  portsError.value = "";
  try {
    const choices = await publishedPorts(deviceId.value);
    if (request === portRequest) ports.value = choices;
  } catch {
    if (request === portRequest)
      portsError.value = "无法读取容器端口，请手动填写上游服务。";
  } finally {
    if (request === portRequest) loadingPorts.value = false;
  }
}

const ready = computed(
  () =>
    cert.value &&
    canBindSite(cert.value) &&
    device.value &&
    device.value.control_online !== false &&
    domain.value &&
    upstream.value &&
    gatewayKnown.value &&
    (gateway.value || (!row && picker.root)),
);
async function submit() {
  if (!ready.value || busy.value || result.value) return;
  const host = domain.value.toLowerCase();
  if (!validSiteDomain(host)) {
    error.value = certError("INVALID_SITE_DOMAIN");
    return;
  }
  const pattern = "*" + host.slice(host.indexOf("."));
  if (!cert.value?.domains.some((d) => d === host || d === pattern)) {
    error.value = certError("CERT_DOMAIN_MISMATCH");
    return;
  }
  if (!validSiteUpstream(upstream.value)) {
    error.value = certError("INVALID_SITE_UPSTREAM");
    return;
  }
  if (!gateway.value && !validGateway(config.value)) {
    error.value = certError("INVALID_GATEWAY_CONFIG");
    return;
  }
  if (!gateway.value && !validCertSubdir(subdir.value)) {
    error.value = subdirError;
    return;
  }
  const fields = {
    cert_id: certId.value,
    domain: host,
    upstream: upstream.value,
  };
  saving.value = true;
  error.value = "";
  try {
    result.value = row
      ? await changeSite<SiteResult>(sitePath(row.id), "PUT", {
          revision: row.revision,
          ...fields,
        })
      : await changeSite<SiteResult>(sitesPath, "POST", {
          ...fields,
          device_id: deviceId.value,
          ...(!gateway.value &&
            gatewayOptions.value && { gateway: gatewayOptions.value }),
        });
    emit("changed");
  } catch (e) {
    error.value = siteChangeError(e);
  } finally {
    saving.value = false;
  }
}
</script>
<template>
  <AppOverlay :label="title" :dismissible="!busy" @close="emit('close')">
    <section class="cert-form">
      <header class="cert-line">
        <h2>{{ title }}</h2>
        <button
          class="icon-button"
          aria-label="关闭"
          :disabled="busy"
          @click="emit('close')"
        >
          <AppIcon name="close" />
        </button>
      </header>
      <template v-if="result">
        <dl class="cert-facts">
          <div>
            <dt>站点域名</dt>
            <dd>{{ result.site.domain }}</dd>
          </div>
          <div>
            <dt>目标设备</dt>
            <dd>{{ result.site.device_name }}</dd>
          </div>
          <div>
            <dt>上游服务</dt>
            <dd class="mono">{{ result.site.upstream }}</dd>
          </div>
          <div>
            <dt>共享网关</dt>
            <dd class="mono">{{ gatewayAddress(result.gateway) }}</dd>
          </div>
        </dl>
        <CertGatewayTask
          :task-id="result.task_id"
          :title="result.site.domain"
          files-ready
          @task="emit('task', $event)"
          @finished="emit('changed')"
        />
        <div class="form-actions">
          <button class="button secondary" @click="emit('close')">关闭</button>
        </div>
      </template>
      <form v-else class="cert-fields" @submit.prevent="submit">
        <fieldset class="cert-fields" :disabled="busy">
          <div
            v-if="certLoadError || deviceError"
            class="notice danger cert-actions"
            role="alert"
          >
            {{ certLoadError || deviceError }}
            <button type="button" class="text-button" @click="loadChoices">
              重新读取
            </button>
          </div>
          <div>
            <label
              >证书
              <select v-model="certId" name="cert_id" required>
                <option value="" disabled>
                  {{ loadingCerts ? "正在读取证书…" : "请选择证书" }}
                </option>
                <option
                  v-for="item in certificates"
                  :key="item.id"
                  :value="item.id"
                  :disabled="!canBindSite(item)"
                >
                  {{ item.name }} · {{ certificateLabels[item.status]
                  }}{{ !canBindSite(item) ? "（暂不可用）" : "" }}
                </option>
              </select>
            </label>
            <p v-if="cert" class="field-hint">
              覆盖域名 {{ cert.domains.join("、") }}
            </p>
            <p
              v-if="
                !loadingCerts &&
                !certLoadError &&
                !certificates.some(canBindSite)
              "
              class="field-hint"
            >
              暂无可用证书，请先在证书列表签发或导入有效证书。
            </p>
          </div>
          <div>
            <label
              >目标设备
              <select
                v-model="deviceId"
                name="device_id"
                :disabled="!!row"
                required
              >
                <option value="" disabled>
                  {{
                    loadingDevices
                      ? "正在读取设备…"
                      : agents.length
                        ? "请选择 Agent 设备"
                        : "暂无可用的 Agent 设备"
                  }}
                </option>
                <option v-for="item in agents" :key="item.id" :value="item.id">
                  {{ item.name
                  }}{{ item.control_online === false ? "（离线）" : "" }}
                </option>
              </select>
            </label>
            <div
              v-if="device?.control_online === false"
              class="notice warning cert-actions"
            >
              Agent 离线，请等待上线后部署。
              <button type="button" class="text-button" @click="loadDevices">
                刷新设备
              </button>
            </div>
          </div>
          <p v-if="loadingGateway" role="status">正在检查设备网关…</p>
          <div
            v-else-if="gatewayError"
            class="notice danger cert-actions"
            role="alert"
          >
            {{ gatewayError }}
            <button type="button" class="text-button" @click="loadGateway">
              重新读取网关
            </button>
          </div>
          <template v-else-if="device && gatewayKnown">
            <div v-if="gateway" class="notice cert-gateway-info">
              将复用该设备已配置的共享网关，多个域名共用端口不冲突。
              <div>
                监听 <span class="mono">{{ gatewayAddress(gateway) }}</span>
              </div>
              <div>
                证书目录 <span class="mono">{{ gateway.certs_host_dir }}</span>
              </div>
            </div>
            <p v-else-if="row" class="notice danger" role="alert">
              {{ certError("GATEWAY_NOT_FOUND") }}
            </p>
            <div
              v-else-if="device.control_online !== false"
              class="cert-target"
            >
              <h3>首次配置共享网关</h3>
              <p
                v-if="picker.builtin && picker.root && validCertSubdir(subdir)"
                class="notice cert-gateway-info"
              >
                将自动写入{{ gatewayOptions ? "证书目录" : "默认证书目录" }}
                <bdi class="mono">{{
                  join(picker.root.path, subdir || defaultSubdir)
                }}</bdi>
                并部署共享网关（{{ gatewayOptions ? "监听" : "默认" }}
                <span class="mono">{{ gatewayAddress(config) }}</span
                >）。
              </p>
              <CertRootPicker
                v-if="!picker.builtin"
                :picker="picker"
                @saving="authorizing = $event"
              />
              <details class="cert-chain cert-gateway-options">
                <summary>高级设置 · 证书目录与监听端口</summary>
                <div class="cert-fields">
                  <CertRootPicker
                    v-if="picker.builtin"
                    :picker="picker"
                    @saving="authorizing = $event"
                  />
                  <label>
                    证书相对子目录
                    <input
                      v-model.trim="subdir"
                      name="certs_subdir"
                      maxlength="2048"
                      :placeholder="defaultSubdir"
                    />
                    <span class="field-hint"
                      >留空使用默认子目录
                      <bdi class="mono">{{ defaultSubdir }}</bdi
                      >。</span
                    >
                  </label>
                  <CertGatewayFields v-model="config" />
                </div>
              </details>
            </div>
          </template>
          <div>
            <label
              >站点域名
              <input
                v-model.trim="domain"
                name="domain"
                required
                maxlength="253"
                placeholder="app.example.com"
                autocomplete="off"
              />
            </label>
            <p v-if="wildcard" class="field-hint">
              {{ wildcard }} 仅覆盖一层子域名，请填写具体域名，例如 app{{
                wildcard.slice(1)
              }}。
            </p>
            <p class="field-hint">
              请将域名解析到目标设备，确保网关监听端口可访问。
            </p>
          </div>
          <div>
            <label
              >上游服务
              <input
                v-model="upstream"
                name="upstream"
                required
                maxlength="267"
                placeholder="8080、host:port 或 http://host:port"
                autocomplete="off"
              />
            </label>
            <p class="field-hint">
              只填端口将自动转成 host.docker.internal:{{
                /^\d+$/.test(upstream) ? upstream : "8080"
              }}。localhost 和 127.0.0.1 也会映射到宿主机。IPv6 地址需加方括号。
              请确认网关容器能访问上游服务。
            </p>
            <div
              v-if="device && device.control_online !== false"
              class="cert-port-choices"
            >
              <button
                type="button"
                class="text-button"
                :disabled="loadingPorts"
                @click="readPorts"
              >
                {{ loadingPorts ? "正在读取容器…" : "从 Docker 容器选择端口" }}
              </button>
              <p v-if="portsError" class="field-hint" role="status">
                {{ portsError }}
              </p>
              <p v-else-if="ports && !ports.length" class="field-hint">
                运行中的容器没有已发布的 TCP 端口。
              </p>
              <div v-else-if="ports" class="cert-actions">
                <button
                  v-for="item in ports"
                  :key="item.port"
                  type="button"
                  class="button secondary small"
                  @click="upstream = item.port"
                >
                  {{ item.name }} · {{ item.port }}
                </button>
              </div>
            </div>
          </div>
        </fieldset>
        <p v-if="saving" role="status" class="notice">
          正在写入证书，等待设备回执…
        </p>
        <p v-if="error" class="notice danger" role="alert">{{ error }}</p>
        <div class="form-actions">
          <button
            type="button"
            class="button secondary"
            :disabled="busy"
            @click="emit('close')"
          >
            取消
          </button>
          <button
            type="submit"
            class="button primary"
            :disabled="busy || !ready"
          >
            {{ row ? "保存并部署" : "一键部署" }}
          </button>
        </div>
      </form>
    </section>
  </AppOverlay>
</template>
