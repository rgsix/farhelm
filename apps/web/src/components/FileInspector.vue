<script setup lang="ts">
import {
  computed,
  ref,
  onMounted,
  onBeforeUnmount,
  defineAsyncComponent,
} from "vue";
import { api } from "../api/client";
import { diskBytes } from "../disk";
import { copyText } from "../clipboard";
import { formatTime } from "../model";
import {
  types,
  imageName,
  permission,
  post,
  fileBase,
  message,
  join,
  type Entry,
  type Folder,
} from "../files";
const FileText = defineAsyncComponent(() => import("./FileText.vue"));
const props = defineProps<{
  entry: Entry;
  root: Folder;
  path: string;
  device: string;
  preview: boolean;
}>();
const emit = defineEmits<{
  close: [];
  download: [entry: Entry];
  edit: [entry: Entry];
}>();
const dialog = ref<HTMLDialogElement>();
const attrs = ref(props.entry),
  text = ref<string>(),
  image = ref(""),
  scale = ref(0),
  full = ref(false),
  error = ref(""),
  note = ref(""),
  busy = ref(false);
const mount = ref(props.root.mount),
  absolute = join(props.root.path, props.path);
const big = computed(() => attrs.value.size > 524288),
  isImage = imageName(props.entry.name);
const allowed =
  props.entry.kind === "file" && props.root.actions.includes("preview");
const mode = ref("stat");
let seq = 0;
function release() {
  text.value = undefined;
  if (image.value) URL.revokeObjectURL(image.value);
  image.value = "";
}
async function load(part?: string, refresh = false) {
  const n = ++seq;
  busy.value = true;
  error.value = "";
  note.value = "";
  release();
  const loc = { root_id: props.root.id, path: props.path };
  try {
    const result = await post<{ entry: Entry; mount: string | null }>(
      props.device,
      "stat",
      loc,
    );
    if (n !== seq) return;
    mount.value = result.mount;
    const changed = result.entry.version !== attrs.value.version;
    attrs.value = result.entry;
    if (!part || part === "stat" || !allowed) {
      mode.value = "stat";
      return;
    }
    mode.value =
      part === "auto"
        ? isImage
          ? "image"
          : big.value
            ? "tail"
            : "full"
        : part;
    if (changed && !refresh) throw Error("文件已变化。请核实属性后重新加载。");
    const body = {
      ...loc,
      v: 1,
      version: attrs.value.version,
      mode: mode.value,
    };
    if (mode.value === "image") {
      if (attrs.value.size > 10485760) throw Error("图片超过 10 MiB 预览上限");
      const bytes = await api.output(
        fileBase(props.device) + "/preview",
        10485760,
        { method: "POST", body, timeoutMs: 60000 },
      );
      if (n !== seq) return;
      const mime =
        bytes[0] === 137
          ? "png"
          : bytes[0] === 255
            ? "jpeg"
            : bytes[0] === 71
              ? "gif"
              : "webp";
      image.value = URL.createObjectURL(
        new Blob([bytes], { type: "image/" + mime }),
      );
      scale.value = 0;
    } else {
      const out = await post<{ text: string }>(props.device, "preview", body);
      if (n === seq) text.value = out.text;
    }
  } catch (e) {
    if (n === seq) error.value = message(e);
  } finally {
    if (n === seq) busy.value = false;
  }
}
async function copy() {
  try {
    await copyText(absolute);
    note.value = "已复制路径";
  } catch {
    note.value = "请手动复制路径";
  }
}
onMounted(() => {
  dialog.value?.showModal();
  void load(props.preview ? "auto" : "stat");
});
onBeforeUnmount(() => {
  seq++;
  release();
  dialog.value?.close();
});
</script>
<template>
  <dialog
    ref="dialog"
    class="file-inspector"
    :class="{ full }"
    aria-label="文件详情"
    @cancel.prevent="emit('close')"
    @click.self="emit('close')"
  >
    <div class="body">
      <header>
        <div>
          <strong>{{ entry.name || root.name }}</strong
          ><small>{{ absolute }}</small>
        </div>
        <button class="button small secondary" @click="full = !full">
          {{ full ? "退出全屏" : "全屏" }}</button
        ><button
          class="icon-button"
          aria-label="关闭文件详情"
          @click="emit('close')"
        >
          ×
        </button>
      </header>
      <div class="tools">
        <button :aria-pressed="mode === 'stat'" @click="load()">属性</button>
        <template v-if="allowed">
          <button
            v-if="!big || isImage"
            :aria-pressed="mode === 'full' || mode === 'image'"
            @click="load('auto')"
          >
            预览
          </button>
          <template v-else
            ><button :aria-pressed="mode === 'head'" @click="load('head')">
              查看开头</button
            ><button :aria-pressed="mode === 'tail'" @click="load('tail')">
              查看末尾
            </button></template
          >
        </template>
        <button
          v-if="allowed && !isImage && !big && root.actions.includes('write')"
          @click="emit('edit', attrs)"
        >
          编辑文件
        </button>
        <button @click="load(mode, true)">重新加载</button>
        <button @click="copy">复制路径</button>
        <button
          v-if="entry.kind === 'file' && root.actions.includes('download')"
          :disabled="attrs.size > 536870912"
          :title="
            attrs.size > 536870912 ? '超过单文件 512 MiB 上限' : '下载文件'
          "
          @click="emit('download', attrs)"
        >
          下载
        </button>
      </div>
      <p v-if="note" role="status" class="notice neutral">{{ note }}</p>
      <p v-if="error" class="notice danger" role="alert">{{ error }}</p>
      <p v-else-if="busy" class="notice neutral">正在核对文件…</p>
      <dl v-else-if="mode === 'stat'">
        <dt>文件类型</dt>
        <dd>{{ types[attrs.kind] }}</dd>
        <dt>大小</dt>
        <dd>
          {{
            attrs.kind === "file"
              ? diskBytes(attrs.size) + " · " + attrs.size + " 字节"
              : "—"
          }}
        </dd>
        <dt>修改时间</dt>
        <dd>{{ formatTime(attrs.modified) }}</dd>
        <dt>所有者 / 组</dt>
        <dd>
          <bdi v-if="attrs.user_name">{{ attrs.user_name }}</bdi> UID
          {{ attrs.uid }} /
          <bdi v-if="attrs.group_name">{{ attrs.group_name }}</bdi> GID
          {{ attrs.gid }}
        </dd>
        <dt>权限</dt>
        <dd class="mono">{{ permission(attrs.mode) }}</dd>
        <dt>挂载点</dt>
        <dd>{{ mount || "未知" }}</dd>
        <dt>访问范围</dt>
        <dd>{{ root.name }} · {{ root.path }}</dd>
      </dl>
      <template v-else-if="image"
        ><div class="tools">
          <button @click="scale = Math.max(0.25, (scale || 1) - 0.25)">
            缩小</button
          ><button @click="scale = Math.min(4, (scale || 1) + 0.25)">
            放大</button
          ><button @click="scale = 1">原始尺寸</button
          ><button @click="scale = 0">适应窗口</button>
        </div>
        <div class="picture">
          <img
            :src="image"
            :alt="entry.name"
            :style="
              scale ? { zoom: scale } : { maxWidth: '100%', maxHeight: '100%' }
            "
            @error="error = '无法解码图片'"
          /></div
      ></template>
      <FileText
        v-else-if="text !== undefined"
        :text="text"
        :name="entry.name"
      />
      <footer>
        {{ diskBytes(attrs.size) }} · 只读
        <span v-if="text !== undefined">
          · UTF-8
          {{
            big
              ? (mode === "head" ? " · 前 128 KiB" : " · 后 128 KiB") +
                " · 仅搜索当前内容"
              : ""
          }}</span
        >
      </footer>
    </div>
  </dialog>
