import { ApiError } from "./api/client";
import type { Task } from "./api/types";
import { statusLabels } from "./model";

export interface DockerEnvironment {
  status: "available" | "not_installed" | "permission_denied" | "unreachable";
  socket_mode: "rootless" | "rootful" | null;
  engine_version: string | null;
  api_version: string | null;
  compose_version: string | null;
  stacks_dir?: string | null;
  running_count?: number;
  container_count?: number;
  image_count?: number;
  message?: string;
}
export interface Container {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  created_at: number;
  ports: string[];
  compose_project: string | null;
  compose_service: string | null;
  managed: boolean;
  health: string | null;
}
export interface ContainerDetail extends Container {
  mounts: { type: string; source: string; destination: string; rw: boolean }[];
  networks: string[];
  restart_policy: string;
  started_at: number | null;
  env: string[];
}
export interface DockerLogs {
  text: string;
  truncated: boolean;
}
export interface DockerImage {
  id: string;
  repo_tags: string[];
  size: number;
  created_at: number;
  containers: number;
}
export interface DockerNetwork {
  id: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  subnets: string[];
  container_count: number;
}
export interface DockerVolume {
  name: string;
  driver: string;
  mountpoint: string;
  created_at: number | null;
  scope: string;
}

export const dockerKinds = {
  daemon_config: "守护进程配置",
  stacks: "服务栈",
  stack: "服务栈详情",
  stack_revision: "服务栈历史版本",
  registries: "私有镜像仓库",
  environment: "环境",
  containers: "容器",
  detail: "容器详情",
  logs: "容器日志",
  images: "镜像",
  networks: "网络",
  volumes: "存储卷",
};
export const dockerOperations = {
  start: "启动",
  stop: "停止",
  restart: "重启",
  remove: "删除",
};
export type DockerOperation = keyof typeof dockerOperations;
export const dockerResults = {
  done: "操作完成",
  failed: "操作失败",
  not_sent: "未发送到 Docker",
  unknown: "结果不确定，请先核对容器状态和原任务回执，避免重复操作。",
};
export type DockerTask = Extract<Task, { action: "docker.container" }>;
export function dockerTitle(
  task: Pick<DockerTask, "operation" | "container_id" | "force">,
) {
  const id = task.container_id;
  return (
    (task.force ? "强制" : "") +
    dockerOperations[task.operation] +
    "容器 · " +
    (/^[a-f\d]{64}$/i.test(id) ? id.slice(0, 12) : id)
  );
}
export function dockerOutcome(task: Pick<DockerTask, "status" | "result">) {
  if (task.status === "UNKNOWN") return dockerResults.unknown;
  return task.result
    ? dockerResults[task.result.docker_result]
    : statusLabels[task.status];
}
export const environmentHints = {
  not_installed: "未检测到 Docker，请确认已安装 Docker Engine 并已启动服务。",
  permission_denied: "Agent 无权访问 Docker，请检查运行账号的套接字权限。",
  unreachable: "无法连接 Docker，请检查守护进程和套接字路径。",
};
export function deploymentIssue(env: DockerEnvironment) {
  if (env.status !== "available")
    return environmentHints[env.status] ?? "未能确认 Docker 状态。";
  return !env.compose_version
    ? "未检测到 Docker Compose，请先安装 Compose 插件。"
    : "";
}
export const sshHint = "纯 SSH 设备不支持 Docker 管理，请先接入 Agent。";
const errors: Record<string, string> = {
  DOCKER_CONFIG_AGENT_UPDATE_REQUIRED:
    "当前连接未提供守护进程配置读取能力。请检查 Agent 支持的功能。",
  DOCKER_CONFIG_PERMISSION_DENIED:
    "Agent 无读取权限，请检查配置文件和目录权限。",
  DOCKER_CONFIG_TOO_LARGE: "配置文件超过 64 KiB，请在终端手动检查。",
  DOCKER_CONFIG_UNSAFE_PATH:
    "配置路径不安全，请检查符号链接、硬链接和文件类型。",
  DOCKER_CONFIG_INVALID_UTF8:
    "配置文件不是有效的 UTF-8 文本，请在终端检查编码。",
  DOCKER_CONFIG_READ_FAILED: "读取守护进程配置失败，请检查路径和权限。",
  DOCKER_AGENT_REQUIRED: sshHint,
  DOCKER_AGENT_UPDATE_REQUIRED:
    "当前连接不支持此 Docker 操作，请检查 Agent 支持的功能。",
  DOCKER_PERMISSION_DENIED: environmentHints.permission_denied,
  DOCKER_NOT_INSTALLED: environmentHints.not_installed,
  DOCKER_UNREACHABLE: environmentHints.unreachable,
  DOCKER_NOT_FOUND: "容器已不存在，请刷新列表。",
  DOCKER_OUTPUT_LIMIT: "Docker 返回的数据过大，请减少读取量后重试。",
  DOCKER_BUSY: "Docker 或 Agent 正忙，请稍后重试。",
  DOCKER_TIMEOUT: "Docker 响应超时，请检查服务状态后重试。",
  DOCKER_READ_FAILED: "读取 Docker 数据失败，请检查服务状态后重试。",
  INVALID_DOCKER_DATA: "Docker 返回的数据格式异常，请检查 Agent 版本。",
};
export function dockerError(e: unknown) {
  if (typeof e === "string" && Object.hasOwn(errors, e)) return errors[e];
  if (e instanceof ApiError && e.code && Object.hasOwn(errors, e.code))
    return errors[e.code];
  if (e instanceof ApiError && !e.status) return "连接失败，请检查网络后刷新。";
  return e instanceof Error ? e.message : "读取 Docker 数据失败";
}

