import { ApiError } from "./api/client";
import type { Task, TaskStatus } from "./api/types";
import { dockerError } from "./docker";
import { statusLabels } from "./model";

export interface Registry {
  id: string;
  name: string;
  server_address: string;
  username: string;
  has_secret: boolean;
  updated_at: number;
  revision: number;
}
export const composeOperations = {
  deploy: "部署服务栈",
  pull_up: "拉取重建",
  restart: "重启服务栈",
  stop: "停止服务栈",
  down: "卸载服务栈",
};
export type ComposeOperation = keyof typeof composeOperations;
export type ComposeTask = Extract<Task, { action: "docker.compose" }>;
export function composeTitle(
  task: Pick<ComposeTask, "operation" | "stack_name">,
) {
  return composeOperations[task.operation] + " · " + task.stack_name;
}
export function composeOutcome(status: TaskStatus) {
  return status === "UNKNOWN"
    ? "结果不确定，请先核对服务栈状态与原任务回执，避免重复操作。"
    : statusLabels[status];
}
export interface Stack {
  id: string;
  name: string;
  device_id: string;
  device_name: string;
  template_id?: string | null;
  template_version?: string | null;
  description: string;
  revision: number;
  current_revision: number;
  last_task_id: string | null;
  last_operation: ComposeOperation;
  last_status: TaskStatus;
  updated_at: number;
  registry_ids: string[];
  warnings: string[];
}
interface Revision {
  revision: number;
  note: string;
  task_id: string;
  created_at: number;
}
interface StackConfig {
  compose_yaml: string;
  env: { key: string; value: string; secret: boolean; has_value?: boolean }[];
  registry_ids: string[];
}
export type StackDetail = Stack & StackConfig & { revisions: Revision[] };
export type StackRevision = Revision & StackConfig;
export interface StackResponse {
  stack: Stack | null;
  task_id: string;
  status: TaskStatus;
  warnings: string[];
}
export interface StackRequest {
  deviceId: string;
  title: string;
  path: string;
  method: "POST" | "PUT";
  body: object;
}
export function stacksPath(deviceId: string, id?: string) {
  return (
    "/devices/" +
    encodeURIComponent(deviceId) +
    "/docker/stacks" +
    (id ? "/" + encodeURIComponent(id) : "")
  );
}
const errors: Record<string, string> = {
  GLOBAL_SCOPE_REQUIRED:
    "仅管理员或拥有全部设备访问范围的用户可访问全平台仓库。",
  DOCKER_REGISTRY_NOT_FOUND: "仓库已不存在，请重新选择。",
  DOCKER_REGISTRY_IN_USE: "该仓库仍被服务栈引用，请先解除关联再删除。",
  DOCKER_REGISTRY_NAME_EXISTS: "仓库名称已存在，请更换名称。",
  INVALID_DOCKER_REGISTRY: "请检查用户名与仓库地址，地址仅需主机名和可选端口。",
  DUPLICATE_REGISTRY_ADDRESS: "每个仓库地址只能关联一组凭据。",
  INVALID_REGISTRY_IDS: "请最多关联 16 个不同仓库。",
  REVISION_CONFLICT: "配置已被其他人修改，请关闭并刷新后重新编辑。",
  DOCKER_TEMPLATE_NOT_FOUND: "模板已不存在，请刷新模板目录。",
  DOCKER_TEMPLATE_VERSION_CONFLICT: "模板版本已更新，请刷新目录后重新部署。",
  DOCKER_STACK_NOT_FOUND: "服务栈已不存在，请刷新列表。",
  STACK_REVISION_NOT_FOUND: "找不到该历史版本，请重新打开服务栈。",
  DOCKER_STACK_EXISTS: "目标设备上已有同名服务栈。",
  DOCKER_STACK_BUSY: "此服务栈有任务正在执行，请稍后刷新。",
  INVALID_STACK_NAME:
    "名称须以小写字母或数字开头，仅可用小写字母、数字、下划线和短横线，最多 63 个字符。",
  INVALID_STACK_ENV: "请检查环境变量名，不能重复或以数字开头。",
  INVALID_STACK_ENV_KEEP: "无法保留原密钥，请重新打开服务栈核对变量。",
  STACK_ENV_TOO_LARGE: "环境变量总大小不能超过 128 KiB。",
  INVALID_COMPOSE_YAML: "请填写 Compose YAML，最多 256 KiB。",
  COMPOSE_BUNDLE_TOO_LARGE: "部署配置过大，请精简后重试。",
  DOCKER_COMPOSE_AGENT_UPDATE_REQUIRED:
    "请升级到支持 Compose 的 Agent 后重试。",
  DEVICE_REVOKED: "该设备已撤销接入，请选择其他设备。",
  IDEMPOTENCY_CONFLICT: "请求与原任务不一致，请先核对原任务回执。",
};
export function stackError(error: unknown) {
  if (
    error instanceof ApiError &&
    error.code &&
    Object.hasOwn(errors, error.code)
  )
    return errors[error.code];
  return dockerError(error);
}
export const sensitiveKey =
  /PASS|PWD|SECRET|TOKEN|KEY|CREDENTIAL|AUTH|PRIVATE|COOKIE|DSN|CONN(?:ECTION)?_?STR(?:ING)?|(?:DATABASE|DB|REDIS|MONGO(?:DB)?|POSTGRES(?:QL)?|PG|MYSQL|MARIADB|AMQP|RABBITMQ|BROKER|JDBC|SQLALCHEMY)_(?:URL|URI)/i;
const sensitiveUri = /[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;
const sensitiveParam =
  /(?:^|[;&?\s])(?:password|passwd|pwd|secret|token|access_token|api_key|apikey|auth)=[^\s;&]+/i;
const sensitiveAuthHeader = /^\s*(?:bearer|basic)\s+\S+/i;
const sensitivePem = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
export function isSensitiveEnv(key: string, value = ""): boolean {
  return (
    sensitiveKey.test(key) ||
    (value !== "" &&
      (sensitiveUri.test(value) ||
        sensitiveParam.test(value) ||
        sensitiveAuthHeader.test(value) ||
        sensitivePem.test(value)))
  );
}

// Preview the server's advisory checks. These warnings never block submission.
export function analyzeComposeWarnings(yaml: string): string[] {
  const text = yaml.replace(/^[ \t]*#.*$/gm, "").replace(/["']/g, "");
  const warnings: string[] = [];
  if (/\bprivileged\s*:\s*true\b/i.test(text))
    warnings.push("容器启用了特权模式，可访问宿主机设备。");
  if (/\bnetwork_mode\s*:\s*host\b/i.test(text))
    warnings.push("容器使用宿主机网络。");
  if (/\bpid\s*:\s*host\b/i.test(text))
    warnings.push("容器共享宿主机进程命名空间。");
  if (
    /(?:^|[\s,\[]|-)\/(?:\s*:\s*\/)|\bsource\s*:\s*\/(?=\s|[,}]|$)/m.test(text)
  )
    warnings.push("容器挂载了宿主机根目录 /。");
  if (
    /0\.0\.0\.0:(?:\d+:)?(?:3306|5432|6379|27017)\b/.test(text) ||
    (/\bhost_ip\s*:\s*0\.0\.0\.0\b/.test(text) &&
      /\b(?:published|target)\s*:\s*(?:3306|5432|6379|27017)\b/.test(text))
  )
    warnings.push("数据库端口暴露在所有网络接口（0.0.0.0）。");
  return warnings;
}
