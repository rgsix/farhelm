<script setup lang="ts">
import type { GatewayConfig } from "../cert-https-sites";

const config = defineModel<GatewayConfig>({ required: true });
</script>
<template>
  <div class="cert-columns">
    <label class="cert-wide"
      >监听地址
      <input
        v-model.trim="config.bind_address"
        name="bind_address"
        required
        maxlength="45"
        placeholder="0.0.0.0"
      />
      <span class="field-hint"
        >填写 IPv4 或 IPv6 地址。0.0.0.0 会监听所有 IPv4 接口。</span
      >
    </label>
    <label
      >HTTP 端口
      <input
        v-model.number="config.http_port"
        name="http_port"
        type="number"
        min="1"
        max="65535"
        required
      />
    </label>
    <label
      >HTTPS 端口
      <input
        v-model.number="config.https_port"
        name="https_port"
        type="number"
        min="1"
        max="65535"
        required
      />
    </label>
  </div>
</template>
