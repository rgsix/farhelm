<script setup lang="ts">
import { computed, ref } from "vue";
import { api } from "../api/client";
import { analyzeComposeWarnings, sensitiveKey } from "../docker-stacks";
import {
  isSecret,
  templateCategories,
  templateError,
  templatePath,
  type AppTemplate,
  type TemplateDraft,
} from "../docker-templates";
import AppOverlay from "./ui/AppOverlay.vue";
import AppIcon from "./ui/AppIcon.vue";

const props = defineProps<{
  initial?: TemplateDraft;
  editing?: Extract<AppTemplate, { source: "custom" }>;
}>();
const emit = defineEmits<{ close: []; saved: [template: AppTemplate] }>();
const title = props.editing ? "编辑模板" : "新建模板";
const seed = props.editing ?? props.initial;
const form = ref<TemplateDraft>({
  name: seed?.name ?? "",
  slug: seed?.slug ?? "",
  category: seed?.category ?? "custom",
  version: seed?.version ?? "1.0.0",
  description: seed?.description ?? "",
  compose_yaml: seed?.compose_yaml ?? "",
  params: seed?.params.map((p) => ({ ...p })) ?? [],
});
const saving = ref(false),
  problem = ref("");
const warnings = computed(() =>
  analyzeComposeWarnings(form.value.compose_yaml),
);
async function save() {
  if (saving.value) return;
  const { params, compose_yaml, slug } = form.value;
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(slug)) {
    problem.value =
      "标识须以小写字母或数字开头，仅可包含小写字母、数字、下划线和短横线。";
    return;
  }
  if (
    !compose_yaml.trim() ||
    new TextEncoder().encode(compose_yaml).length > 256 * 1024
  ) {
    problem.value = "请填写 Compose YAML，最多 256 KiB。";
    return;
  }
  if (
    new Set(params.map((p) => p.key)).size !== params.length ||
    params.some(
      (p) => !p.label.trim() || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p.key),
    )
  ) {
    problem.value =
      "请填写参数名称和唯一的变量名，变量名只能包含字母、数字和下划线，不能以数字开头。";
    return;
  }
  const edit = props.editing;
  saving.value = true;
  problem.value = "";
  try {
    const { template } = await api.request<{ template: AppTemplate }>(
      edit ? templatePath + "/" + encodeURIComponent(edit.id) : templatePath,
      {
        method: edit ? "PUT" : "POST",
        body: {
          v: 1,
          ...(edit && { revision: edit.revision }),
          ...form.value,
          params: params.map((p) => ({
            ...p,
            secret: isSecret(p),
            generate: isSecret(p) && !!p.generate,
            default_value: isSecret(p) ? "" : p.default_value,
          })),
        },
      },
    );
    emit("saved", template);
  } catch (e) {
    problem.value = templateError(e);
  } finally {
    saving.value = false;
  }
}
</script>
<template>
  <AppOverlay
    variant="drawer"
    size="lg"
    :label="title"
    :dismissible="!saving"
    @close="emit('close')"
  >
    <form class="management-form" @submit.prevent="save">
      <header class="row-actions">
        <h2>{{ title }}</h2>
        <button
          type="button"
          class="icon-button spacer"
          aria-label="关闭模板编辑器"
          :disabled="saving"
          @click="emit('close')"
        >
          <AppIcon name="close" />
        </button>
      </header>
      <div class="pair">
        <label
          >名称<input
            v-model.trim="form.name"
            aria-label="模板名称"
            maxlength="128"
            required
            placeholder="例如 内网站点"
        /></label>
        <label
          >标识<input
            v-model.trim="form.slug"
            aria-label="模板标识"
            maxlength="63"
            required
            placeholder="例如 internal-web"
        /></label>
        <label
          >分类<select v-model="form.category" aria-label="模板分类">
            <option
              v-for="(label, key) in templateCategories"
              :key="key"
              :value="key"
            >
              {{ label }}
            </option>
          </select></label
        >
        <label
          >版本<input
            v-model.trim="form.version"
            aria-label="模板版本"
            maxlength="128"
            required
        /></label>
      </div>
      <label
        >简介<input
          v-model="form.description"
          aria-label="模板简介"
          maxlength="2048"
          placeholder="说明用途或首次部署注意事项"
      /></label>
      <label
        >Compose YAML<textarea
          v-model="form.compose_yaml"
          aria-label="模板 Compose YAML"
          rows="11"
          spellcheck="false"
          required
          wrap="off"
          placeholder="services:&#10;  web:&#10;    image: nginx:alpine"
        />
      </label>
      <p class="notice-bar">
        模板对所有有查看权限的用户可见。请用 ${变量名} 引用参数，勿在 YAML
        或默认值里填写密码和令牌。
      </p>
      <p v-if="warnings.length" class="notice-bar warn">
        {{ warnings.join(" ") }}
      </p>
      <div class="row-actions">
        <strong>参数定义</strong
        ><button
          class="text-button spacer"
          type="button"
          :disabled="form.params.length >= 256"
          @click="form.params.push({ key: '', label: '', default_value: '' })"
        >
          添加参数
        </button>
      </div>
      <section
        v-for="(p, i) in form.params"
        :key="i"
        class="parameter"
        :aria-label="'参数 ' + (i + 1)"
      >
        <div class="pair">
          <label
            >变量名<input
              v-model.trim="p.key"
              :aria-label="'参数变量名 ' + (i + 1)"
              required
              maxlength="128"
              placeholder="PORT"
          /></label>
          <label
            >显示名称<input
              v-model.trim="p.label"
              :aria-label="'参数名称 ' + (i + 1)"
              required
              maxlength="128"
              placeholder="宿主机端口"
          /></label>
          <label
            >默认值<input
              :value="isSecret(p) ? '' : p.default_value"
              :aria-label="'参数默认值 ' + (i + 1)"
              :disabled="isSecret(p)"
              :placeholder="isSecret(p) ? '部署时填写' : '选填'"
              maxlength="65536"
              @input="
                p.default_value = ($event.target as HTMLInputElement).value
              "
          /></label>
          <label
            >说明<input
              v-model="p.description"
              :aria-label="'参数说明 ' + (i + 1)"
              maxlength="1024"
              placeholder="选填"
          /></label>
        </div>
        <div class="row-actions">
          <label class="check"
            ><input type="checkbox" v-model="p.required" />必填</label
          >
          <label class="check"
            ><input
              type="checkbox"
              :checked="isSecret(p)"
              :disabled="sensitiveKey.test(p.key)"
              @change="
                p.secret = ($event.target as HTMLInputElement).checked;
                p.default_value = '';
                p.generate = false;
              "
            />敏感密钥</label
          >
          <label class="check"
            ><input
              type="checkbox"
              :disabled="!isSecret(p)"
              :checked="isSecret(p) && p.generate"
              @change="p.generate = ($event.target as HTMLInputElement).checked"
            />自动生成强密码</label
          >
          <button
            class="text-button danger spacer"
            type="button"
            @click="form.params.splice(i, 1)"
          >
            移除
          </button>
        </div>
      </section>
      <footer>
        <p v-if="problem" class="notice-bar error" role="alert">
          {{ problem }}
        </p>
        <div class="form-actions">
          <button
            class="button secondary"
            type="button"
            :disabled="saving"
            @click="emit('close')"
          >
            取消</button
          ><button type="submit" class="button primary" :disabled="saving">
            {{ saving ? "保存中…" : "保存模板" }}
          </button>
        </div>
      </footer>
    </form>
  </AppOverlay>
</template>
<style scoped src="../styles/docker-management.css"></style>
<style scoped>
.management-form {
  padding-bottom: 0;
}
.pair,
.parameter {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.pair {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.parameter {
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-subtle);
}
textarea {
  font: var(--text-sm)/1.6 var(--font-mono);
  font-variant-numeric: tabular-nums;
  background: var(--surface-code);
  resize: vertical;
}
footer {
  position: sticky;
  bottom: 0;
  padding: 14px 0;
  background: var(--surface);
  border-top: 1px solid var(--border);
}
footer .notice-bar {
  margin-bottom: 12px;
}
@media (max-width: 520px) {
  .pair {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