</template>
<style scoped>
dialog.file-inspector {
  position: fixed;
  inset: 0 0 0 auto;
  margin: auto 0;
  border: 0;
  border-left: 1px solid var(--border);
  padding: 0;
  width: min(820px, 93vw);
  height: 100dvh;
  max-height: 100dvh;
  max-width: 100vw;
  color: var(--navy);
  box-shadow: -10px 0 40px #0e223426;
}
dialog::backdrop {
  background: #0c263950;
}
.file-inspector.full {
  width: 100vw;
}
.body {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: auto;
}
header,
.tools,
footer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border);
}
header div {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
header strong {
  font-size: 17px;
}
small {
  display: block;
  color: var(--muted);
}
.tools {
  gap: 6px;
  flex-wrap: wrap;
  background: #f9fbfc;
  padding: 8px 14px;
}
.tools button {
  border: 0;
  background: transparent;
  border-radius: 6px;
  color: #3c5669;
  padding: 6px 9px;
}
.tools button[aria-pressed="true"],
.tools button:hover {
  color: #07645f;
  background: #dbf0ed;
}
dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 16px;
  padding: 22px;
}
dt,
footer {
  color: var(--muted);
}
dd {
  margin: 0;
  overflow-wrap: anywhere;
}
footer {
  font-size: 12px;
  margin-top: auto;
  flex-wrap: wrap;
}
.picture {
  overflow: auto;
  flex: 1;
  text-align: center;
  background: #f4f6f7;
}
.picture img {
  object-fit: contain;
}
@media (max-width: 680px) {
  dialog.file-inspector {
    width: 100vw;
  }
  header {
    padding: 10px;
  }
  header strong {
    font-size: 15px;
  }
  dl {
    gap: 10px;
    padding: 14px;
  }
}
</style>
