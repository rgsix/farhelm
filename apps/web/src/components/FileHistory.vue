<script setup lang="ts">
import {
  computed,
  ref,
  onMounted,
  onBeforeUnmount,
  defineAsyncComponent,
} from "vue";
import { diskBytes } from "../disk";
import { formatTime } from "../model";
import {
  post,
  join,
  message,
  permission,
  changeLabels,
  type ChangeVerb,
} from "../files";
import {
  scope,
  lookup,
  downloadSnapshot,
  type Context,
  type Snapshot,
  type Policy,
  type Source,
} from "../file-changes";
const FileDiff = defineAsyncComponent(() => import("./FileDiff.vue"));
const FileText = defineAsyncComponent(() => import("./FileText.vue"));
const props = defineProps<{ c: Context; trash: boolean; path: string }>();
const emit = defineEmits<{
  close: [];
  operate: [op: ChangeVerb, items: Source[]];
}>();
const { c, trash } = props,
  grants = c.root.actions;
const canRestore = grants.includes("restore") && grants.includes("write"),
  canPurge = grants.includes("purge");
const dialog = ref<HTMLDialogElement>(),
  data = ref<{
    used: number;
    config: Policy;
    records: Snapshot[];
    more: boolean;
  }>(),
  busy = ref(false),
  error = ref(""),
  filter = ref(""),
  path = ref(props.path),
  pages = ref([0]),
  selection = ref<Snapshot[]>([]);
const offset = computed(() => pages.value.at(-1)!);
const diff = ref<{
    before: string;
    after: string;
    left: string;
    right: string;
  }>(),
  reading = ref<{ name: string; text: string }>();
const shown = computed(
  () =>
    data.value?.records.filter((r) =>
      [r.path, r.name, r.note, r.actor_name, changeLabels[r.op]]
        .join(" ")
        .toLowerCase()
        .includes(filter.value.toLowerCase()),
    ) ?? [],
);
let alive = true;
async function run(fn: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await fn();
  } catch (e) {
    error.value = message(e);
  } finally {
    busy.value = false;
  }
}
function load(dir = 0) {
  void run(async () => {
    selection.value = [];
    filter.value = "";
    const next =
      dir === 0
        ? [0]
        : dir < 0
          ? pages.value.slice(0, -1)
          : [...pages.value, offset.value + data.value!.records.length];
    data.value = undefined;
    data.value = await post<NonNullable<typeof data.value>>(
      c.device,
      trash ? "trash" : "versions",
      { ...scope(c), path: path.value, offset: next.at(-1) },
    );
    pages.value = next;
  });
}
function emptyTrash() {
  void run(async () => {
    const pinned = new Map<string, Snapshot>();
    let offset = 0;
    do {
      const page = await post<NonNullable<typeof data.value>>(
        c.device,
        "trash",
        { ...scope(c), path: "", offset },
      );
      if (!alive) return;
      for (const record of page.records) pinned.set(record.id, record);
      offset += page.records.length;
      if (offset > 100 || (offset === 100 && page.more))
        throw Error("回收站超过 100 项，请按页选择清理");
      if (!page.more) break;
      if (!page.records.length) throw Error("记录已变化，请重新打开回收站");
    } while (alive);
    if (pinned.size) perform("purge", [...pinned.values()]);
    else throw Error("回收站已清空，请重新打开列表");
  });
}
function perform(op: ChangeVerb, records: Snapshot[]) {
  emit(
    "operate",
    op,
    records.map((record) => ({ path: record.path, record })),
  );
}
function remaining(r: Snapshot) {
  const p = data.value!.config,
    ms = r.at + (trash ? p.trash_days : p.days) * 86400000 - Date.now();
  return ms <= 0
    ? "已到期，待清理"
    : "剩余约 " + Math.ceil(ms / 86400000) + " 天";
}
function text(r: Snapshot) {
  return post<{ content: string }>(
    c.device,
    "versions/" + r.id + "/preview",
    scope(c),
  ).then((v) => v.content);
}
function preview(r: Snapshot) {
  void run(async () => {
    reading.value = { name: r.path, text: await text(r) };
  });
}
function compare(r: Snapshot, other?: Snapshot) {
  void run(async () => {
    const before = await text(r);
    let after: string;
    if (other) after = await text(other);
    else {
      const current = path.value || r.path,
        e = await lookup(c, current);
      if (!e || e.kind !== "file" || e.size > 524288)
        throw Error("当前文件不可用或超过 512 KiB");
      after = (
        await post<{ text: string }>(c.device, "preview", {
          root_id: c.root.id,
          path: current,
          version: e.version,
          mode: "full",
        })
      ).text;
    }
    diff.value = {
      before,
      after,
      left: formatTime(r.at),
      right: other ? formatTime(other.at) : "当前文件",
    };
  });
}
const canView = (r: Snapshot) =>
  grants.includes("preview") &&
  r.kind === "file" &&
  !r.metadata &&
  r.size <= 524288;
