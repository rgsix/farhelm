import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  parseDiskUsage,
  validateDiskUsage,
  DISK_COMMAND,
  persistent,
} from "./disk-usage.js";
import type { MetricRecord } from "./metric-history.js";

const marker = "---FARHELM-MOUNTS---";
export const diskInventoryCommand =
  DISK_COMMAND +
  " || exit 1\necho " +
  marker +
  "\n(\n" +
  readFileSync(
    new URL("../../../lib/mount-snapshot.sh", import.meta.url),
    "utf8",
  ) +
  "\n) | head -c 24576";
export function parseDiskInventory(output: string) {
  const [summary, details] = output.split(marker);
  return {
    usage: parseDiskUsage(summary!),
    mounts: details ? parseMounts(details.trim()) : null,
  };
}
function decode(label: string) {
  return label.replace(/\\(040|011|012|134)/g, (_, v) =>
    String.fromCharCode(parseInt(v, 8)),
  );
}
function clean(value: string) {
  return !!value && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
}
function digest(text: string) {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}
function reading(row: string) {
  const [, source, fs, size, used, available, itotal, iused, ifree, ...target] =
    row.trim().split(/\s+/);
  if (
    !source ||
    !fs ||
    !persistent.has(fs) ||
    !target.length ||
    ![size, used, available].every((s) => s && /^[0-9]+$/.test(s))
  )
    return;
  const total_bytes = Number(size) * 1024,
    used_bytes = Number(used) * 1024,
    avail = Number(available) * 1024;
  const available_bytes =
    avail <= total_bytes && avail + used_bytes - total_bytes === 1024
      ? total_bytes - used_bytes
      : avail;
  try {
    validateDiskUsage({
      total_bytes,
      used_bytes,
      available_bytes,
      filesystem_count: 1,
    });
  } catch {
    return;
  }
  const [n, u, f] = [Number(itotal), Number(iused), Number(ifree)] as [
    number,
    number,
    number,
  ];
  const inode =
    [n, u, f].every((v) => Number.isSafeInteger(v) && v >= 0) &&
    n > 0 &&
    u + f <= n;
  return {
    source,
    fs,
    path: target.join(" "),
    stats: {
      total_bytes,
      used_bytes,
      available_bytes,
      used_percent: (100 * used_bytes) / total_bytes,
      inode_total: inode ? n : null,
      inode_used: inode ? u : null,
      inode_free: inode ? f : null,
      inode_percent: inode ? (100 * u) / n : null,
    },
  };
}
type Stats = NonNullable<ReturnType<typeof reading>>["stats"];
export type Mount = Stats & {
  id: string;
  name: string;
  source: string;
  fs: string;
  readonly: boolean | null;
  shared: boolean;
};
export type MountInventory = { items: Mount[]; truncated: boolean };
export function parseMounts(text: string): MountInventory {
  const items: Mount[] = [],
    seen = new Set<string>();
  const links = new Map<string, { name: string; readonly: boolean }[]>();
  let truncated = !text.endsWith("DONE");
  const key = (fs: string, source: string) => fs + "\0" + source;
  for (const line of text.split("\n")) {
    if (line.startsWith("M ")) {
      const [, dev, label, access, fs, src] = line.split(" ");
      if (
        !dev ||
        !label ||
        !src ||
        !fs ||
        !persistent.has(fs) ||
        !["ro", "rw"].includes(access!)
      ) {
        truncated = true;
        continue;
      }
      const k = key(fs, decode(src)),
        list = links.get(k) ?? [];
      list.push({ name: decode(label), readonly: access === "ro" });
      links.set(k, list);
    } else if (line.startsWith("F ")) {
      const f = reading(line);
      if (!f || !clean(f.source)) {
        truncated = true;
        continue;
      }
      const k = key(f.fs, f.source);
      if (seen.has(k)) continue;
      seen.add(k);
      const list = links.get(k) ?? [{ name: f.path, readonly: null }];
      const unique = new Set<string>();
      for (const { name, readonly } of list) {
        if (!name.startsWith("/") || !clean(name) || items.length >= 48) {
          truncated = true;
          continue;
        }
        if (unique.has(name)) continue;
        unique.add(name);
        items.push({
          id: digest(k + "\0" + name),
          name,
          readonly,
          source: f.source,
          fs: f.fs,
          shared: list.length > 1,
          ...f.stats,
        });
      }
    }
  }
  if (!items.length || [...links.keys()].some((k) => !seen.has(k)))
    truncated = true;
  items.sort(
    (a, b) => severity(b) - severity(a) || a.name.localeCompare(b.name),
  );
  return { items, truncated };
}
function severity(m: Mount) {
  return Math.max(m.used_percent, m.inode_percent ?? 0);
}
export function mountRisk(inventory?: MountInventory | null) {
  const item = inventory?.items[0];
  if (!item || severity(item) < 85) return null;
  return {
    id: item.id,
    name: item.name,
    percent: severity(item),
    metric:
      (item.inode_percent ?? 0) > item.used_percent ? "inode" : "capacity",
  };
}
export function mountRecord(
  device: string,
  at: number,
  m: Mount,
  backend: "agent" | "ssh" = "agent",
): MetricRecord {
  const { id, name, source, fs, shared, readonly, ...values } = m;
  return {
    device,
    kind: "mounts",
    source: backend,
    id,
    name,
    at,
    ms: 0,
    values,
  };
}
