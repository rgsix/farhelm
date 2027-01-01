<script setup lang="ts">
import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
  watchEffect,
} from "vue";
import { api, ApiError } from "../api/client";
import type { Device, User } from "../api/types";
import {
  certError,
  certificatePath,
  certTime,
  deploymentLabels,
  deploymentPath,
  inProgress,
  reloadLabels,
  sourceLabels,
  triggerCertificate,
  useRetryClock,
  type CertificateDetail,
  type CertificateResponse,
  type Deployment,
} from "../cert-center";
import { deploymentRoots } from "../cert-deployment";
import { activeAgent, canBindSite } from "../cert-https-sites";
import { copyText } from "../clipboard";
import { useListResource } from "../composables/useListResource";
import { join, type Folder } from "../files";
import { actionLabels } from "../services";
import AppOverlay from "./ui/AppOverlay.vue";
import AppIcon from "./ui/AppIcon.vue";
import CertDeploymentForm from "./CertDeploymentForm.vue";
import CertValidity from "./CertValidity.vue";

const props = defineProps<{
  id: string;
  initial?: CertificateDetail;
  user: User;
}>();
const emit = defineEmits<{
  changed: [];
  ready: [id: string];
  close: [];
  task: [id: string];
  bind: [id: string];
}>();
const cert = shallowRef(props.initial);
const coolingDown = useRetryClock(() => (cert.value ? [cert.value] : []));
const form = ref<{ row?: Deployment }>();
const removing = ref<Deployment>();
const saving = ref(false);
const loading = ref(false);
const problem = ref("");
const loadError = ref("");
const copyMessage = ref("");
const busy = computed(
  () =>
    !!cert.value &&
    (inProgress(cert.value) ||
      cert.value.deployments.some(
        (target) => target.last_status === "deploying",
      )),
);
const locked = computed(
  () =>
    saving.value ||
    loading.value ||
    busy.value ||
    !!form.value ||
    !!removing.value,
);
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});

