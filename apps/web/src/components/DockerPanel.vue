<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import type { Device, User } from "../api/types";
import { api } from "../api/client";
import { formatTime, hasPermission } from "../model";
import { diskBytes } from "../disk";
import {
  type Container,
  type DockerEnvironment,
  type DockerImage,
  type DockerNetwork,
  type DockerVolume,
  dockerKinds,
  dockerOperations,
  dockerError,
  environmentHints,
  deploymentIssue,
  formatDockerImage,
  sshHint,
  matchesContainer,
  stateLabel,
  healthLabel,
  summarizeDockerPorts,
} from "../docker";
import { useDockerActions } from "../composables/useDockerActions";
import AppTabs from "./ui/AppTabs.vue";
import AppIcon from "./ui/AppIcon.vue";
import AppOverlay from "./ui/AppOverlay.vue";
import DockerStacksPanel from "./DockerStacksPanel.vue";
import DockerDaemonConfigPanel from "./DockerDaemonConfigPanel.vue";
import type { ConfigCommand } from "../config-command";
import DockerDrawer from "./DockerDrawer.vue";
import DockerTableScroll from "./DockerTableScroll.vue";

const props = defineProps<{
  section?: string;
  device: Device;
  user: User;
}>();
const emit = defineEmits<{
  section: [name: string];
  terminal: [command?: ConfigCommand];
  task: [id: string];
  files: [path: string];
}>();
const base = "/devices/" + encodeURIComponent(props.device.id) + "/docker";
const canManage = computed(() =>
  hasPermission(props.user, "docker.manage", props.device.id),
);
const canFiles = computed(() =>
  hasPermission(props.user, "files.read", props.device.id),
);
const canReadTask = computed(() =>
  hasPermission(props.user, "tasks.read", props.device.id),
);
const tabs = (
  [
    "stacks",
    "containers",
    "images",
    "networks",
    "volumes",
    "daemon_config",
  ] as const
).map((id) => ({ id, label: dockerKinds[id] }));
const tab = ref(props.section ?? "containers");
watch(
  () => props.section,
  (value) => {
    tab.value = value ?? "containers";
  },
);
const env = ref<DockerEnvironment>();
let environmentRequest: Promise<DockerEnvironment> | undefined;
const notice = ref("");
const error = ref("");
const loading = ref(false);
const revision = ref(0);
const containers = shallowRef<Container[]>([]);
const images = shallowRef<DockerImage[]>([]);
const networks = shallowRef<DockerNetwork[]>([]);
const volumes = shallowRef<DockerVolume[]>([]);
const search = ref("");
const state = ref("");
const project = ref("");
const projects = computed(() =>
  [
    ...new Set(
      containers.value.flatMap((c) =>
        c.compose_project ? [c.compose_project] : [],
      ),
    ),
  ].sort(),
);
const portLimit = 2;
const expandedPorts = ref(new Set<string>());
const containerRows = computed(() =>
  containers.value.map((row) => ({
    row,
    ports: summarizeDockerPorts(row.ports),
  })),
);
const filtered = computed(() =>
  containerRows.value
    .filter(({ row }) =>
      matchesContainer(row, search.value, state.value, project.value),
    )
    .map(({ row, ports }) => {
      const expanded = expandedPorts.value.has(row.id);
      return {
        row,
        expanded,
        ports: expanded ? ports : ports.slice(0, portLimit),
        extra: ports.length - portLimit,
      };
    }),
);
function togglePorts(id: string) {
  if (!expandedPorts.value.delete(id)) expandedPorts.value.add(id);
}
const drawer = ref<{ row: Container; logs: boolean }>();
const removing = ref<Container>();
const force = ref(false);
const {
  run,
  retry,
  submit,
  locked,
  pending,
  message,
  warning,
  title,
  taskId,
  readFailed,
  readReceipt,
} = useDockerActions(
  base,
  props.user.id,
  canManage,
  canReadTask,
  () => revision.value++,
);

