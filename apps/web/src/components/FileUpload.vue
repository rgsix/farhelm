<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount } from "vue";
import { diskBytes } from "../disk";
import { ApiError } from "../api/client";
import {
  join,
  message,
  post,
  uniqueName,
  type Entry,
  type Folder,
  type Location,
} from "../files";
import type { Source } from "../file-changes";
import { enqueue, maxFile } from "../file-queue";
const props = defineProps<{
  files: File[];
  device: string;
  deviceName: string;
  root: Folder;
  loc: Location;
  free: number;
}>();
const emit = defineEmits<{ close: []; replace: [Source[]] }>();
const dialog = ref<HTMLDialogElement>(),
  busy = ref(false),
  error = ref("");
const rows = ref(
  props.files.map((file) => ({
    file,
    name: file.name,
    skip: false,
    conflict: false,
    existing: undefined as Entry | undefined,
    replace: false,
  })),
);
const target = computed(() => join(props.root.path, props.loc.path));
const selected = computed(() => rows.value.filter((row) => !row.skip));
const total = computed(() =>
  selected.value.reduce((sum, r) => sum + r.file.size, 0),
);
const used = new Set<string>();
let disposed = false;
function rename(r: (typeof rows.value)[number]) {
  r.name = uniqueName(
    r.name,
    new Set([...used, ...rows.value.map((f) => f.name)]),
  );
  r.conflict = false;
  r.replace = false;
  r.existing = undefined;
}
async function check(send = false) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  const names = new Set<string>();
  try {
    for (const row of selected.value) {
      if (disposed) return;
      const name = row.name;
      if (!name || name === "." || name === ".." || /[\\/\x00-\x1f]/.test(name))
        throw Error("请填写有效的新文件名");
      row.conflict = names.has(name);
      names.add(name);
      const original = row.existing;
      row.existing = undefined;
      if (!row.conflict)
        try {
          const { entry } = await post<{ entry: Entry }>(props.device, "stat", {
            ...props.loc,
            path: join(props.loc.path, name),
          });
          used.add(name);
          row.existing = entry;
          if (row.replace && entry.version !== original?.version) {
            row.replace = false;
            row.conflict = true;
            throw Error("目标文件已经变化，请重新检查");
          }
          row.conflict = !row.replace;
        } catch (e) {
          if (!(e instanceof ApiError && e.code === "FILE_NOT_FOUND")) throw e;
          if (row.replace) {
            row.replace = false;
            throw Error("目标已移走，请重新检查");
          }
        }
    }
    if (!send || disposed || selected.value.some((r) => r.conflict)) return;
    const overwrites = selected.value.filter((r) => r.replace && r.existing);
    const additions = selected.value.filter((r) => !r.replace);
    if (additions.length)
      enqueue(
        additions.map((r) => ({
          device: props.device,
          loc: { ...props.loc },
          name: r.name,
          size: r.file.size,
          revision: props.root.revision,
          source: r.file,
        })),
      );
    if (overwrites.length)
      emit(
        "replace",
        overwrites.map((r) => ({
          path: join(props.loc.path, r.name),
          file: r.file,
          entry: r.existing,
        })),
      );
    emit("close");
  } catch (e) {
    error.value = message(e);
  } finally {
    busy.value = false;
  }
}
onMounted(() => {
  dialog.value?.showModal();
  void check();
});
onBeforeUnmount(() => {
  disposed = true;
  dialog.value?.close();
});
</script>
<template>
  <dialog ref="dialog" @cancel.prevent="emit('close')" aria-label="上传确认">
    <header>
      <h3>上传文件</h3>
      <button class="icon-button" aria-label="关闭上传" @click="emit('close')">
        ×
      </button>
    </header>
    <p>
      {{ deviceName }} · <bdi>{{ target }}</bdi>
    </p>
    <p>
      可用 {{ diskBytes(free) }} · 默认只添加新文件。替换需要另行检查并确认。
    </p>
    <fieldset :disabled="busy">
      <div v-for="(row, i) in rows" :key="i" class="line">
        <input
          v-model="row.name"
          :disabled="row.skip"
          :aria-label="'保存名称 ' + (i + 1)"
          @input="
            row.conflict = false;
            row.replace = false;
            row.existing = undefined;
          "
        />
        <small>{{ diskBytes(row.file.size) }}</small>
        <label><input type="checkbox" v-model="row.skip" /> 跳过</label>
        <div v-if="(row.conflict || row.replace) && !row.skip" class="warning">
          同名文件已存在。
          <label
            v-if="
              root.actions.includes('write') && row.existing?.kind === 'file'
            "
            ><input
              type="checkbox"
              v-model="row.replace"
              @change="row.conflict = !row.replace"
            />
            替换并备份</label
          >
          <button class="button small secondary" @click="rename(row)">
            自动改名
          </button>
        </div>
        <div v-if="row.file.size > maxFile && !row.skip" class="warning">
          超过 512 MiB，请跳过。
        </div>
      </div>
    </fieldset>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="total > free" role="alert">当前可用空间不足</p>
    <footer>
      <span>{{ selected.length }} 个文件 · {{ diskBytes(total) }}</span
      ><button class="button secondary" @click="emit('close')">取消</button
      ><button
        class="button primary"
        :disabled="
          busy ||
          !selected.length ||
          total > free ||
          selected.some((r) => r.conflict || r.file.size > maxFile)
        "
        @click="check(true)"
      >
        {{ busy ? "正在检查…" : "开始上传" }}
      </button>
    </footer>
  </dialog>
</template>
<style scoped>
dialog {
  width: min(580px, 94vw);
  max-width: 94vw;
  max-height: 85dvh;
  border-radius: 12px;
  color: var(--navy);
  border: 1px solid var(--border);
  padding: 20px;
  overflow: auto;
  overflow-wrap: anywhere;
}
dialog::backdrop {
  background: #132a40a0;
}
header,
footer,
.line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  justify-content: space-between;
}
h3 {
  margin: 0;
}
p,
small {
  font-size: 13px;
  color: #526575;
}
footer {
  padding-top: 18px;
}
footer span {
  flex: 1;
}
fieldset {
  padding: 4px 0;
  border: 0;
  margin: 0;
  min-width: 0;
}
.line {
  border-bottom: 1px solid var(--border);
  padding: 10px 0;
}
.line > input {
  min-width: 100px;
  width: 150px;
  flex: 1;
  padding: 8px;
  border: 1px solid #d4dfe5;
  border-radius: 6px;
}
input[type="checkbox"] {
  width: auto;
  accent-color: var(--teal);
}
.warning,
[role="alert"] {
  width: 100%;
  color: #a54125;
}
</style>
