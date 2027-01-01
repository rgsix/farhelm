import type { Role, User } from "./types.js";

export const PERMISSIONS = [
  "devices.read",
  "metrics.read",
  "files.read",
  "files.preview",
  "files.download",
  "files.upload",
  "files.write",
  "files.delete",
  "files.permissions",
  "files.backup",
  "files.restore",
  "files.purge",
  "docker.read",
  "docker.manage",
  "services.read",
  "services.restart",
  "services.manage",
  "logs.read",
  "processes.read",
  "processes.terminate",
  "processes.force_terminate",
  "terminal.connect",
  "terminal.sudo",
  "tasks.read",
  "tasks.read_all",
  "tasks.execute",
  "scripts.run",
  "scripts.manage",
  "recordings.read",
  "recordings.read_all",
  "audit.read",
  "audit.read_all",
  "health.manage",
  "alerts.read",
  "alerts.handle",
  "alerts.manage",
  "network.inspect",
  "network.peers",
  "network.diagnose",
  "network.manage",
] as const;
export type Permission = (typeof PERMISSIONS)[number];
export const READ_PERMISSIONS: Permission[] = [
  "devices.read",
  "tasks.read",
  "recordings.read",
  "audit.read",
];
export function rolePermissions(role: Role): Permission[] {
  return role === "admin"
    ? [...PERMISSIONS]
    : role === "ops"
      ? PERMISSIONS.filter(
          (p) =>
            !p.endsWith(".read_all") &&
            p !== "metrics.read" &&
            (!p.startsWith("network.") || p === "network.manage") &&
            !p.startsWith("alerts.") &&
            !p.startsWith("processes.") &&
            !p.startsWith("files.") &&
            !p.startsWith("docker.") &&
            !p.startsWith("services.") &&
            p !== "logs.read" &&
            p !== "terminal.sudo" &&
            p !== "scripts.manage",
        )
      : role === "auditor"
        ? [
            ...READ_PERMISSIONS,
            "recordings.read_all",
            "tasks.read_all",
            "audit.read_all",
          ]
        : [...READ_PERMISSIONS];
}
export function hasPermission(user: User, permission: Permission): boolean {
  return (
    user.permissions ?? (user.api_token_id ? [] : rolePermissions(user.role))
  ).includes(permission);
}

export function canReadOtherRecordings(user: User): boolean {
  return user.role === "admin" || hasPermission(user, "recordings.read_all");
}

export function canReadOtherHistory(
  user: User,
  kind: "tasks" | "audit" | "sessions",
): boolean {
  return (
    user.role === "admin" ||
    hasPermission(
      user,
      kind === "sessions"
        ? "recordings.read_all"
        : kind === "tasks"
          ? "tasks.read_all"
          : "audit.read_all",
    )
  );
}
