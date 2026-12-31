<script setup lang="ts">
import { computed } from "vue";
import { certificateLabels, type CertificateSummary } from "../cert-center";

const { row } = defineProps<{ row: CertificateSummary }>();
const days = computed(() => row.days_remaining);
</script>
<template>
  <span class="cert-badge" :data-status="row.status">{{
    certificateLabels[row.status]
  }}</span>
  <span
    v-if="days != null"
    class="cert-days"
    :class="{
      'text-danger': days <= 0,
      'text-warning': days > 0 && days <= row.renew_before_days,
    }"
    >{{
      days <= 0
        ? days === 0
          ? "已到期"
          : "已过期 " + Math.abs(days) + " 天"
        : "剩余 " + days + " 天"
    }}</span
  >
</template>
