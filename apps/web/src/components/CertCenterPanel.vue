<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch, watchEffect } from "vue";
import { api } from "../api/client";
import type { User } from "../api/types";
import {
  certificatesPath,
  certificatePath,
  certificateLabels,
  sourceLabels,
  deploymentLabels,
  certError,
  certTime,
  inProgress,
  triggerCertificate,
  useRetryClock,
  type CertificateDetail,
  type CertificateSummary,
} from "../cert-center";
import { canBindSite } from "../cert-https-sites";
import { useListResource } from "../composables/useListResource";
import AppTabs from "./ui/AppTabs.vue";
import AppIcon from "./ui/AppIcon.vue";
import AppOverlay from "./ui/AppOverlay.vue";
import CertValidity from "./CertValidity.vue";
import CertDetailDrawer from "./CertDetailDrawer.vue";
import CertFormDrawer from "./CertFormDrawer.vue";
import CertSiteDrawer from "./CertSiteDrawer.vue";
import CertSitesPanel from "./CertSitesPanel.vue";
import DnsProvidersPanel from "./DnsProvidersPanel.vue";

defineProps<{ user: User }>();
const emit = defineEmits<{ task: [id: string] }>();
const tab = ref("certificates");
const tabs = [
  { id: "certificates", label: "证书列表" },
  { id: "sites", label: "HTTPS 站点" },
  { id: "dns", label: "DNS 服务商" },
];
const search = ref("");
const query = ref("");
const status = ref("");
const source = ref("");
const url = computed(() => {
  const params = new URLSearchParams();
  if (query.value) params.set("q", query.value);
  if (status.value) params.set("status", status.value);
  if (source.value) params.set("source", source.value);
  return certificatesPath + (params.size ? "?" + params : "");
});
const { items, loading, error, load, reset } =
  useListResource<CertificateSummary>(() => url.value, "items", certError);
const coolingDown = useRetryClock(() => items.value);
const form = ref<{
  row?: CertificateSummary;
  source?: "manual" | "acme_dns";
}>();
const pendingSite = ref("");
function addForSite(source: "manual" | "acme_dns") {
  tab.value = "certificates";
  form.value = { source };
}
function finishSite(id: string) {
  if (pendingSite.value === id) bindSite(id);
}
const detail = ref<{ id: string; initial?: CertificateDetail }>();
const binding = ref("");
const removing = ref<CertificateSummary>();
const submitting = ref(false);
const problem = ref("");
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});

watch(search, (value, _, cleanup) => {
  const timer = window.setTimeout(() => {
    query.value = value.trim();
  }, 250);
  cleanup(() => window.clearTimeout(timer));
});
watch(
  [url, tab],
  () => {
    reset();
    problem.value = "";
    if (tab.value === "certificates") void load();
  },
  { immediate: true },
);
watchEffect((cleanup) => {
  if (
    !loading.value &&
    items.value.some((row) => inProgress(row) && row.id !== detail.value?.id)
  ) {
    const timer = window.setTimeout(load, 2000);
    cleanup(() => window.clearTimeout(timer));
  }
});

