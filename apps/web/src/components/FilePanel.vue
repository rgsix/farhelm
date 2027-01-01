<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  ref,
  watch,
  onMounted,
  onBeforeUnmount,
  nextTick,
} from "vue";
import { api, ApiError } from "../api/client";
import type { Device, User } from "../api/types";
import { diskBytes } from "../disk";
import { formatTime } from "../model";
import { copyText } from "../clipboard";
import {
  join,
  parent,
  locate,
  message,
  fileBase,
  post,
  types,
  imageName,
  permission,
  type Folder,
  type Location,
  type Entry,
  type Listing,
} from "../files";
import {
  jobs,
  enqueue,
  streamPicker,
  memoryLimit,
  maxFile,
} from "../file-queue";
import type { Context } from "../file-changes";
const FileEditor = defineAsyncComponent(() => import("./FileEditor.vue"));
import FileActions from "./FileActions.vue";
const actions = ref<InstanceType<typeof FileActions>>();
import FileTransfers from "./FileTransfers.vue";
const FileUpload = defineAsyncComponent(() => import("./FileUpload.vue"));
import FileTree from "./FileTree.vue";
const FileInspector = defineAsyncComponent(() => import("./FileInspector.vue"));
const FileSettings = defineAsyncComponent(() => import("./FileSettings.vue"));
const props = defineProps<{
  device: Device;
  user: User;
  start?: { path: string; mount: boolean };
}>();
const emit = defineEmits<{
  install: [];
  consume: [];
  service: [unit: string];
}>();
const device = props.device.id,
  base = fileBase(device);
const ssh = props.device.connection_kind === "ssh",
  isAdmin = computed(() => props.user.role === "admin");
const online = computed(
  () => !ssh && props.device.control_online && !props.device.revoked_at,
);
type Route = Location & {
  q: string;
  sort: string;
  desc: boolean;
  hidden: boolean;
  offset: number;
  version?: string;
};
const initial = (loc: Location): Route => ({
  ...loc,
  q: "",
  sort: "name",
  desc: false,
  hidden: false,
  offset: 0,
});
const roots = ref<Folder[]>([]),
  favorites = ref<Location[]>([]),
  route = ref<Route>(),
  listing = ref<Listing>(),
  selected = ref<Entry[]>([]);
const back = ref<Route[]>([]),
  forward = ref<Route[]>([]);
const busy = ref(false),
  error = ref(""),
  notice = ref(""),
  settings = ref(false),
  drawer = ref(false),
  address = ref(""),
  input = ref<HTMLInputElement>(),
  editing = ref(false),
  search = ref("");
const inspector = ref<{ entry: Entry; path: string; preview: boolean }>();
const secure = location.protocol === "https:";
const grant = computed(() =>
  roots.value.find((r) => r.id === route.value?.root_id),
);
// Keep the original grant for the settings UI. All browser surfaces, including
// row menus, shortcuts and the inspector, share the transport-limited actions.
const root = computed<Folder | undefined>(() => {
  const folder = grant.value;
  return !folder || secure
    ? folder
    : { ...folder, actions: folder.actions.filter((a) => a === "read") };
});
const context = computed<Context | undefined>(() =>
  root.value
    ? { device, title: props.device.name, root: root.value }
    : undefined,
);
const drafts = ref<
    { c: Context; path: string; entry: Entry; key: string; dirty: boolean }[]
  >([]),
  activeDraft = ref("");

