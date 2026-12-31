import { ApiError } from "./api/client";
import type { User } from "./api/types";
import { isSensitiveEnv, stackError } from "./docker-stacks";
import { hasPermission } from "./model";

export const templatePath = "/docker/templates";
export const templateCategories = {
  web: "Web 与反代",
  database: "数据库与缓存",
  storage: "存储与开发",
  monitoring: "监控与工具",
  custom: "自定义",
};
export interface TemplateParam {
  key: string;
  label: string;
  default_value: string;
  description?: string;
  required?: boolean;
  secret?: boolean;
  generate?: boolean;
}
export interface TemplateDraft {
  slug: string;
  name: string;
  description: string;
  category: keyof typeof templateCategories;
  version: string;
  compose_yaml: string;
  params: TemplateParam[];
}
export type AppTemplate = TemplateDraft & { id: string; warnings: string[] } & (
    { source: "builtin" } | { source: "custom"; revision: number }
  );
export function canManageTemplates(user: User) {
  return (
    hasPermission(user, "docker.manage") &&
    (user.role === "admin" || user.device_scope === "*")
  );
}
export function generatePassword() {
  // Exactly 64 symbols, so each byte yields six unbiased bits, safe in .env.
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  return Array.from(
    crypto.getRandomValues(new Uint8Array(32)),
    (byte) => chars[byte & 63],
  ).join("");
}
export function isSecret(
  p: Pick<TemplateParam, "key" | "secret"> & {
    value?: string;
    default_value?: string;
  },
) {
  return !!p.secret || isSensitiveEnv(p.key, p.value ?? p.default_value ?? "");
}
export function templateError(e: unknown) {
  const messages: Record<string, string> = {
    GLOBAL_SCOPE_REQUIRED:
      "仅管理员或拥有全部设备访问范围的用户可访问或修改自定义模板。",
    BUILTIN_TEMPLATE_READ_ONLY: "内置模板只读，请先复制为自定义模板。",
    INVALID_DOCKER_TEMPLATE: "请检查模板名称、标识、分类和版本。",
    DOCKER_TEMPLATE_SLUG_EXISTS: "模板标识已存在，请换一个标识。",
    INVALID_TEMPLATE_PARAMS:
      "请检查参数名称、变量名和默认值，敏感参数不能保存默认值。",
    TEMPLATE_PARAMS_TOO_LARGE: "参数定义总大小不能超过 128 KiB。",
    INVALID_STRING: "请检查各字段的长度和内容。",
  };
  if (e instanceof ApiError && e.code && Object.hasOwn(messages, e.code))
    return messages[e.code];
  return stackError(e);
}
