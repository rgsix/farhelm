import type { Device, User } from "./api/types";
import { hasPermission } from "./model";

export type ConfigCommand = {
  title: string;
  command: string;
  warning?: string;
};

export function canOpenTerminal(user: User | null, device: Device) {
  return (
    !device.revoked_at && hasPermission(user, "terminal.connect", device.id)
  );
}

export function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function safeAbsolutePath(path: string) {
  return (
    /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(path) &&
    !path.includes("..") &&
    !path.split("/").includes(".") &&
    path.length < 4096
  );
}
