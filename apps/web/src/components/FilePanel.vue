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
import FileTree from "./FileTree.vue";
const FileInspector = defineAsyncComponent(() => import("./FileInspector.vue"));
const FileSettings = defineAsyncComponent(() => import("./FileSettings.vue"));
const props = defineProps<{
  device: Device;
  user: User;
  start?: { path: string; mount: boolean };
}>();
const emit = defineEmits<{ install: []; consume: [] }>();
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
const root = computed(() =>
  roots.value.find((r) => r.id === route.value?.root_id),
);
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
const files = computed(() => rows.value.filter((r) => r.kind === "file"));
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
function clear() {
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
  if (e instanceof ApiError && [401, 403].includes(e.status)) reset();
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
    roots.value = granted.roots;
    favorites.value = fav.favorites;
    if (!roots.value.length) return;
    if (start && !start.mount) {
      await jump(start.path);
      return;
    }
    const first = start
      ? roots.value.find((r) => r.mount === start.path)
      : roots.value[0];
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
  if (!online.value || !roots.value.length || settings.value) return;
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
watch(online, () => void init());
onMounted(() => {
  void init();
  accessTimer = setInterval(verify, 5000);
});
onBeforeUnmount(() => {
  alive = false;
  generation++;
  seq++;
  clearInterval(accessTimer);
  clearTimeout(press);
});
async function jump(path: string) {
  const n = seq;
  try {
    const l = locate(roots.value, path.replace(/\/+$/, ""));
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
  if (row.kind === "file")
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
  <section class="panel explorer" aria-label="文件管理">
    <div class="top">
      <div>
        <h3>文件管理</h3>
        <span v-if="root" class="context"
          >{{ root.name }} ·
          {{
            root.actions.includes("upload") ? "允许上传新文件" : "只读"
          }}</span
        >
      </div>
      <div class="tools">
        <button
          v-if="isAdmin && online"
          class="button secondary small"
          @click="configure"
        >
          {{ settings ? "返回文件" : "目录授权" }}
        </button>
        <button
          v-if="online && !settings"
          class="button secondary small"
          @click="init"
        >
          重新连接目录
        </button>
      </div>
    </div>
    <div v-if="ssh" class="empty">
      <strong>文件管理需要 Linux Agent</strong>
      <p>
        当前设备使用 SSH 接入。安装 Agent 后可授权目录，文件操作不会自动切换到
        SSH。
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
      <p v-if="error" class="notice danger" role="alert">{{ error }}</p>
      <div v-if="!roots.length" class="empty">
        <strong>{{
          busy
            ? "正在连接目录…"
            : error
              ? "暂时无法访问文件"
              : "没有已授权的目录"
        }}</strong>
        <p v-if="!busy && !error">
          {{
            isAdmin
              ? "选择「目录授权」添加服务器上的已有目录，再将访问权限授予自己或协作者。"
              : "联系管理员申请访问指定目录。"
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
                  ><span>/</span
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
                  @search="refresh({ q: search })"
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
              <span v-if="selected.length">已选 {{ selected.length }} 项</span
              ><span role="status">{{ notice }}</span>
            </div>
            <div class="grid-wrap">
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
                    :class="{ checked: selected.includes(r) }"
                  >
                    <td>
                      <input
                        v-if="r.kind === 'file'"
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
                            fill="#f5bb49"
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
                    <td class="owner">{{ r.uid }} / {{ r.gid }}</td>
                    <td class="more">
                      <button
                        class="text-action"
                        :aria-label="'属性 ' + r.name"
                        @click="inspect(r)"
                      >
                        属性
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
      <FileInspector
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