function editFile(entry: Entry, path = join(route.value!.path, entry.name)) {
  const c = context.value!;
  const key = c.root.id + "/" + path;
  if (!drafts.value.some((d) => d.key === key)) {
    if (drafts.value.length >= 5) {
      error.value = "最多同时编辑 5 个文件，请先关闭一个文件";
      return;
    }
    drafts.value.push({ c, path, entry, key, dirty: false });
  }
  inspector.value = undefined;
  activeDraft.value = key;
}
function hasDirty() {
  return drafts.value.some((d) => d.dirty);
}
function leave() {
  return (
    !hasDirty() || window.confirm("离开文件页将丢弃未保存的编辑，仍要离开？")
  );
}
function protect(e: Event) {
  if (!leave()) e.preventDefault();
}
function unload(e: BeforeUnloadEvent) {
  if (hasDirty()) {
    e.preventDefault();
    e.returnValue = true;
  }
}
function service(unit: string) {
  emit("service", unit);
}
function checkGrants(now: Folder[]) {
  drafts.value = drafts.value.filter((d) =>
    now.some(
      (r) =>
        r.id === d.c.root.id &&
        r.revision === d.c.root.revision &&
        r.actions.includes("write") &&
        r.actions.includes("preview"),
    ),
  );
}
const current = computed<Location | undefined>(() =>
  route.value
    ? { root_id: route.value.root_id, path: route.value.path }
    : undefined,
);
const absolute = computed(() =>
  join(root.value?.path ?? "", current.value?.path ?? ""),
);
const crumbs = computed(
  () => current.value?.path.split("/").filter(Boolean) ?? [],
);
const marked = computed(() =>
  favorites.value.some(
    (f) => f.root_id === root.value?.id && f.path === current.value?.path,
  ),
);
const rows = computed(() => listing.value?.entries ?? []);
const files = computed(() =>
  rows.value.filter((r) => r.kind === "file" || r.kind === "dir"),
);
const preview = computed(() => root.value?.actions.includes("preview"));
const columns = [
  ["name", "名称"],
  ["kind", "类型"],
  ["size", "大小"],
  ["modified", "修改时间"],
] as const;
let alive = true,
  seq = 0,
  generation = 0,
  accessTimer: ReturnType<typeof setInterval>,
  press: ReturnType<typeof setTimeout>,
  held = false;
const picked = ref<File[]>([]),
  picker = ref<HTMLInputElement>(),
  drag = ref(false);
