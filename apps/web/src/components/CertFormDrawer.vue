<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { api } from "../api/client";
import {
  certError,
  certificatePath,
  certificatesPath,
  providersPath,
  providerLabels,
  sourceLabels,
  type CertificateDetail,
  type CertificateSummary,
  type CertificateSource,
  type CertificateResponse,
  type DnsProvider,
} from "../cert-center";
import { useListResource } from "../composables/useListResource";
import AppOverlay from "./ui/AppOverlay.vue";
import AppIcon from "./ui/AppIcon.vue";
import DnsProviderDialog from "./DnsProviderDialog.vue";

const { row, initialSource } = defineProps<{
  row?: CertificateSummary;
  initialSource?: CertificateSource;
}>();
const emit = defineEmits<{
  close: [];
  saved: [certificate: CertificateDetail];
}>();
const title = row ? "编辑证书" : "新增证书";
const name = ref(row?.name ?? "");
const source = ref<CertificateSource>(
  row?.source ?? initialSource ?? "acme_dns",
);
const domains = ref(row?.domains.join("\n") ?? "");
const provider = ref(row?.dns_provider_id ?? "");
const email = ref(row?.acme_email ?? "");
const days = ref(row?.renew_before_days ?? 30);
const autoRenew = ref(row?.auto_renew ?? true);
const issueNow = ref(true);
const addingProvider = ref(false);
const {
  items: providers,
  load,
  loading,
  error: providerError,
} = useListResource<DnsProvider>(providersPath, "items", certError);
const saving = ref(false);
const error = ref("");

function providerCreated(created: DnsProvider) {
  providers.value = [...providers.value, created];
  provider.value = created.id;
  addingProvider.value = false;
}
const pemFields = { cert_pem: "证书链", key_pem: "私钥" };
type PemField = keyof typeof pemFields;
const pem = reactive({ cert_pem: "", key_pem: "" });
const readers = new Map<PemField, FileReader>();
const reading = reactive(new Set<PemField>());
const pending = computed(() => saving.value || reading.size > 0);
function clearPem() {
  for (const reader of readers.values()) reader.abort();
  readers.clear();
  reading.clear();
  pem.cert_pem = pem.key_pem = "";
}
onBeforeUnmount(clearPem);

watch(
  source,
  (value) => {
    error.value = "";
    if (value === "acme_dns") {
      clearPem();
      void load();
    }
  },
  { immediate: true },
);

function readPem(event: Event, key: PemField) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  pem[key] = "";
  error.value = "";
  if (file.size > 256 * 1024) {
    error.value = pemFields[key] + "文件不能超过 256 KiB。";
    return;
  }
  const reader = new FileReader();
  readers.set(key, reader);
  reading.add(key);
  reader.onload = () => {
    pem[key] = String(reader.result);
  };
  reader.onerror = () => {
    error.value = pemFields[key] + "读取失败，请重选文件或直接粘贴。";
  };
  reader.onloadend = () => {
    reading.delete(key);
    readers.delete(key);
  };
  reader.readAsText(file);
}