function close() {
  if (reading.value || diff.value) {
    reading.value = undefined;
    diff.value = undefined;
  } else emit("close");
}
onMounted(() => {
  dialog.value?.showModal();
  load();
});
onBeforeUnmount(() => {
  alive = false;
  dialog.value?.close();
});
</script>
<template>
  <dialog
    class="file-modal history"
    ref="dialog"
    :aria-label="trash ? '回收站' : '历史版本'"
    @cancel.prevent="close"
  >
    <header>
      <div>
        <strong>{{ trash ? "回收站" : "历史版本" }} · {{ c.title }}</strong
        ><br /><small
          ><bdi>{{ join(c.root.path, path) }}</bdi></small
        >
      </div>
      <button @click="close">
        {{ diff || reading ? "返回记录" : "关闭记录" }}
      </button>
    </header>
    <div v-if="error" role="alert" class="risk pad">{{ error }}</div>
    <FileDiff v-if="diff" v-bind="diff" />
    <div v-else-if="reading" class="scroll"><FileText v-bind="reading" /></div>
    <div v-else-if="!data" class="empty">
      <span v-if="busy" role="status">正在读取…</span>
      <button v-else @click="load()">重新读取记录</button>
    </div>
    <template v-else>
      <div class="buttons pad">
        <input
          v-model="filter"
          placeholder="筛选本页路径、操作、人员"
          @input="selection = []"
          aria-label="筛选本页记录"
        />
        <button
          v-if="path"
          :disabled="busy"
          @click="
            path = '';
            load();
          "
        >
          全部版本
        </button>
        <button
          v-if="!trash && selection.length === 2 && selection.every(canView)"
          :disabled="busy"
          @click="compare(selection[0]!, selection[1]!)"
        >
          对比所选版本
        </button>
        <button
          v-if="
            trash && canPurge && shown.length && !filter && !selection.length
          "
          class="risk"
          :disabled="busy"
          @click="emptyTrash"
        >
          清空回收站
        </button>
        <button
          v-if="trash && canRestore && selection.length"
          :disabled="busy"
          @click="perform('untrash', selection)"
        >
          恢复所选
        </button>
        <button
          v-if="canPurge && selection.length"
          :disabled="busy || selection.some((r) => r.locked)"
          @click="perform('purge', selection)"
        >
          彻底删除所选
        </button>
        <button
          v-if="trash && canPurge && shown.length"
          :disabled="busy"
          @click="selection = [...shown]"
        >
          全选本页
        </button>
      </div>
      <div
        class="meter"
        :class="{ risk: data.used >= data.config.quota * 0.8 }"
      >
        设备备份与回收站 {{ diskBytes(data.used) }} /
        {{ diskBytes(data.config.quota) }} ·
        {{
          trash
            ? "保留 " + data.config.trash_days + " 天"
            : "自动版本保留 " +
              data.config.versions +
              " 份，最长 " +
              data.config.days +
              " 天"
        }}
        {{ data.used >= data.config.quota * 0.8 ? " · 配额即将用尽" : "" }}
      </div>
      <div class="scroll">
        <div v-if="!shown.length" class="empty">
          {{
            filter
              ? "本页没有匹配的记录"
              : trash
                ? "回收站为空"
                : "暂无历史版本"
          }}
        </div>
        <article v-for="r in shown" :key="r.id">
          <div class="buttons">
            <label
              ><input
                type="checkbox"
                :value="r"
                v-model="selection"
                :aria-label="'选择记录 ' + r.path"
              />
              <b>{{ r.name || changeLabels[r.op] }}</b></label
            >
            <span
              ><bdi>{{ r.path }}</bdi></span
            ><small>{{ r.locked ? "已锁定" : remaining(r) }}</small>
          </div>
          <small
            >{{ formatTime(r.at) }} · {{ r.actor_name ?? r.actor }} ·
            {{ r.metadata ? "仅权限" : r.count + " 项 · " + diskBytes(r.size) }}
            · {{ permission(r.mode) }} · {{ r.uid }} / {{ r.gid }}</small
          >
          <div v-if="r.note">{{ r.note }}</div>
          <div class="buttons">
            <button v-if="canView(r)" :disabled="busy" @click="preview(r)">
              查看内容
            </button>
            <button v-if="canView(r)" :disabled="busy" @click="compare(r)">
              与当前对比
            </button>
            <button
              v-if="
                r.kind === 'file' && !r.metadata && grants.includes('download')
              "
              :disabled="busy"
              @click="run(() => downloadSnapshot(c, r, () => alive))"
            >
              下载版本
            </button>
            <button
              v-if="
                canRestore && (!r.metadata || grants.includes('permissions'))
              "
              :disabled="busy"
              @click="perform(trash ? 'untrash' : 'restore', [r])"
            >
              {{ r.metadata ? "还原权限" : trash ? "还原" : "恢复版本" }}
            </button>
            <button
              v-if="!trash"
              :disabled="busy"
              @click="perform(r.locked ? 'unlock' : 'lock', [r])"
            >
              {{ r.locked ? "解锁" : "锁定" }}
            </button>
            <button
              v-if="canPurge"
              class="risk"
              :disabled="busy || r.locked"
              @click="perform('purge', [r])"
            >
              彻底删除
            </button>
          </div>
        </article>
      </div>
      <footer>
        <small
          >{{ selection.length ? "已选 " + selection.length + " 项 · " : "" }}第
          {{ pages.length }} 页 · {{ shown.length }} 项</small
        >
        <div class="buttons">
          <button :disabled="busy || !offset" @click="load(-1)">上一页</button
          ><button :disabled="busy || !data?.more" @click="load(1)">
            下一页
          </button>
        </div>
      </footer>
    </template>
  </dialog>
</template>
<style scoped src="./file-modal.css"></style>
<style scoped>
dialog.history {
  width: min(940px, 97vw);
  height: min(85dvh, 820px);
}
.scroll {
  flex: 1;
  padding-top: 0;
}
article {
  padding: 15px 2px;
  border-bottom: 1px solid var(--border);
  display: grid;
  gap: 10px;
}
article .buttons small {
  margin-left: auto;
}
article .buttons span {
  color: #306070;
  overflow-wrap: anywhere;
}
article button {
  font-size: 12px;
  padding: 5px 10px;
}
.meter {
  padding: 10px 18px;
  font-size: 13px;
  background: #f3f8f8;
}
.empty {
  padding: 45px;
  text-align: center;
  color: var(--muted);
}
</style>