function refresh() {
  if (disposed || tab.value !== "certificates") return;
  problem.value = "";
  if (query.value !== search.value.trim()) query.value = search.value.trim();
  else void load();
}
function saved(row: CertificateDetail) {
  if (disposed || tab.value !== "certificates") return;
  const continueBinding = !!form.value?.source;
  form.value = undefined;
  if (continueBinding) pendingSite.value = row.id;
  if (continueBinding && canBindSite(row)) bindSite(row.id);
  else if (inProgress(row)) detail.value = { id: row.id, initial: row };
  refresh();
}
function bindSite(id: string) {
  detail.value = undefined;
  binding.value = id;
  pendingSite.value = "";
}
async function run(
  row: CertificateSummary,
  action: "issue" | "deploy" | "delete",
) {
  if (submitting.value || inProgress(row)) return;
  submitting.value = true;
  problem.value = "";
  try {
    if (action === "delete") {
      await api.request(certificatePath(row.id), {
        method: "DELETE",
        body: { v: 1, revision: row.revision },
      });
      removing.value = undefined;
      refresh();
    } else {
      const result = await triggerCertificate(row, action);
      saved(result.certificate);
    }
  } catch (e) {
    if (disposed || tab.value !== "certificates") return;
    problem.value = certError(e);
    void load();
  } finally {
    submitting.value = false;
  }
}
</script>
<template>
  <section class="panel cert-center" aria-label="证书中心">
    <AppTabs v-model="tab" label="证书中心" :items="tabs" />
    <DnsProvidersPanel v-if="tab === 'dns'" />
    <CertSitesPanel
      v-else-if="tab === 'sites'"
      @create="addForSite"
      :user="user"
      @task="emit('task', $event)"
    />
    <template v-else>
      <form class="cert-toolbar" role="search" @submit.prevent="refresh">
        <input
          v-model="search"
          name="q"
          type="search"
          maxlength="256"
          aria-label="搜索证书名称或域名"
          placeholder="搜索证书名称或域名"
        />
        <select v-model="status" name="status" aria-label="证书状态">
          <option value="">全部状态</option>
          <option
            v-for="(label, key) in certificateLabels"
            :key="key"
            :value="key"
          >
            {{ label }}
          </option>
        </select>
        <select v-model="source" name="source" aria-label="证书来源">
          <option value="">全部来源</option>
          <option v-for="(label, key) in sourceLabels" :key="key" :value="key">
            {{ label }}
          </option>
        </select>
        <button
          type="submit"
          class="button secondary cert-spacer"
          :disabled="loading"
        >
          <AppIcon name="refresh" :size="14" />刷新
        </button>
        <button
          type="button"
          class="button primary"
          :disabled="submitting"
          @click="form = {}"
        >
          <AppIcon name="plus" :size="16" />新增证书
        </button>
      </form>
      <p
        v-if="error || (problem && !removing)"
        role="alert"
        class="notice danger"
      >
        {{ error || problem }}
      </p>
      <div v-if="items.length" class="table-scroll">
        <table class="cert-table" aria-label="证书列表">
          <thead>
            <tr>
              <th>证书名称 / 域名</th>
              <th>来源</th>
              <th>状态与有效期</th>
              <th>设备分发</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in items" :key="row.id">
              <td>
                <strong>{{ row.name }}</strong>
                <span
                  v-for="domain in row.domains"
                  :key="domain"
                  class="cert-meta mono"
                  >{{ domain }}</span
                >
              </td>
              <td>
                <span class="cert-badge">{{ sourceLabels[row.source] }}</span>
              </td>
              <td>
                <CertValidity :row="row" />
                <span v-if="row.last_error" class="cert-meta text-danger">{{
                  certError(row.last_error)
                }}</span>
                <span v-if="coolingDown(row)" class="cert-meta"
                  >{{ certTime(row.retry_allowed_at) }} 后可重试</span
                >
              </td>
              <td>
                <span>{{ row.deployment_count }} 个目标</span>
                <div v-if="row.deployment_count" class="cert-meta">
                  <span
                    class="cert-badge"
                    :data-status="row.deployment_status"
                    >{{ deploymentLabels[row.deployment_status] }}</span
                  >
                </div>
              </td>
              <td>
                <div class="cert-actions">
                  <button
                    v-if="canBindSite(row)"
                    class="text-button cert-bind-action"
                    :disabled="submitting"
                    @click="bindSite(row.id)"
                  >
                    <AppIcon name="lock" :size="14" />一键绑定 HTTPS 站点
                  </button>
                  <button
                    class="text-button"
                    :disabled="submitting"
                    @click="detail = { id: row.id }"
                  >
                    详情与分发
                  </button>
                  <button
                    v-if="row.source === 'acme_dns'"
                    class="text-button"
                    :disabled="
                      submitting || inProgress(row) || coolingDown(row)
                    "
                    @click="run(row, 'issue')"
                  >
                    {{ row.fingerprint ? "立即续签" : "立即签发" }}
                  </button>
                  <button
                    class="text-button"
                    :disabled="
                      submitting ||
                      inProgress(row) ||
                      !row.fingerprint ||
                      !row.deployment_count
                    "
                    @click="run(row, 'deploy')"
                  >
                    全部分发
                  </button>
                  <button
                    class="text-button"
                    :disabled="submitting || inProgress(row)"
                    @click="form = { row }"
                  >
                    编辑
                  </button>
                  <button
                    class="text-button text-danger"
                    :disabled="submitting || inProgress(row)"
                    @click="
                      removing = row;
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
      <p v-else-if="!error" class="cert-empty" role="status">
        {{
          loading
            ? "正在读取证书…"
            : url !== certificatesPath
              ? "没有符合筛选条件的证书"
              : "暂无业务证书。可通过 DNS-01 申请或上传 PEM 证书。"
        }}
      </p>
      <CertFormDrawer
        v-if="form"
        :row="form.row"
        :initial-source="form.source"
        @saved="saved"
        @close="
          if (form?.source) tab = 'sites';
          form = undefined;
        "
      />
      <CertDetailDrawer
        v-if="detail"
        :key="detail.id"
        v-bind="detail"
        :user="user"
        @bind="bindSite"
        @ready="finishSite"
        @changed="load"
        @close="
          detail = undefined;
          pendingSite = '';
        "
        @task="emit('task', $event)"
      />
      <CertSiteDrawer
        v-if="binding"
        :cert-id="binding"
        :user="user"
        @changed="load"
        @close="binding = ''"
        @task="emit('task', $event)"
      />
      <AppOverlay
        v-if="removing"
        label="删除证书"
        variant="modal"
        size="sm"
        :dismissible="!submitting"
        @close="removing = undefined"
      >
        <form class="cert-form" @submit.prevent="run(removing, 'delete')">
          <h2>删除证书</h2>
          <p>
            确认删除「{{
              removing.name
            }}」及其全部分发配置？已分发到设备的文件会保留。
          </p>
          <p v-if="problem" class="notice danger" role="alert">{{ problem }}</p>
          <div class="form-actions">
            <button
              type="button"
              class="button secondary"
              :disabled="submitting"
              @click="removing = undefined"
            >
              取消
            </button>
            <button
              type="submit"
              class="button danger-outline"
              :disabled="submitting"
            >
              确认删除
            </button>
          </div>
        </form>
      </AppOverlay>
    </template>
  </section>
</template>
<style src="../styles/cert-center.css"></style>