const states: Record<string, string> = {
  running: "运行中",
  restarting: "重启中",
  exited: "已停止",
  stopped: "已停止",
  paused: "已暂停",
  created: "已创建",
  removing: "删除中",
  dead: "异常退出",
};
export function stateLabel(state: string) {
  return Object.hasOwn(states, state) ? states[state] : state || "未知";
}
export function healthLabel(health: string) {
  return health === "healthy"
    ? "健康"
    : health === "unhealthy"
      ? "不健康"
      : health === "starting"
        ? "检查中"
        : health;
}

export function formatDockerImage(image: string) {
  return image.replace(/^docker\.io\/(?:library\/)?/, "");
}

interface DockerPort {
  kind: "published" | "exposed" | "unknown";
  label: string;
  title: string;
}

export function summarizeDockerPorts(ports: string[]): DockerPort[] {
  const published = new Map<string, DockerPort>();
  const exposed: DockerPort[] = [];
  const unknown: DockerPort[] = [];
  for (const raw of new Set(ports)) {
    const mapping = raw.match(
      /^(?:(\[[\da-f:.]+\]|(?:\d{1,3}\.){3}\d{1,3}|::):)?(\d+)->(\d+\/(?:tcp|udp|sctp))$/i,
    );
    if (!mapping) {
      if (/^\d+\/(?:tcp|udp|sctp)$/i.test(raw))
        exposed.push({ kind: "exposed", label: raw, title: raw });
      else unknown.push({ kind: "unknown", label: raw, title: raw });
      continue;
    }

    const [, host, port, target] = mapping;
    const scoped = host && !["0.0.0.0", "[::]", "::"].includes(host);
    const label = `${scoped ? host + ":" : ""}${port} → ${target}`;
    const existing = published.get(label);
    if (existing) existing.title += "\n" + raw;
    else published.set(label, { kind: "published", label, title: raw });
  }
  return [...published.values(), ...exposed, ...unknown];
}

export function matchesContainer(
  row: Container,
  search: string,
  state: string,
  project: string,
) {
  if (project && row.compose_project !== project) return false;
  const group = ["exited", "stopped"].includes(row.state)
    ? "stopped"
    : ["running", "restarting"].includes(row.state)
      ? row.state
      : "other";
  if (state && group !== state) return false;
  const q = search.trim().toLowerCase();
  return (
    !q ||
    [
      row.name,
      row.id,
      row.image,
      row.compose_project,
      row.compose_service,
    ].some((value) => value?.toLowerCase().includes(q))
  );
}
export function containerPath(base: string, id: string) {
  return base + "/containers/" + encodeURIComponent(id);
}
