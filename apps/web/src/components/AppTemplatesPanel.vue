<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from "vue";
import { api } from "../api/client";
import type { User } from "../api/types";
import { useListResource } from "../composables/useListResource";
import {
  canManageTemplates,
  templateCategories,
  templateError,
  templatePath,
  type AppTemplate,
  type TemplateDraft,
} from "../docker-templates";
import { hasPermission } from "../model";
import AppIcon from "./ui/AppIcon.vue";
import AppOverlay from "./ui/AppOverlay.vue";
import AppTemplateDrawer from "./AppTemplateDrawer.vue";

const props = defineProps<{ user: User; locked: boolean }>();
const emit = defineEmits<{ deploy: [item: AppTemplate] }>();
const isGlobalScope = computed(
  () => props.user.role === "admin" || props.user.device_scope === "*",
);
const manage = computed(() => canManageTemplates(props.user));
const { items, loading, error, load } = useListResource<AppTemplate>(
  templatePath,
  "items",
);
onMounted(load);
const filters = computed(() =>
  isGlobalScope.value
    ? { all: "全部", ...templateCategories, custom: "我的模板" }
    : { all: "全部", ...templateCategories },
);
const active = ref<string>("all"),
  query = ref("");
const visible = computed(() => {
  const term = query.value.trim().toLowerCase();
  return items.value.filter((t) => {
    const match =
      active.value === "custom"
        ? t.source === "custom"
        : active.value === "all" || t.category === active.value;
    return (
      match &&
      [t.name, t.slug, t.description].some((v) =>
        v.toLowerCase().includes(term),
      )
    );
  });
});
type Custom = Extract<AppTemplate, { source: "custom" }>;
const editor = shallowRef<{ initial?: TemplateDraft; editing?: Custom }>();
const removing = shallowRef<Custom>(),
  saving = ref(false),
  problem = ref("");
function copy(t: AppTemplate) {
  editor.value = {
    initial: { ...t, slug: t.slug + "-copy", name: t.name + " 副本" },
  };
}
function saved() {
  editor.value = undefined;
  active.value = "custom";
  query.value = "";
  void load();
}
async function remove() {
  const t = removing.value;
  if (!manage.value || !t || saving.value) return;
  saving.value = true;
  problem.value = "";
  try {
    await api.request(templatePath + "/" + encodeURIComponent(t.id), {
      method: "DELETE",
      body: { v: 1, revision: t.revision },
    });
    removing.value = undefined;
    await load();
  } catch (e) {
    problem.value = templateError(e);
  } finally {
    saving.value = false;
  }
}
</script>
<template>
  <section class="management" aria-label="应用模板目录">
    <div class="toolbar">
      <div class="filters" role="group" aria-label="按分类筛选">
        <button
          v-for="(label, key) in filters"
          :key="key"
          :aria-pressed="active === key"
          @click="active = key"
        >
          {{ label }}
        </button>
      </div>
      <input
        v-model="query"
        class="spacer"
        type="search"
        aria-label="搜索应用模板"
        placeholder="搜索名称、标识或简介"
        maxlength="256"
      />
      <button
        class="icon-button"
        aria-label="刷新模板"
        :disabled="loading"
        @click="load"
      >
        <AppIcon name="refresh" :size="16" />
      </button>
      <button v-if="manage" class="button primary" @click="editor = {}">
        <AppIcon name="plus" :size="16" />新建模板
      </button>
    </div>
    <p v-if="error" role="alert" class="notice-bar error">{{ error }}</p>
    <div v-if="visible.length" class="card-grid">
      <article v-for="t in visible" :key="t.id" :aria-label="t.name">
        <header class="row-actions">
          <h3>{{ t.name }}</h3>
          <span class="source" :class="{ builtin: t.source === 'builtin' }">{{
            t.source === "builtin" ? "内置" : "自定义"
          }}</span>
        </header>
        <span class="meta"
          >{{ templateCategories[t.category] }} · v{{ t.version }}</span
        >
        <p>{{ t.description || "暂无简介" }}</p>
        <span v-if="t.warnings.length" class="risk">{{
          t.warnings.join(" ")
        }}</span>
        <span class="meta summary">{{
          t.params.length
            ? t.params.length +
              " 个参数 · " +
              t.params
                .slice(0, 3)
                .map((p) => p.label)
                .join("、") +
              (t.params.length > 3 ? "…" : "")
            : "无需参数"
        }}</span>
        <footer class="row-actions">
          <template v-if="manage">
            <button
              v-if="t.source === 'builtin'"
              class="text-button"
              @click="copy(t)"
            >
              复制为我的模板
            </button>
            <template v-else>
              <button class="text-button" @click="editor = { editing: t }">
                编辑
              </button>
              <button
                class="text-button danger"
                @click="
                  removing = t;
                  problem = '';
                "
              >
                删除
              </button>
            </template>
          </template>
          <button
            v-if="hasPermission(user, 'docker.manage')"
            class="button primary small spacer"
            :disabled="locked"
            @click="emit('deploy', t)"
          >
            一键部署
          </button>
        </footer>
      </article>
    </div>
    <p v-else-if="!error" role="status" class="empty">
      {{
        loading
          ? "正在读取应用模板…"
          : active === "custom" && !query
            ? "暂无自定义模板"
            : "没有匹配的应用模板"
      }}
    </p>
    <AppTemplateDrawer
      v-if="editor && manage"
      v-bind="editor"
      @close="editor = undefined"
      @saved="saved"
    />
    <AppOverlay
      v-if="removing && manage"
      variant="modal"
      size="sm"
      label="删除模板"
      :dismissible="!saving"
      @close="removing = undefined"
    >
      <form class="management-form" @submit.prevent="remove">
        <h2>删除模板 · {{ removing.name }}</h2>
        <p>删除后将无法再从此模板新建服务栈，已部署的服务栈不受影响。</p>
        <p v-if="problem" class="notice-bar error" role="alert">
          {{ problem }}
        </p>
        <div class="form-actions">
          <button
            type="button"
            class="button secondary"
            :disabled="saving"
            @click="removing = undefined"
          >
            取消</button
          ><button
            type="submit"
            class="button danger-outline"
            :disabled="saving"
          >
            确认删除
          </button>
        </div>
      </form>
    </AppOverlay>
  </section>
</template>
<style scoped src="../styles/docker-management.css"></style>
<style scoped>
.filters {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}
.filters button,
.source {
  border: 1px solid transparent;
  border-radius: var(--radius-pill);
  background: var(--surface-subtle);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  padding: 6px 10px;
}
.filters button:hover {
  background: var(--surface-hover);
}
.filters button[aria-pressed="true"],
.builtin {
  background: var(--accent-soft);
  color: var(--accent);
  border-color: var(--accent-border);
}
.toolbar input {
  flex: 1 1 184px;
  max-width: 280px;
  margin-top: 0;
}
.card-grid {
  padding: 0 16px 16px;
}
article {
  min-width: 0;
  padding: 18px;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-xs);
  background: var(--surface);
}
h3 {
  font-size: var(--text-md);
  color: var(--text-primary);
  margin: 0;
}
.source {
  padding: 2px 8px;
  white-space: nowrap;
}
article p {
  line-height: 1.65;
  margin: 12px 0;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
}
.risk {
  font-size: var(--text-xs);
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  margin-bottom: 10px;
}
.summary {
  margin-top: auto;
  line-height: 1.6;
}
footer:not(:empty) {
  margin-top: 14px;
  border-top: 1px solid var(--border);
  padding-top: 12px;
}
@media (max-width: 380px) {
  .card-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