async function save() {
  if (pending.value) return;
  const manual = source.value === "manual";
  const replace = !row || !!pem.cert_pem.trim() || !!pem.key_pem.trim();
  if (manual && replace && (!pem.cert_pem.trim() || !pem.key_pem.trim())) {
    error.value = "请成对填写证书链和私钥。";
    return;
  }
  const names = domains.value
    .split(/[,，\r\n]+/)
    .map((value) => value.trim())
    .filter(Boolean);
  if (
    !manual &&
    (!names.length ||
      names.length > 32 ||
      new Set(names.map((n) => n.toLowerCase())).size !== names.length)
  ) {
    error.value = certError("INVALID_CERT_DOMAINS");
    return;
  }
  if (!manual && !provider.value) {
    error.value = "请选择 DNS 服务商。";
    return;
  }
  error.value = "";
  saving.value = true;
  try {
    const body = {
      v: 1,
      name: name.value,
      renew_before_days: days.value,
      ...(row ? { revision: row.revision } : { source: source.value }),
      ...(manual
        ? replace
          ? { ...pem }
          : {}
        : {
            dns_provider_id: provider.value,
            acme_email: email.value,
            auto_renew: autoRenew.value,
            ...(!row && { domains: names, issue_now: issueNow.value }),
          }),
    };
    pem.key_pem = "";
    const result = await api.request<CertificateResponse>(
      row ? certificatePath(row.id) : certificatesPath,
      {
        method: row ? "PUT" : "POST",
        body,
      },
    );
    emit("saved", result.certificate);
  } catch (e) {
    error.value = certError(e);
  } finally {
    saving.value = false;
  }
}
</script>
<template>
  <DnsProviderDialog
    v-if="addingProvider"
    @saved="providerCreated"
    @close="addingProvider = false"
  />
  <AppOverlay
    v-else
    :label="title"
    :dismissible="!saving"
    @close="emit('close')"
  >
    <form class="cert-form" @submit.prevent="save">
      <header class="cert-line">
        <h2>{{ title }}</h2>
        <button
          type="button"
          class="icon-button"
          aria-label="关闭"
          :disabled="saving"
          @click="emit('close')"
        >
          <AppIcon name="close" />
        </button>
      </header>
      <fieldset class="cert-fields" :disabled="saving">
        <label
          >证书名称<input
            v-model.trim="name"
            name="name"
            required
            maxlength="80"
            placeholder="例如，生产入口"
        /></label>
        <label
          >证书来源
          <select v-model="source" name="source" :disabled="!!row">
            <option
              v-for="(label, key) in sourceLabels"
              :key="key"
              :value="key"
            >
              {{ label }}
            </option>
          </select>
        </label>
        <template v-if="source === 'acme_dns'">
          <label
            >域名
            <textarea
              v-model="domains"
              name="domains"
              :readonly="!!row"
              required
              rows="3"
              class="mono"
              placeholder="example.com, *.example.com"
              spellcheck="false"
            />
            <span class="field-hint block">{{
              row
                ? "创建后无法更改域名。"
                : "每行一个或用逗号分隔，最多 32 个。支持根域名和通配符域名。"
            }}</span>
          </label>
          <div>
            <label
              >DNS 服务商
              <select
                v-model="provider"
                name="dns_provider_id"
                required
                :disabled="loading"
              >
                <option value="" disabled>
                  {{ loading ? "正在读取服务商…" : "请选择 DNS 服务商" }}
                </option>
                <option
                  v-for="item in providers"
                  :key="item.id"
                  :value="item.id"
                >
                  {{ item.name }} · {{ providerLabels[item.provider] }}
                </option>
              </select>
            </label>
            <p v-if="providerError" role="alert" class="notice danger">
              {{ providerError }}
              <button class="text-button" type="button" @click="load">
                重试
              </button>
            </p>
            <p v-else-if="!loading && !providers.length" class="field-hint">
              尚未配置 DNS 服务商。<button
                class="text-button"
                type="button"
                @click="addingProvider = true"
              >
                新增 DNS 服务商
              </button>
            </p>
          </div>
          <label
            >联系邮箱<input
              v-model.trim="email"
              name="acme_email"
              type="email"
              maxlength="254"
              required
          /></label>
        </template>
        <label
          >{{ source === "manual" ? "到期提醒天数" : "提前续签天数" }}（7–60
          天）
          <input
            v-model.number="days"
            name="renew_before_days"
            required
            type="number"
            min="7"
            max="60"
          />
        </label>
        <template v-if="source === 'acme_dns'">
          <div class="cert-actions">
            <label class="cert-toggle"
              ><input
                v-model="autoRenew"
                name="auto_renew"
                type="checkbox"
              />自动续签</label
            >
            <label v-if="!row" class="cert-toggle"
              ><input
                v-model="issueNow"
                name="issue_now"
                type="checkbox"
              />立即签发</label
            >
          </div>
          <p class="notice">
            签发时将同意 Let's Encrypt 服务条款，并在 DNS 中临时添加 TXT
            记录进行验证。
          </p>
        </template>
        <template v-else>
          <p class="notice">
            <strong v-if="row"
              >两项都留空可保留原证书和私钥。更换时请成对填写，保存后将同步到开启自动分发的设备。</strong
            >
            请通过 HTTPS 提交，证书链从叶证书开始，私钥使用未加密的 PEM
            格式。每项最多 256 KiB。
          </p>
          <div v-for="(label, key) in pemFields" :key="key">
            <div class="cert-line">
              <label :for="key">{{ label }} PEM</label>
              <label class="cert-import text-button"
                >选择文件
                <input
                  type="file"
                  :aria-label="'导入' + label"
                  accept=".pem,.crt,.cer,.key,.txt"
                  :disabled="reading.has(key)"
                  @change="readPem($event, key)"
                />
              </label>
            </div>
            <textarea
              :id="key"
              v-model="pem[key]"
              :name="key"
              class="mono"
              :required="!row"
              :disabled="reading.has(key)"
              maxlength="262144"
              rows="5"
              spellcheck="false"
              autocomplete="off"
              :placeholder="'粘贴' + label + '或选择本地文件'"
            />
          </div>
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
        <button
          type="submit"
          class="button primary"
          :disabled="
            pending || (source === 'acme_dns' && (!provider || loading))
          "
        >
          {{
            !row && source === "acme_dns" && issueNow ? "保存并签发" : "保存"
          }}
        </button>
      </div>
    </form>
  </AppOverlay>
</template>
