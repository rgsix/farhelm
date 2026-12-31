<script setup lang="ts">
import { onMounted, ref } from "vue";
import {
  certError,
  certTime,
  providersPath,
  providerLabels,
  type DnsProvider,
} from "../cert-center";
import { useListResource } from "../composables/useListResource";
import AppIcon from "./ui/AppIcon.vue";
import DnsProviderDialog from "./DnsProviderDialog.vue";

const { items, loading, error, load } = useListResource<DnsProvider>(
  providersPath,
  "items",
  certError,
);
const dialog = ref<{ row?: DnsProvider; remove?: boolean }>();
onMounted(load);
function changed() {
  dialog.value = undefined;
  void load();
}
</script>
<template>
  <section aria-label="DNS 服务商">
    <div class="cert-toolbar">
      <span class="muted"
        ><AppIcon name="lock" :size="14" /> 凭据加密保存，仅显示脱敏摘要。</span
      >
      <button
        class="button secondary cert-spacer"
        :disabled="loading"
        @click="load"
      >
        <AppIcon name="refresh" :size="14" />刷新
      </button>
      <button class="button primary" @click="dialog = {}">
        <AppIcon name="plus" :size="16" />新增 DNS 服务商
      </button>
    </div>
    <p v-if="error" role="alert" class="notice danger">{{ error }}</p>
    <div v-if="items.length" class="table-scroll">
      <table class="cert-table" aria-label="DNS 服务商列表">
        <thead>
          <tr>
            <th>名称</th>
            <th>服务商</th>
            <th>凭据摘要</th>
            <th>更新时间</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in items" :key="row.id">
            <td>
              <strong>{{ row.name }}</strong>
            </td>
            <td>{{ providerLabels[row.provider] }}</td>
            <td class="mono">{{ row.credential_summary }}</td>
            <td>{{ certTime(row.updated_at) }}</td>
            <td>
              <div class="cert-actions">
                <button class="text-button" @click="dialog = { row }">
                  编辑
                </button>
                <button
                  class="text-button text-danger"
                  @click="dialog = { row, remove: true }"
                >
                  删除
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else-if="!error" role="status" class="cert-empty">
      {{
        loading
          ? "正在读取 DNS 服务商…"
          : "暂无 DNS 服务商。添加服务商后即可通过 DNS-01 申请证书。"
      }}
    </p>
    <DnsProviderDialog
      v-if="dialog"
      v-bind="dialog"
      @close="dialog = undefined"
      @saved="changed"
      @removed="changed"
    />
  </section>
</template>