const canUpload = computed(
  () =>
    root.value?.actions.includes("upload") &&
    !!listing.value &&
    !settings.value,
);
const canDownload = computed(
  () =>
    root.value?.actions.includes("download") &&
    !!listing.value &&
    !settings.value,
);
function choose(list?: FileList | null) {
  drag.value = false;
  if (!list?.length) return;
  if (!canUpload.value) {
    error.value = "当前目录不允许上传";
    return;
  }
  if (location.protocol !== "https:") {
    error.value = "请通过 HTTPS 管理页面上传文件";
    return;
  }
  if (list.length > 20) {
    error.value = "一次最多选择 20 个文件";
    return;
  }
  picked.value = Array.from(list);
  if (picker.value) picker.value.value = "";
}
async function download(entries: Entry[]) {
  if (!current.value || !root.value || !canDownload.value) return;
  const n = seq;
  error.value = "";
  const loc = { ...current.value },
    revision = root.value.revision;
  try {
    if (location.protocol !== "https:")
      throw Error("请通过 HTTPS 管理页面下载文件");
    if (entries.some((e) => e.size > maxFile))
      throw Error("单文件下载上限为 512 MiB");
    if (entries.length > 20) throw Error("每次最多下载 20 个文件");
    let save: FileSystemFileHandle | undefined;
    if (entries.some((e) => e.size > memoryLimit)) {
      if (entries.length !== 1)
        throw Error("超过 64 MiB 的文件需要单独选择本地保存位置");
      const pick = streamPicker();
      if (!pick)
        throw Error(
          "当前浏览器下载上限为 64 MiB，大文件需要支持流式保存的浏览器",
        );
      save = await pick.call(window, { suggestedName: entries[0].name });
    }
    if (seq !== n || !alive) return;
    enqueue(
      entries.map((e) => ({
        device,
        revision,
        loc,
        name: e.name,
        size: e.size,
        version: e.version,
        save,
      })),
    );
    inspector.value = undefined;
    selected.value = [];
  } catch (e) {
    if (n === seq && !(e instanceof DOMException && e.name === "AbortError"))
      error.value = message(e);
  }
}
watch(
  () =>
    jobs.filter(
      (j) =>
        j.device === device && j.phase === "done" && j.direction === "upload",
    ).length,
  (n, old) => {
    if (
      n > old &&
      !inspector.value &&
      !picked.value.length &&
      !settings.value &&
      online.value &&
      current.value
    )
      void refresh();
  },
);
function clear() {
  picked.value = [];
  drag.value = false;
  seq++;
  inspector.value = undefined;
  listing.value = undefined;
  selected.value = [];
  notice.value = "";
  editing.value = false;
  address.value = "";
  busy.value = false;
}
function reset() {
  generation++;
  clear();
  roots.value = [];
  favorites.value = [];
  route.value = undefined;
  back.value = [];
  forward.value = [];
  drawer.value = false;
  search.value = "";
  settings.value = false;
}
function problem(e: unknown) {
  if (e instanceof ApiError && [401, 403].includes(e.status)) {
    checkGrants([]);
    reset();
  }
  error.value = message(e);
}
async function load(next: Route, push = false) {
  if (!online.value || !alive) return;
  if (push && route.value) {
    back.value = [...back.value.slice(-39), { ...route.value }];
    forward.value = [];
  }
  clear();
  error.value = "";
  drawer.value = false;
  route.value = next;
  busy.value = true;
  search.value = next.q;
  const n = seq;
  try {
    const page = await post<Listing>(device, "list", next);
    if (n !== seq || !alive) return;
    listing.value = page;
  } catch (e) {
    if (n === seq) problem(e);
  } finally {
    if (n === seq) busy.value = false;
  }
}
function visit(l: Location) {
  return load(initial(l), true);
}
function move(dir: number) {
  const from = dir === 1 ? forward : back,
    to = dir === 1 ? back : forward;
  const next = from.value.pop();
  if (next && route.value) {
    to.value.push({ ...route.value });
    void load(next);
  }
}
function refresh(update: Partial<Route> = {}) {
  if (route.value)
    return load({ ...route.value, version: undefined, offset: 0, ...update });
}
function page(dir: number) {
  if (!route.value || !listing.value) return;
  void load({
    ...route.value,
    version: listing.value.version,
    offset: Math.max(0, route.value.offset + dir * 50),
  });
}
async function configure() {
  settings.value = !settings.value;
  if (!settings.value) await init();
}
async function init() {
  const start = props.start;
  if (start) emit("consume");
  reset();
  error.value = "";
  if (!online.value) return;
  const n = generation;
  busy.value = true;
  try {
    const [granted, fav] = await Promise.all([
      api.request<{ roots: Folder[] }>(base + "/roots"),
      api.request<{ favorites: Location[] }>(base + "/favorites"),
    ]);
    if (!alive || n !== generation) return;
    checkGrants(granted.roots);
    roots.value = granted.roots;
    favorites.value = fav.favorites;
    if (!roots.value.length) return;
    if (start && !start.mount) {
      await jump(start.path);
      return;
    }
    const first = start
      ? roots.value.find((r) => r.mount === start.path)
      : (roots.value.find((r) => r.builtin) ?? roots.value[0]);
    if (!first) {
      error.value = "当前挂载点下没有已授权的目录。可在目录栏选择其他位置。";
      drawer.value = true;
      return;
    }
    await load(initial({ root_id: first.id, path: "" }));
  } catch (e) {
    if (n === generation) problem(e);
  } finally {
    if (n === generation && !route.value) busy.value = false;
  }
}
async function verify() {
  if (
    !online.value ||
    (!roots.value.length && !drafts.value.length) ||
    (settings.value && !drafts.value.length)
  )
    return;
  const n = generation;
  try {
    const { roots: now } = await api.request<{ roots: Folder[] }>(
      base + "/roots",
    );
    if (
      alive &&
      n === generation &&
      JSON.stringify(roots.value) !== JSON.stringify(now)
    )
      await init();
  } catch (e) {
    if (n === generation) {
      reset();
      problem(e);
    }
  }
}
watch(online, () => {
  if (props.device.revoked_at) checkGrants([]);
  void init();
});
onMounted(() => {
  void init();
  window.addEventListener("beforeunload", unload);
  window.addEventListener("farhelm:leaving-files", protect);
  accessTimer = setInterval(verify, 5000);
});
onBeforeUnmount(() => {
  alive = false;
  generation++;
  seq++;
  clearInterval(accessTimer);
  window.removeEventListener("beforeunload", unload);
  window.removeEventListener("farhelm:leaving-files", protect);
  clearTimeout(press);
});
async function jump(path: string) {
  const n = seq;
  try {
    const l = locate(roots.value, path);
    if (!l.path) return visit(l);
    const { entry } = await post<{ entry: Entry }>(device, "stat", l);
    if (!alive || seq !== n) return;
    if (entry.kind === "dir") await visit(l);
    else {
      const dir = { ...l, path: parent(l.path) };
      await visit(dir);
      if (alive && seq === n + 1 && listing.value) inspect(entry, true);
    }
  } catch (e) {
    if (seq === n) {
      busy.value = false;
      problem(e);
      if (!route.value) drawer.value = true;
    }
  }
}
async function edit() {
  address.value = absolute.value;
  editing.value = true;
  await nextTick();
  input.value?.select();
}
async function favorite() {
  const saved = current.value,
    n = seq;
  if (!saved) return;
  const add = !marked.value;
  try {
    await api.request(base + "/favorites", {
      method: "PUT",
      body: { v: 1, ...saved, favorite: add },
    });
    if (n === seq)
      favorites.value = add
        ? [...favorites.value, saved]
        : favorites.value.filter(
            (f) => !(f.path === saved.path && f.root_id === saved.root_id),
          );
  } catch (e) {
    if (n === seq) problem(e);
  }
}
async function copy() {
  try {
    await copyText(absolute.value);
    notice.value = "路径已复制";
  } catch {
    void edit();
  }
}
function sort(by: string) {
  void refresh({
    sort: by,
    desc:
      route.value?.sort === by
        ? !route.value.desc
        : by === "size" || by === "modified",
  });
}
function inspect(row: Entry, read = false) {
  inspector.value = {
    entry: row,
    path: join(route.value!.path, row.name),
    preview: read && !!preview.value && row.kind === "file",
  };
}
function open(row: Entry) {
  if (held) {
    held = false;
    return;
  }
  if (row.kind === "dir")
    return visit({
      root_id: root.value!.id,
      path: join(route.value!.path, row.name),
    });
  inspect(row, true);
}
function longPress(row: Entry) {
  held = false;
  clearTimeout(press);
  if (row.kind === "file" || row.kind === "dir")
    press = setTimeout(() => {
      held = true;
      selected.value = selected.value.includes(row)
        ? selected.value.filter((r) => r !== row)
        : [...selected.value, row];
    }, 550);
}
function cancelPress() {
  clearTimeout(press);
}
function title(r: Entry) {
  return r.kind === "file"
    ? imageName(r.name)
      ? "图片"
      : r.name.includes(".")
        ? r.name.split(".").pop()?.toUpperCase().slice(0, 10)
        : "文件"
    : types[r.kind];
}
</script>
<template>
  <section
    class="panel explorer"
    aria-label="文件管理"
    :class="{ drag }"
    @dragover.prevent="drag = !!canUpload"
    @dragleave.self="drag = false"
    @dragend="drag = false"
    @drop.prevent="choose($event.dataTransfer?.files)"
  >
    <input
      hidden
      type="file"
      multiple
      ref="picker"
      aria-label="选择上传文件"
      @change="choose(picker?.files)"
    />
    <div class="top">
      <div>
        <h3>文件管理</h3>
        <span v-if="root" class="context"
          >{{ root.name }} · 授权范围
          {{
            grant?.actions.includes("write")
              ? "允许修改"
              : grant?.actions.includes("upload")
                ? "允许上传新文件"
                : grant?.actions.some((a) =>
                      ["backup", "permissions", "delete", "purge"].includes(a),
                    )
                  ? "按授权操作"
                  : "只读"
          }}</span
        >
      </div>
      <div class="tools">
        <button
          v-if="canUpload"
          class="button primary small"
          title="也可以拖放文件到此处"
          @click="picker?.click()"
        >
          ↑ 上传文件
        </button>
        <button
          v-if="canDownload"
          class="button secondary small"
          :disabled="
            !selected.length || selected.some((r) => r.kind !== 'file')
          "
          title="仅支持下载普通文件"
          @click="download(selected)"
        >
          下载所选{{ selected.length ? " (" + selected.length + ")" : "" }}
        </button>
        <button
          v-if="isAdmin && online"
          class="button secondary small"
          @click="configure"
        >
          {{ settings ? "返回文件" : "目录授权" }}
        </button>
        <button
          v-if="online && !settings && (!root || error)"
          class="button secondary small"
          @click="init"
        >
          重新连接目录
        </button>
      </div>
    </div>
    <div v-if="drafts.length" class="tools draft-list">
      <button
        v-for="d in drafts"
        :key="d.key"
        :title="join(d.c.root.path, d.path)"
        class="button small secondary"
        @click="activeDraft = d.key"
      >
        {{ d.dirty ? "● " : "" }}{{ d.entry.name }}
      </button>
    </div>
    <FileEditor
      v-for="d in drafts"
      :key="d.key"
      :active="activeDraft === d.key"
      :online="
        online &&
        roots.some(
          (r) => r.id === d.c.root.id && r.revision === d.c.root.revision,
        )
      "
      :admin="isAdmin"
      :c="d.c"
      :path="d.path"
      :entry="d.entry"
      @saved="refresh()"
      @service="service"
      @minimize="activeDraft = ''"
      @close="drafts = drafts.filter((item) => item.key !== d.key)"
      @dirty="d.dirty = $event"
    />
    <div v-if="ssh" class="empty">
      <strong>文件管理需要 Linux Agent</strong>
      <p>
        当前设备使用 SSH 接入。安装新版 Agent
        后可浏览服务器根目录，文件操作不会自动切换到 SSH。
      </p>
      <button class="button primary" v-if="isAdmin" @click="emit('install')">
        安装 Agent
      </button>
    </div>
    <p v-else-if="!online" class="empty">
      Agent 已离线。重新连接后才能读取文件。
    </p>
    <FileSettings
      v-else-if="settings"
      :device="device"
      :user-id="user.id"
      class="settings"
      @changed="init"
    />
    <template v-else>
      <p
        v-if="!secure && grant?.actions.some((a) => a !== 'read')"
        class="notice warning"
        role="status"
      >
        当前通过 HTTP 访问，仅可浏览目录和查看属性。请从 HTTPS
        管理入口打开此页，再预览、传输、修改文件或查看历史版本和回收站。
      </p>
      <p v-if="error" class="notice danger" role="alert">{{ error }}</p>
      <div v-if="!roots.length" class="empty">
        <strong>{{
          busy
            ? "正在连接目录…"
            : error
              ? "暂时无法访问文件"
              : "暂无可访问的目录"
        }}</strong>
        <p v-if="!busy && !error">
          {{
            isAdmin
              ? "升级 Agent 后默认支持浏览服务器根目录，也可在「目录授权」中手动添加已有目录。"
              : "新版 Agent 默认支持浏览服务器根目录。请联系管理员核对 Agent 版本、设备范围和文件权限。"
          }}
        </p>
      </div>
      <div v-else class="layout">
        <aside :class="{ shown: drawer }">
          <h4>常用目录</h4>
          <button
            v-for="f in favorites"
            :key="f.root_id + f.path"
            class="favorite"
            :title="f.path"
            @click="visit(f)"
          >
            ★　{{
              f.path.split("/").pop() ||
              roots.find((r) => r.id === f.root_id)?.name
            }}
          </button>
          <p v-if="!favorites.length" class="hint">点击路径旁的星标收藏</p>
          <h4>授权目录</h4>
          <FileTree
            v-for="r in roots"
            :key="r.id + r.revision"
            :device="device"
            :selected="current"
            :label="r.name"
            :depth="0"
            :loc="{ root_id: r.id, path: '' }"
            @open="visit"
          />
        </aside>
        <div class="listing">
          <div class="bar">
            <button class="mobile" @click="drawer = !drawer">目录</button>
            <button
              aria-label="后退"
              :disabled="!back.length"
              @click="move(-1)"
            >
              ←
            </button>
            <button
              aria-label="前进"
              :disabled="!forward.length"
              @click="move(1)"
            >
              →
            </button>
            <button
              aria-label="上一级"
              :disabled="!current?.path"
              @click="visit({ root_id: root!.id, path: parent(current!.path) })"
            >
              ↑
            </button>
            <template v-if="root && current">
              <input
                v-if="editing"
                ref="input"
                v-model="address"
                aria-label="输入完整路径"
                @keydown.enter="jump(address)"
                @keydown.esc="editing = false"
                @blur="editing = false"
              />
              <div
                v-else
                class="crumbs"
                title="点击空白处输入完整路径"
                @click.self="edit"
              >
                <button @click="visit({ root_id: root.id, path: '' })">
                  {{ root.path }}
                </button>
                <template v-for="(part, i) in crumbs" :key="i"
                  ><span v-if="i > 0 || root.path !== '/'">/</span
                  ><button
                    @click="
                      visit({
                        root_id: root!.id,
                        path: crumbs.slice(0, i + 1).join('/'),
                      })
                    "
                  >
                    {{ part }}
                  </button></template
                >
              </div>
              <button
                v-if="!editing"
                aria-label="输入路径"
                title="输入路径"
                @click="edit"
              >
                ✎
              </button>
              <button
                :aria-label="marked ? '取消收藏' : '收藏当前目录'"
                :class="{ star: marked }"
                @click="favorite"
              >
                {{ marked ? "★" : "☆" }}
              </button>
              <button title="复制路径" aria-label="复制当前路径" @click="copy">
                ⧉
              </button>
              <button title="刷新" aria-label="刷新当前目录" @click="refresh()">
                ↻
              </button>
            </template>
          </div>
          <template v-if="route">
            <div class="actions">
              <form @submit.prevent="refresh({ q: search })">
                <input
                  type="search"
                  v-model="search"
                  placeholder="搜索当前目录"
                  aria-label="搜索当前目录"
                  maxlength="160"
                  @search="!search && refresh({ q: search })"
                /><button>搜索</button>
              </form>
              <label
                ><input
                  type="checkbox"
                  :checked="route.hidden"
                  @change="refresh({ hidden: !route!.hidden })"
                />
                隐藏文件</label
              >
              <label class="mobile sort-mobile"
                >排序
                <select
                  aria-label="排序依据"
                  :value="route.sort"
                  @change="sort(($event.target as HTMLSelectElement).value)"
                >
                  <option
                    v-for="[key, label] in columns"
                    :key="key"
                    :value="key"
                  >
                    {{ label }}
                  </option>
                </select>
                <button aria-label="切换排序方向" @click="sort(route.sort)">
                  {{ route.desc ? "降序 ↓" : "升序 ↑" }}
                </button></label
              >
              <span v-if="selected.length">已选 {{ selected.length }} 项</span
              ><span role="status">{{ notice }}</span>
            </div>
            <FileActions
              v-if="context"
              :key="context.root.id + context.root.revision"
              ref="actions"
              :c="context"
              :selected="selected"
              :folder="route.path"
              @changed="refresh()"
              @notice="notice = $event"
              @inspect="inspect($event)"
              @edit="editFile($event)"
              @download="download([$event])"
              @open="open"
            />
            <div
              class="grid-wrap"
              tabindex="0"
              @keydown="actions?.key($event)"
              @contextmenu="actions?.context($event)"
            >
              <table aria-label="文件列表">
                <thead>
                  <tr>
                    <th>
                      <input
                        type="checkbox"
                        aria-label="全选当前页文件"
                        :disabled="!files.length"
                        :checked="
                          !!files.length && files.length === selected.length
                        "
                        @change="
                          selected =
                            selected.length === files.length ? [] : [...files]
                        "
                      />
                    </th>
                    <th v-for="[key, text] in columns" :key="key" :class="key">
                      <button @click="sort(key)">
                        {{ text }}
                        {{
                          route.sort === key ? (route.desc ? "↓" : "↑") : " "
                        }}
                      </button>
                    </th>
                    <th class="mode">权限</th>
                    <th class="owner">用户 / 组</th>
                    <th class="more">操作</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="r in rows"
                    :key="r.name"
                    tabindex="0"
                    @contextmenu.stop="actions?.context($event, r)"
                    @keydown.stop="actions?.key($event, r)"
                    :class="{ checked: selected.includes(r) }"
                  >
                    <td>
                      <input
                        v-if="r.kind === 'file' || r.kind === 'dir'"
                        type="checkbox"
                        :aria-label="'选择 ' + r.name"
                        :value="r"
                        v-model="selected"
                      />
                    </td>
                    <td class="name">
                      <button
                        class="entry"
                        :title="r.name"
                        @click="open(r)"
                        @pointerdown="longPress(r)"
                        @pointerup="cancelPress"
                        @pointercancel="cancelPress"
                        @pointerleave="cancelPress"
                      >
                        <svg
                          v-if="r.kind === 'dir'"
                          viewBox="0 0 24 24"
                          aria-hidden="true"
                          class="folder"
                        >
                          <path
                            d="M2 6a2 2 0 0 1 2-2h6l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"
                          />
                          <path
                            d="M2 10h20v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"
                            fill="var(--warn-border)"
                          />
                        </svg>
                        <svg
                          v-else
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.6"
                          aria-hidden="true"
                          :class="{ blocked: r.kind !== 'file' }"
                        >
                          <path d="M5 3h9l5 5v13H5zM14 3v5h5M8 12h8M8 16h6" />
                        </svg>
                        <span
                          ><bdi>{{ r.name }}</bdi
                          ><small class="mobile"
                            >{{
                              r.kind === "file"
                                ? diskBytes(r.size) + " · "
                                : ""
                            }}{{ formatTime(r.modified) }}</small
                          ></span
                        >
                      </button>
                    </td>
                    <td class="kind">{{ title(r) }}</td>
                    <td class="size">
                      {{ r.kind === "file" ? diskBytes(r.size) : "—" }}
                    </td>
                    <td class="modified">{{ formatTime(r.modified) }}</td>
                    <td class="mode mono" :title="permission(r.mode)">
                      {{ permission(r.mode).slice(0, 4) }}
                    </td>
                    <td
                      class="owner"
                      :title="
                        (r.user_name ?? r.uid) +
                        ' / ' +
                        (r.group_name ?? r.gid) +
                        ' · UID ' +
                        r.uid +
                        ' / GID ' +
                        r.gid
                      "
                    >
                      <bdi>{{ r.user_name ?? r.uid }}</bdi> /
                      <bdi>{{ r.group_name ?? r.gid }}</bdi>
                    </td>
                    <td class="more">
                      <button
                        v-if="r.kind === 'file' && canDownload"
                        class="text-action"
                        :aria-label="'下载 ' + r.name"
                        :disabled="r.size > maxFile"
                        :title="
                          r.size > maxFile
                            ? '超过单文件 512 MiB 上限'
                            : '下载文件'
                        "
                        @click="download([r])"
                      >
                        下载
                      </button>
                      <button
                        class="text-action attribute"
                        :aria-label="'属性 ' + r.name"
                        @click="inspect(r)"
                      >
                        属性
                      </button>
                      <button
                        class="text-action"
                        :aria-label="'更多 ' + r.name"
                        title="更多操作"
                        @click="actions?.context($event, r)"
                      >
                        •••
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
              <p v-if="busy || !rows.length" class="empty">
                {{
                  busy
                    ? "正在读取目录…"
                    : error
                      ? "读取未完成"
                      : route.q
                        ? "没有匹配的项目"
                        : "此目录没有可见项目"
                }}
              </p>
            </div>
            <p v-if="listing?.partial" class="notice warning">
              本次扫描达到上限，或部分名称无法安全显示。仅对已读取的项目排序和统计。
            </p>
            <footer v-if="listing">
              <span
                >{{ listing.total }} 个项目 · 可用空间
                {{ diskBytes(listing.free) }}</span
              >
              <div v-if="listing.total > 50" class="tools">
                <button :disabled="!route.offset" @click="page(-1)">
                  上一页</button
                >{{ route.offset + 1 }}–{{ route.offset + rows.length
                }}<button
                  :disabled="route.offset + rows.length >= listing.total"
                  @click="page(1)"
                >
                  下一页
                </button>
              </div>
            </footer>
          </template>
        </div>
      </div>
      <FileTransfers :device="device" :roots="roots" />
      <FileUpload
        @replace="actions?.task('replace', $event)"
        v-if="picked.length && root && current && listing"
        :files="picked"
        :device="device"
        :device-name="props.device.name"
        :root="root"
        :loc="current"
        :free="listing.free"
        @close="picked = []"
      />
      <FileInspector
        @edit="editFile($event, inspector!.path)"
        @download="download([$event])"
        v-if="inspector && root"
        v-bind="inspector"
        :device="device"
        :root="root"
        @close="inspector = undefined"
      />
    </template>
  </section>
</template>
<style scoped src="./file-panel.css"></style>
