<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { api } from "../api/client";
import { label, type Notice } from "../alerts";
import { formatTime } from "../model";
const props = defineProps<{ refresh: number }>();
const emit = defineEmits<{ open: [id?: string]; count: [n: number] }>();
type Inbox = {
  items: (Notice & { name: string })[];
  cursor: number;
  unread: number;
  unacknowledged: number;
  degraded: boolean;
};
const box = ref<Inbox>(),
  open = ref(false),
  failed = ref(false),
  root = ref<HTMLElement>();
// Collapse large bursts in a single minute, keeping every notification independently readable.
const groups = computed(() => {
  const batches = new Map<number, Inbox["items"]>();
  for (const notice of box.value?.items ?? []) {
    const slot = Math.floor(notice.at / 60000);
    if (!batches.has(slot)) batches.set(slot, []);
    batches.get(slot)!.push(notice);
  }
  return [...batches].map(([slot, items]) => ({
    slot,
    items,
    unread: items.filter((i) => !i.seen).length,
  }));
});
let disposed = false;
let seq = 0,
  timer = 0,
  failures = 0;
async function update(full = false) {
  clearTimeout(timer);
  const id = ++seq;
  if (document.hidden || disposed) return;
  const after = !full && !open.value ? box.value?.cursor : 0;
  try {
    const data = await api.request<Inbox>(
      "/notifications" + (after ? "?after=" + after : ""),
    );
    if (id !== seq) return;
    if (after && box.value && data.cursor >= after && data.items.length < 30)
      data.items = [...data.items.reverse(), ...box.value.items].slice(0, 30);
    else if (after) {
      void update(true);
      return;
    }
    box.value = data;
    failures = 0;
    failed.value = false;
    emit("count", data.unacknowledged);
  } catch {
    if (id === seq) {
      box.value = undefined;
      failures++;
      failed.value = true;
      emit("count", 0);
    }
  } finally {
    if (id === seq)
      timer = window.setTimeout(
        () => update(),
        15000 * 2 ** Math.min(failures, 3),
      );
  }
}
async function read(item?: Notice) {
  const cursor = box.value?.cursor;
  if (!cursor) return;
  try {
    await api.request("/notifications/read", {
      method: "POST",
      body: { v: 1, ...(item ? { id: item.id } : { through: cursor }) },
    });
    if (disposed) return;
    if (item) {
      open.value = false;
      emit("open", item.alert_id);
    }
  } catch {
    failed.value = true;
  }
  void update(true);
}
function toggle() {
  open.value = !open.value;
  if (open.value) void update(true);
}
function outside(event: Event) {
  if (!root.value?.contains(event.target as Node)) open.value = false;
}
function visibility() {
  void update(true);
}
document.addEventListener("visibilitychange", visibility);
document.addEventListener("pointerdown", outside);
watch(
  () => props.refresh,
  () => update(true),
  { immediate: true },
);
onBeforeUnmount(() => {
  disposed = true;
  seq++;
  clearTimeout(timer);
  document.removeEventListener("pointerdown", outside);
  document.removeEventListener("visibilitychange", visibility);
});
</script>
<template>
  <div class="alert-bell" ref="root" @keydown.esc="open = false">
    <button
      class="bell-button"
      aria-label="通知中心"
      :aria-expanded="open"
      @click="toggle"
    >
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path
          d="M5 10a7 7 0 1 1 14 0v3l2 4H3l2-4zM10 20a2.4 2.4 0 0 0 4 0M12 2v1"
        />
      </svg>
      <b v-if="box?.unread || failed || box?.degraded">{{
        failed || box?.degraded
          ? "!"
          : box && box.unread > 99
            ? "99+"
            : box?.unread
      }}</b>
    </button>
    <section v-if="open" class="bell-menu panel" aria-label="最近通知">
      <header>
        <strong>通知中心 · {{ box?.unread ?? 0 }} 未读</strong
        ><button class="text-button" :disabled="!box?.unread" @click="read()">
          全部已读
        </button>
      </header>
      <p v-if="failed || box?.degraded" class="notice warning">
        告警更新受限，请稍后刷新。
      </p>
      <p v-if="!box?.items.length" class="muted">暂无可见通知</p>
      <component
        v-for="g in groups"
        :key="g.slot"
        :is="g.items.length >= 3 ? 'details' : 'div'"
      >
        <summary v-if="g.items.length >= 3">
          {{ formatTime(g.slot * 60000) }} · {{ g.items.length }} 条通知，{{
            g.unread
          }}
          条未读
        </summary>
        <button
          v-for="item in g.items"
          :key="item.id"
          class="bell-item"
          @click="read(item)"
        >
          <i
            :class="[
              item.event === 'recovered'
                ? 'ok'
                : item.event === 'resolved'
                  ? 'resolved'
                  : item.severity,
              { seen: item.seen },
            ]"
          ></i>
          <span
            ><strong>{{ item.device_name }} · {{ label(item.event) }}</strong
            ><br />{{ item.name }} {{ item.label }}<br /><small>{{
              formatTime(item.at)
            }}</small></span
          >
        </button>
      </component>
      <button
        class="text-button"
        @click="
          open = false;
          emit('open');
        "
      >
        查看全部告警 →
      </button>
    </section>
  </div>
</template>
<style scoped>
.alert-bell {
  font-variant-numeric: tabular-nums;
  position: relative;
  flex: none;
}
.bell-button {
  position: relative;
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  color: var(--text-secondary);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--surface);
}
.bell-button:hover,
.bell-item:hover {
  background: var(--surface-hover);
}
.bell-button b {
  position: absolute;
  right: -6px;
  top: -6px;
  background: var(--danger-fg);
  color: #ffffff;
  border-radius: var(--radius-pill);
  padding: 1px 5px;
  font-size: var(--text-xs);
  font-weight: 600;
}
.bell-menu {
  position: absolute;
  top: 40px;
  right: 0;
  width: 360px;
  max-height: min(70vh, 540px);
  background: var(--surface);
  z-index: var(--z-popover, 50);
  overflow: auto;
  padding: 16px;
  box-shadow: var(--shadow-pop);
}
.bell-menu header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.bell-menu summary {
  cursor: pointer;
  font-size: 13px;
  color: var(--accent);
  padding: 9px 0;
}
.bell-item {
  display: flex;
  gap: 10px;
  padding: 12px 4px;
  background: none;
  border: none;
  border-top: 1px solid var(--border);
  width: 100%;
  line-height: 1.6;
  font-size: 13px;
  text-align: left;
  color: inherit;
  overflow-wrap: anywhere;
}
.bell-item i {
  width: 8px;
  height: 8px;
  margin-top: 6px;
  flex: none;
  border-radius: 50%;
  background: #ce861d;
}
.bell-item i.critical {
  background: #c84335;
}
.bell-item i.ok {
  background: var(--ok-dot);
}
.bell-item i.resolved {
  background: var(--accent);
}
.bell-item i.seen {
  background: #dce3e9;
}
.bell-item small {
  font-size: var(--text-xs);
  color: var(--muted);
}
@media (max-width: 800px) {
  .bell-menu {
    position: fixed;
    top: 64px;
    right: 12px;
    width: min(350px, calc(100vw - 24px));
  }
}
</style>