watch(
  [tab, revision],
  async ([page, version], [, previous], onCleanup) => {
    let current = true;
    onCleanup(() => {
      current = false;
    });
    loading.value = true;
    error.value = notice.value = "";
    try {
      if (props.device.connection_kind === "ssh") {
        notice.value = sshHint;
        return;
      }
      // Reuse the same capability check across resource tabs, including stored stacks.
      if (version !== previous) env.value = undefined;
      if (!env.value) {
        environmentRequest ??= api
          .request<DockerEnvironment>(base + "/environment")
          .finally(() => {
            environmentRequest = undefined;
          });
        const data = await environmentRequest;
        if (!current) return;
        env.value = data;
      }
      if (env.value.status !== "available") {
        notice.value = environmentHints[env.value.status];
        return;
      }
      if (page === "stacks" || page === "daemon_config") return;
      const path = base + "/" + page;
      if (page === "containers") {
        const data = await api.request<{ items: Container[] }>(path);
        if (!current) return;
        containers.value = data.items;
        if (!projects.value.includes(project.value)) project.value = "";
      } else if (page === "images") {
        const data = await api.request<{ items: DockerImage[] }>(path);
        if (current) images.value = data.items;
      } else if (page === "networks") {
        const data = await api.request<{ items: DockerNetwork[] }>(path);
        if (current) networks.value = data.items;
      } else {
        const data = await api.request<{ items: DockerVolume[] }>(path);
        if (current) volumes.value = data.items;
      }
    } catch (e) {
      if (!current) return;
      if (env.value?.status === "available") error.value = dockerError(e);
      else notice.value = dockerError(e);
    } finally {
      if (current) loading.value = false;
    }
  },
  { immediate: true },
);