async function load() {
  if (loading.value || disposed) return;
  loading.value = true;
  const wasBusy = busy.value;
  try {
    const result = await api.request<CertificateResponse>(
      certificatePath(props.id),
    );
    if (disposed) return;
    cert.value = result.certificate;
    loadError.value = "";
    if (wasBusy && !busy.value) emit("changed");
    if (canBindSite(result.certificate)) emit("ready", result.certificate.id);
  } catch (e) {
    if (disposed) return;
    loadError.value = certError(e);
    if (e instanceof ApiError && [403, 404].includes(e.status)) {
      cert.value = undefined;
      emit("changed");
    }
  } finally {
    loading.value = false;
  }
}
watchEffect((cleanup) => {
  if (busy.value && !loading.value && !saving.value) {
    const timer = window.setTimeout(load, 2000);
    cleanup(() => window.clearTimeout(timer));
  }
});
const {
  items: devices,
  error: deviceError,
  load: loadDevices,
} = useListResource<Device>("/devices", "devices", certError);
onMounted(() => {
  if (!props.initial) void load();
  void loadDevices();
});
const agents = computed(() => devices.value.filter(activeAgent));
const deviceIndex = computed(
  () => new Map(devices.value.map((d) => [d.id, d])),
);
const rootPaths = ref(new Map<string, string>());
function rememberPaths(roots: Folder[]) {
  for (const root of roots) rootPaths.value.set(root.id, root.path);
}
// Existing targets only contain IDs. Resolve each device once, outside the polling loop.
const resolved = new Set<string>();
watch([cert, deviceIndex], ([row, index]) => {
  for (const target of row?.deployments ?? []) {
    const device = index.get(target.device_id);
    if (
      !device ||
      resolved.has(device.id) ||
      device.revoked_at != null ||
      device.connection_kind !== "agent"
    )
      continue;
    resolved.add(device.id);
    if (!rootPaths.value.has(target.root_id))
      void deploymentRoots(device, props.user)
        .then((result) => rememberPaths(result.roots))
        .catch(() => {
          /* Keep the root ID visible when the device is unavailable. */
        });
  }
});
function directory(row: Deployment) {
  const root = rootPaths.value.get(row.root_id);
  return join(root ?? "根目录 " + row.root_id, row.target_dir);
}
function changed() {
  form.value = undefined;
  emit("changed");
  void load();
}
async function run(action: "issue" | "deploy" | "delete", target?: Deployment) {
  if (!cert.value || busy.value || saving.value) return;
  saving.value = true;
  problem.value = "";
  try {
    if (action === "delete" && target) {
      await api.request(deploymentPath(props.id, target.id), {
        method: "DELETE",
        body: { v: 1, revision: target.revision },
      });
      removing.value = undefined;
      changed();
    } else if (action !== "delete") {
      const result = await triggerCertificate(cert.value, action, target);
      if (disposed) return;
      cert.value = result.certificate;
      emit("changed");
    }
  } catch (e) {
    problem.value = certError(e);
    removing.value = undefined;
    await load();
  } finally {
    saving.value = false;
  }
}
watch(
  () => cert.value?.cert_pem,
  () => {
    copyMessage.value = "";
  },
);
async function copyChain() {
  if (!cert.value?.cert_pem) return;
  try {
    await copyText(cert.value.cert_pem);
    copyMessage.value = "已复制公开证书链";
  } catch {
    copyMessage.value = "复制失败，请手动选择并复制。";
  }
}
</script>
<template>
  <AppOverlay
    size="lg"
    label="证书详情与分发"
    :dismissible="!saving"
    @close="emit('close')"
  >
    <section class="cert-form">
      <header class="cert-line">
        <h2>{{ cert?.name ?? "证书详情与分发" }}</h2>
        <div class="cert-actions">
          <button
            v-if="cert && canBindSite(cert)"
            class="button primary small"
            :disabled="locked"
            @click="emit('bind', cert.id)"
          >
            <AppIcon name="lock" :size="14" />一键绑定 HTTPS 站点
          </button>
          <button
            class="icon-button"
            aria-label="刷新详情"
            :disabled="loading || saving || !!form || !!removing"
            @click="
              problem = '';
              load();
              loadDevices();
            "
          >
            <AppIcon name="refresh" />
          </button>
          <button
            class="icon-button"
            aria-label="关闭"
            :disabled="saving"
            @click="emit('close')"
          >
            <AppIcon name="close" />
          </button>
        </div>
      </header>
      <p v-if="loadError || problem" role="alert" class="notice danger">
        {{ problem || loadError }}
      </p>
      <p v-if="!cert && loading" role="status">正在读取证书详情…</p>
      <template v-if="cert">
        <div class="cert-line">
          <div class="cert-actions" aria-live="polite">
            <CertValidity :row="cert" />
            <span class="muted">{{ sourceLabels[cert.source] }}</span>
          </div>
          <div class="cert-actions">
            <button
              v-if="cert.source === 'acme_dns'"
              class="button secondary small"
              :disabled="locked || coolingDown(cert)"
              @click="run('issue')"
            >
              {{ cert.cert_pem ? "立即续签" : "立即签发" }}
            </button>
            <button
              v-if="cert.cert_pem"
              class="button primary small"
              :disabled="locked || !cert.deployments.length"
              @click="run('deploy')"
            >
              全部分发到设备
            </button>
          </div>
        </div>
        <p
          v-if="cert.last_error || coolingDown(cert)"
          class="notice warning"
          role="status"
        >
          <span v-if="cert.last_error">{{ certError(cert.last_error) }}</span>
          <span v-if="coolingDown(cert)">
            {{ certTime(cert.retry_allowed_at) }} 后可重试。</span
          >
        </p>
        <dl class="cert-facts">
          <div class="cert-wide">
            <dt>域名</dt>
            <dd class="mono">{{ cert.domains.join("、") }}</dd>
          </div>
          <div>
            <dt>颁发者</dt>
            <dd>{{ cert.issuer || "—" }}</dd>
          </div>
          <div>
            <dt>主题</dt>
            <dd>{{ cert.subject || "—" }}</dd>
          </div>
          <div class="cert-wide">
            <dt>SHA-256 指纹</dt>
            <dd class="mono">{{ cert.fingerprint || "—" }}</dd>
          </div>
          <div>
            <dt>生效时间</dt>
            <dd>{{ certTime(cert.valid_from) }}</dd>
          </div>
          <div>
            <dt>到期时间</dt>
            <dd>{{ certTime(cert.expires_at) }}</dd>
          </div>
          <template v-if="cert.source === 'acme_dns'">
            <div>
              <dt>上次签发尝试</dt>
              <dd>{{ certTime(cert.last_attempt_at) }}</dd>
            </div>
            <div>
              <dt>下次重试或续签</dt>
              <dd>
                {{
                  cert.auto_renew
                    ? certTime(cert.next_attempt_at)
                    : "自动续签已关闭"
                }}
              </dd>
            </div>
          </template>
        </dl>
        <details v-if="cert.cert_pem" class="cert-chain">
          <summary>公开证书链 PEM</summary>
          <pre>{{ cert.cert_pem }}</pre>
          <div class="cert-actions">
            <button class="text-button" @click="copyChain">
              <AppIcon name="copy" :size="14" />复制证书链
            </button>
            <span role="status">{{ copyMessage }}</span>
          </div>
        </details>
        <div class="cert-line">
          <h3>设备分发目标（{{ cert.deployments.length }}）</h3>
          <button
            class="button secondary small"
            :disabled="locked"
            @click="form = {}"
          >
            <AppIcon name="plus" :size="14" />新增分发目标
          </button>
        </div>
        <p v-if="deviceError" class="notice danger" role="alert">
          读取设备失败，{{ deviceError }}
        </p>
        <p v-if="cert.deployments.length" class="muted">
          全部分发包含已关闭自动分发的目标。配置了重载时，请通过关联任务核对最终结果。
        </p>
        <CertDeploymentForm
          v-if="form"
          :key="form.row?.id"
          :cert-id="id"
          :row="form.row"
          :devices="agents"
          :user="user"
          @saving="saving = $event"
          @roots="rememberPaths"
          @saved="changed"
          @close="form = undefined"
        />
        <p v-else-if="!cert.deployments.length" class="cert-empty">
          暂无分发目标，请添加接入 Agent 的设备。
        </p>
        <article
          v-for="target in cert.deployments"
          :key="target.id"
          class="cert-target"
        >
          <div class="cert-line">
            <div class="cert-actions">
              <strong>{{
                deviceIndex.get(target.device_id)?.name ?? target.device_id
              }}</strong>
              <span class="cert-badge" :data-status="target.last_status">{{
                deploymentLabels[target.last_status]
              }}</span>
              <span class="cert-meta">{{
                target.auto_deploy ? "自动分发" : "手动分发"
              }}</span>
            </div>
            <div class="cert-actions">
              <button
                class="text-button"
                :disabled="locked || !cert.cert_pem"
                @click="run('deploy', target)"
              >
                立即同步
              </button>
              <button
                class="text-button"
                :disabled="locked"
                @click="form = { row: target }"
              >
                编辑
              </button>
              <button
                class="text-button text-danger"
                :disabled="locked"
                @click="removing = target"
              >
                删除
              </button>
            </div>
          </div>
          <div class="cert-paths mono">
            <div>{{ join(directory(target), target.cert_filename) }}</div>
            <div>{{ join(directory(target), target.key_filename) }}</div>
          </div>
          <p>
            {{ reloadLabels[target.reload_kind]
            }}<template v-if="target.reload_action">
              · {{ target.reload_target }} ·
              {{ actionLabels[target.reload_action] }}</template
            >
          </p>
          <p class="cert-meta">
            上次分发 {{ certTime(target.last_deployed_at) }}
          </p>
          <p v-if="target.last_task_id">
            关联任务
            <button
              class="text-button mono"
              @click="emit('task', target.last_task_id)"
            >
              {{ target.last_task_id }}
            </button>
          </p>
          <p
            v-if="target.last_error"
            class="notice"
            :class="target.last_status === 'partial' ? 'warning' : 'danger'"
            role="status"
          >
            {{ certError(target.last_error) }}
          </p>
          <div
            v-if="removing?.id === target.id"
            class="notice warning cert-actions"
          >
            移除分发配置后将保留设备上的文件。
            <button
              class="text-button"
              :disabled="saving"
              @click="removing = undefined"
            >
              取消
            </button>
            <button
              class="text-button text-danger"
              :disabled="saving"
              @click="run('delete', removing)"
            >
              确认删除
            </button>
          </div>
        </article>
      </template>
    </section>
  </AppOverlay>
</template>
