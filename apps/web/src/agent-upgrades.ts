type Release = { arch: string; version: string; sha256: string; size: number };
export type UpgradeDevice = {
  device_id: string;
  name: string;
  version: string | null;
  arch: string | null;
  sha256: string | null;
  supported: boolean;
  online: boolean;
};
type Job = {
  id: string;
  batch_id: string;
  device_id: string;
  arch: string;
  sha256: string;
  size: number;
  version: string;
  status: string;
  reason: string | null;
  created_at: number;
  updated_at: number;
};
export type UpgradeSnapshot = {
  releases: Release[];
  devices: UpgradeDevice[];
  jobs: Job[];
};

export function newestFirst(a: string, b: string) {
  const x = a.split(".").map(Number),
    y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i]! - x[i]!;
  return 0;
}
export const activeUpgrade = (data: UpgradeSnapshot, id: string) =>
  data.jobs.find(
    (j) => j.device_id === id && !["SUCCEEDED", "FAILED"].includes(j.status),
  );
export function availableUpgrade(data: UpgradeSnapshot, id: string) {
  const current = data.devices.find((d) => d.device_id === id);
  if (
    !current ||
    !current.supported ||
    !current.version ||
    activeUpgrade(data, id)
  )
    return;
  return data.releases
    .filter(
      (r) =>
        r.arch === current.arch &&
        r.sha256 !== current.sha256 &&
        newestFirst(r.version, current.version!) < 0,
    )
    .map((r) => r.version)
    .sort(newestFirst)[0];
}