function remove() {
  if (removing.value) run(removing.value, "remove", force.value);
  removing.value = undefined;
}
</script>
<template>
  <section class="panel docker" aria-label="Docker">
    <header class="line">
      <h2 class="line">
        <AppIcon name="container" :size="20" />Docker<span
          v-if="env?.status === 'available'"
          >Engine {{ env.engine_version || "—" }}</span
        >
      </h2>
      <span v-if="device.connection_kind !== 'ssh'" class="pill"
        >Agent {{ device.control_online ? "在线" : "离线" }} ·
        {{
          env ? "已返回引擎检测结果" : loading ? "检测中" : "未获取引擎状态"
        }}</span
      >
      <template v-if="env?.status === 'available'">
        <span v-if="env.socket_mode === 'rootful'" class="pill warn"
          >Rootful · 守护进程以 root 运行</span
        >
        <span v-else-if="env.socket_mode === 'rootless'" class="pill"
          >Rootless</span
        >
        <span
          >Compose
          <strong>{{ env.compose_version || "未检测到" }}</strong></span
        >
        <span
          >运行中 / 总数
          <strong
            >{{ env.running_count ?? "—" }} /
            {{ env.container_count ?? "—" }}</strong
          ></span
        >
        <span
          >镜像 <strong>{{ env.image_count ?? "—" }}</strong></span
        >
      </template>
      <span v-if="env"
        >Compose 目录
        <strong class="mono">{{
          env.stacks_dir ?? "默认（Agent 状态目录/stacks）"
        }}</strong></span
      >
      <button
        v-if="device.connection_kind !== 'ssh'"
        class="button secondary small"
        :disabled="loading"
        @click="revision++"
      >
        <AppIcon name="refresh" :size="14" />刷新
      </button>
    </header>
    <p v-if="notice" class="notice warning" role="status">{{ notice }}</p>
    <div
      v-if="retry && !pending && canManage"
      class="line feedback warn"
      role="alert"
    >
      {{ retry.force ? "强制" : "" }}{{ dockerOperations[retry.operation] }}容器
      · {{ retry.name }} 的提交结果未确认。
      <button class="text-button" @click="submit(retry)">按原请求重试</button>
    </div>
    <div
      v-else-if="message"
      class="line feedback"
      :class="{ warn: warning }"
      role="status"
    >
      <strong>{{ title }}</strong
      >{{ message }}
      <button
        v-if="taskId && canReadTask"
        class="text-button"
        @click="emit('task', taskId)"
      >
        查看任务
      </button>
      <button
        v-if="readFailed && canReadTask"
        class="text-button"
        @click="readReceipt"
      >
        重新读取回执
      </button>
    </div>
    <AppTabs
      v-if="device.connection_kind !== 'ssh'"
      :model-value="tab"
      @update:model-value="
        tab = $event;
        emit('section', $event);
      "
      :items="tabs"
      label="Docker 资源"
    />
    <DockerDaemonConfigPanel
      v-if="tab === 'daemon_config' && device.connection_kind !== 'ssh'"
      :device="device"
      :user="user"
      @terminal="emit('terminal', $event)"
    />
    <DockerStacksPanel
      v-else-if="tab === 'stacks' && device.connection_kind !== 'ssh'"
      :deployment-issue="
        notice || (!env ? '正在核对部署条件…' : deploymentIssue(env))
      "
      :device="device"
      :user="user"
      :key="JSON.stringify([user.permissions, user.device_scope, user.role])"
      :refresh-version="revision"
      :stacks-dir="env?.stacks_dir"
      @task="emit('task', $event)"
    />
    <template v-else-if="env?.status === 'available'">
      <div v-if="tab === 'containers'" class="filters line">
        <input
          type="search"
          aria-label="搜索容器"
          placeholder="搜索容器名、镜像或 Compose 项目"
          v-model="search"
        />
        <select aria-label="容器状态" v-model="state">
          <option value="">全部状态</option>
          <option value="running">运行中</option>
          <option value="stopped">已停止</option>
          <option value="restarting">重启中</option>
          <option value="other">其他</option>
        </select>
        <select aria-label="Compose 项目" v-model="project">
          <option value="">全部 Compose 项目</option>
          <option v-for="item in projects" :key="item" :value="item">
            {{ item }}
          </option>
        </select>
      </div>
      <p v-if="error" role="alert" class="empty">{{ error }}</p>
      <DockerTableScroll v-else-if="!loading">
        <table v-if="tab === 'containers'" aria-label="容器">
          <thead>
            <tr>
              <th>容器</th>
              <th>镜像</th>
              <th>状态</th>
              <th>端口</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="{ row, ports, extra, expanded } in filtered"
              :key="row.id"
            >
              <td class="container-cell">
                <div class="line">
                  <strong>{{ row.name }}</strong>
                  <span
                    v-if="row.health"
                    class="pill"
                    :class="{
                      ok: row.health === 'healthy',
                      bad: row.health === 'unhealthy',
                      warn: row.health === 'starting',
                    }"
                    >{{ healthLabel(row.health) }}</span
                  >
                </div>
                <span class="meta mono">{{ row.id.slice(0, 12) }}</span>
                <span
                  v-if="row.compose_project || row.compose_service"
                  class="project"
                  >{{
                    [row.compose_project, row.compose_service]
                      .filter(Boolean)
                      .join(" / ")
                  }}</span
                >
              </td>
              <td class="image-cell">
                <span class="mono image-name" :title="row.image">{{
                  formatDockerImage(row.image)
                }}</span>
              </td>
              <td>
                <span
                  class="pill"
                  :class="{
                    ok: row.state === 'running',
                    warn: row.state === 'restarting',
                    bad: row.state === 'dead',
                  }"
                  >{{ stateLabel(row.state) }}</span
                >
                <span
                  v-if="row.status && row.status !== row.state"
                  class="meta"
                  >{{ row.status }}</span
                >
              </td>
              <td class="ports-cell">
                <div v-if="ports.length" class="ports mono">
                  <div class="port-list">
                    <span
                      v-for="port in ports"
                      :key="port.title"
                      class="port-chip"
                      :class="port.kind"
                      :title="port.title"
                      >{{ port.label }}</span
                    >
                  </div>
                  <button
                    v-if="extra > 0"
                    type="button"
                    class="port-toggle"
                    :aria-expanded="expanded"
                    :aria-label="
                      expanded
                        ? `收起 ${row.name} 的端口`
                        : `展开 ${row.name} 的另外 ${extra} 个端口`
                    "
                    @click="togglePorts(row.id)"
                  >
                    {{ expanded ? "收起" : `+${extra}` }}
                  </button>
                </div>
                <template v-else>—</template>
              </td>
              <td class="actions-cell">
                <div class="line actions">
                  <button
                    class="text-button"
                    @click="drawer = { row, logs: false }"
                  >
                    详情
                  </button>
                  <button
                    class="text-button"
                    @click="drawer = { row, logs: true }"
                  >
                    日志
                  </button>
                  <template v-if="canManage">
                    <button
                      v-if="
                        ['created', 'exited', 'stopped'].includes(row.state)
                      "
                      class="text-button"
                      :disabled="locked"
                      @click="run(row, 'start')"
                    >
                      启动
                    </button>
                    <template
                      v-if="['running', 'restarting'].includes(row.state)"
                    >
                      <button
                        class="text-button"
                        :disabled="locked"
                        @click="run(row, 'stop')"
                      >
                        停止
                      </button>
                      <button
                        class="text-button"
                        :disabled="locked"
                        @click="run(row, 'restart')"
                      >
                        重启
                      </button>
                    </template>
                    <button
                      class="text-button delete"
                      :disabled="locked || row.state === 'removing'"
                      @click="
                        removing = row;
                        force = false;
                      "
                    >
                      删除
                    </button>
                  </template>
                </div>
              </td>
            </tr>
            <tr v-if="!filtered.length">
              <td class="empty" colspan="5">
                {{ containers.length ? "没有匹配的容器" : "暂无容器" }}
              </td>
            </tr>
          </tbody>
        </table>
        <table v-else-if="tab === 'images'" aria-label="镜像">
          <thead>
            <tr>
              <th>镜像标签 / ID</th>
              <th>大小</th>
              <th>关联容器</th>
              <th>创建时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="image in images" :key="image.id">
              <td class="image-cell">
                <span
                  v-for="tag in image.repo_tags"
                  :key="tag"
                  class="mono image-name"
                  :title="tag"
                  >{{ formatDockerImage(tag) }}</span
                >
                <template v-if="!image.repo_tags.length">无标签</template>
                <span class="meta mono" :title="image.id">{{
                  image.id.replace(/^sha256:/, "").slice(0, 12)
                }}</span>
              </td>
              <td class="nowrap">{{ diskBytes(image.size) }}</td>
              <td>{{ image.containers < 0 ? "—" : image.containers }}</td>
              <td class="nowrap">{{ formatTime(image.created_at) }}</td>
            </tr>
            <tr v-if="!images.length">
              <td class="empty" colspan="4">暂无镜像</td>
            </tr>
          </tbody>
        </table>
        <table v-else-if="tab === 'networks'" aria-label="网络">
          <thead>
            <tr>
              <th>网络</th>
              <th>驱动</th>
              <th>子网</th>
              <th>内部网络</th>
              <th>容器数</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="network in networks" :key="network.id">
              <td>
                {{ network.name }}<span class="meta">{{ network.scope }}</span>
              </td>
              <td>{{ network.driver }}</td>
              <td class="mono subnets">
                {{ network.subnets.join("\n") || "—" }}
              </td>
              <td>{{ network.internal ? "是" : "否" }}</td>
              <td>{{ network.container_count }}</td>
            </tr>
            <tr v-if="!networks.length">
              <td class="empty" colspan="5">暂无网络</td>
            </tr>
          </tbody>
        </table>
        <table v-else aria-label="存储卷">
          <thead>
            <tr>
              <th>存储卷</th>
              <th>驱动</th>
              <th>挂载点</th>
              <th>创建时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="volume in volumes" :key="volume.name">
              <td>
                {{ volume.name }}<span class="meta">{{ volume.scope }}</span>
              </td>
              <td>{{ volume.driver }}</td>
              <td class="mono">
                <span class="block">{{ volume.mountpoint || "—" }}</span>
                <button
                  v-if="canFiles && volume.mountpoint.startsWith('/')"
                  class="text-button nowrap"
                  @click="emit('files', volume.mountpoint)"
                >
                  打开文件管理
                </button>
              </td>
              <td class="nowrap">{{ formatTime(volume.created_at) }}</td>
            </tr>
            <tr v-if="!volumes.length">
              <td class="empty" colspan="4">暂无存储卷</td>
            </tr>
          </tbody>
        </table>
      </DockerTableScroll>
    </template>
    <p v-if="loading" role="status" class="empty">正在读取 Docker 数据…</p>
    <DockerDrawer
      v-if="drawer"
      :key="drawer.row.id + drawer.logs"
      :base="base"
      :row="drawer.row"
      :logs="drawer.logs"
      :can-files="canFiles"
      @close="drawer = undefined"
      @files="emit('files', $event)"
    />
    <AppOverlay
      v-if="removing && canManage"
      variant="modal"
      size="sm"
      label="删除容器"
      @close="removing = undefined"
    >
      <form class="remove" @submit.prevent="remove">
        <h2>删除容器 · {{ removing.name }}</h2>
        <span
          >{{ device.name }} · {{ removing.id.slice(0, 12) }} ·
          {{ stateLabel(removing.state) }}</span
        >
        <p>容器内未挂载的数据将被删除，保留挂载数据卷。</p>
        <label class="line"
          ><input type="checkbox" v-model="force" />强制删除运行中容器</label
        >
        <div class="line">
          <button
            class="button secondary"
            type="button"
            @click="removing = undefined"
          >
            取消
          </button>
          <button
            class="button danger-outline"
            :disabled="locked"
            type="submit"
          >
            {{ force ? "确认强制删除" : "确认删除" }}
          </button>
        </div>
      </form>
    </AppOverlay>
  </section>
