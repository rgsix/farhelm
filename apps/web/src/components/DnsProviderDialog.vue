<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api } from "../api/client";
import {
  certError,
  credentialLabels,
  providerLabels,
  providersPath,
  type DnsProvider,
  type ProviderKind,
} from "../cert-center";
import AppOverlay from "./ui/AppOverlay.vue";

const props = defineProps<{ row?: DnsProvider; remove?: boolean }>();
const emit = defineEmits<{
  close: [];
  saved: [provider: DnsProvider];
  removed: [];
}>();
const title = props.remove
  ? "删除 DNS 服务商"
  : props.row
    ? "编辑 DNS 服务商"
    : "新增 DNS 服务商";
const name = ref(props.row?.name ?? "");
const provider = ref<ProviderKind>(props.row?.provider ?? "cloudflare");
const keep = ref(!!props.row);
const credentials = ref<Record<string, string>>({});
const fields = computed(() => Object.entries(credentialLabels[provider.value]));
const saving = ref(false);
const error = ref("");

watch(provider, (kind) => {
  credentials.value = {};
  keep.value = kind === props.row?.provider;
  error.value = "";
});
watch(keep, () => {
  credentials.value = {};
});

async function save() {
  if (saving.value) return;
  const { row, remove } = props;
  const retain = keep.value && provider.value === row?.provider;
  const url = row
    ? providersPath + "/" + encodeURIComponent(row.id)
    : providersPath;
  if (
    !remove &&
    !retain &&
    fields.value.some(([key]) => !credentials.value[key]?.trim())
  ) {
    error.value = certError("INVALID_DNS_CREDENTIALS");
    return;
  }
  saving.value = true;
  error.value = "";
  try {
    if (remove && row) {
      await api.request(url, {
        method: "DELETE",
        body: { v: 1, revision: row.revision },
      });
      emit("removed");
    } else {
      const result = await api.request<{ provider: DnsProvider }>(url, {
        method: row ? "PUT" : "POST",
        body: {
          v: 1,
          ...(row && { revision: row.revision }),
          name: name.value,
          provider: provider.value,
          ...(retain
            ? { keep_credentials: true }
            : { credentials: credentials.value }),
        },
      });
      credentials.value = {};
      emit("saved", result.provider);
    }
  } catch (e) {
    error.value = certError(e);
  } finally {
    saving.value = false;
  }
}
</script>
<template>
  <AppOverlay
    variant="modal"
    size="sm"
    :label="title"
    :dismissible="!saving"
    @close="emit('close')"
  >
    <form class="cert-form" @submit.prevent="save">
      <h2>{{ title }}</h2>
      <p v-if="remove">
        确认删除「{{ row?.name }}」及其 DNS 凭据？删除后无法恢复。
      </p>
      <fieldset v-else class="cert-fields" :disabled="saving">
        <label
          >名称<input
            v-model.trim="name"
            name="name"
            required
            maxlength="80"
            placeholder="例如，生产域名"
        /></label>
        <label
          >服务商
          <select v-model="provider" name="provider">
            <option
              v-for="(label, kind) in providerLabels"
              :key="kind"
              :value="kind"
            >
              {{ label }}
            </option>
          </select>
        </label>
        <label v-if="row?.provider === provider" class="cert-toggle">
          <input
            v-model="keep"
            type="checkbox"
            name="keep_credentials"
          />保留现有凭据
          <span class="muted">{{ row.credential_summary }}</span>
        </label>
        <template v-if="!keep">
          <p class="notice">
            请使用 HTTPS 提交凭据。授权范围需包含托管域查询及 TXT
            记录的新增和删除。
          </p>
          <label v-for="[key, label] in fields" :key="key"
            >{{ label }}
            <input
              v-model="credentials[key]"
              :name="key"
              type="password"
              autocomplete="new-password"
              maxlength="1024"
              required
            />
          </label>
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
          class="button"
          :class="remove ? 'danger-outline' : 'primary'"
          :disabled="saving"
        >
          {{ remove ? "确认删除" : "保存" }}
        </button>
      </div>
    </form>
  </AppOverlay>
</template>