</template>
<style scoped>
.docker,
.remove {
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}
.line {
  display: flex;
  align-items: center;
  gap: 8px 12px;
  flex-wrap: wrap;
}
header,
.filters {
  padding: 16px;
}
header {
  background: var(--surface-subtle);
  border-bottom: 1px solid var(--border);
}
header button {
  margin-left: auto;
}
h2,
strong {
  color: var(--text-primary);
}
h2,
p,
label,
input,
select {
  margin: 0;
}
h2 {
  font-size: var(--text-md);
}
h2 :deep(svg) {
  color: var(--accent);
}
header h2 span {
  font-weight: 500;
  font-size: var(--text-sm);
}
input,
select {
  width: auto;
  max-width: 100%;
  accent-color: var(--accent);
}
.filters input {
  flex: 1 1 240px;
}
.filters select {
  flex: 0 1 auto;
}
.feedback,
.project {
  background: var(--accent-soft);
  color: var(--accent);
}
.feedback {
  padding: 12px 16px;
}
.project,
.pill,
.meta,
.mono {
  font-size: var(--text-xs);
}
.project,
.pill {
  display: inline-flex;
  padding: 3px 8px;
  border-radius: var(--radius-pill);
}
.project,
.meta {
  margin-top: 4px;
}
.meta {
  display: block;
  color: var(--text-muted);
}
.pill {
  background: var(--surface-hover);
  color: var(--text-secondary);
  white-space: nowrap;
  align-items: center;
  gap: 5px;
}
.ok {
  color: var(--ok-fg);
  background: var(--ok-bg);
}
.ok::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ok-dot);
}
.warn {
  color: var(--warn-fg);
  background: var(--warn-bg);
}
.bad {
  color: var(--danger-fg);
  background: var(--danger-bg);
}
.text-button.delete {
  color: var(--danger-fg);
}
td {
  white-space: normal;
  max-width: 280px;
  min-width: 95px;
}
td:first-child {
  min-width: 146px;
}
.container-cell {
  width: 20%;
}
.container-cell .line {
  gap: 4px 6px;
}
.image-cell {
  width: 24%;
  min-width: 126px;
}
.image-cell:first-child {
  width: 48%;
}
.image-name {
  display: block;
  contain: inline-size;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 52ch;
  white-space: nowrap;
}
.subnets {
  white-space: pre;
}
.ports-cell {
  width: 1%;
  max-width: none;
}
.ports {
  display: flex;
  gap: 6px;
  align-items: flex-start;
  font-variant-numeric: tabular-nums;
}
.port-list {
  display: grid;
  justify-items: start;
  gap: 4px;
}
.port-chip,
.port-toggle {
  border-radius: var(--radius-pill);
  padding: 2px 7px;
  line-height: 18px;
  white-space: nowrap;
}
.port-chip {
  background: var(--surface-hover);
  color: var(--text-secondary);
}
.port-chip.published {
  background: var(--accent-soft);
  color: var(--accent-active);
}
.port-chip.exposed {
  color: var(--text-muted);
}
.port-toggle {
  min-width: 40px;
  border: 1px solid var(--accent-border);
  padding-block: 1px;
  background: var(--surface);
  color: var(--accent-hover);
  font-variant-numeric: tabular-nums;
}
.port-toggle:hover {
  background: var(--accent-soft-hover);
}
.actions-cell {
  min-width: 116px;
}
.actions button {
  padding-block: 4px;
}
.empty {
  text-align: center;
  color: var(--text-muted);
  padding: 32px 16px;
}
.remove {
  padding: 20px;
  display: grid;
  gap: 16px;
}
.remove div {
  justify-content: flex-end;
}
</style>
