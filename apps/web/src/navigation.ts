export const views = [
  "devices",
  "docker",
  "certificates",
  "alerts",
  "tasks",
  "audit",
  "terminals",
  "settings",
  "upgrades",
  "access",
  "api",
] as const;
export type View = (typeof views)[number];
export const detailPages = [
  "performance",
  "host-config",
  "alerts",
  "disks",
  "disk-io",
  "network",
  "interfaces",
  "listeners",
  "connections",
  "diagnostics",
  "network-records",
  "network-probes",
  "processes",
  "services",
  "docker",
  "files",
  "workbench",
  "activity",
] as const;
export type DetailPage = (typeof detailPages)[number];
export type AppRoute = {
  view: View;
  deviceId: string | null;
  tab?: DetailPage;
  alertId?: string;
  section?: string;
};

const alertSections = ["current", "history", "rules", "silences"];
const sections: Record<string, readonly string[]> = {
  docker: [
    "containers",
    "stacks",
    "images",
    "networks",
    "volumes",
    "daemon_config",
  ],
  alerts: alertSections,
  api: ["tokens", "security"],
  settings: [
    "security",
    "status",
    "upgrade",
    "deployment",
    "agent",
    "limits",
    "network",
    "certificates",
  ],
};

// Fragment routes work with both the built-in server and existing reverse proxies.
export function readAppRoute(hash = window.location.hash): AppRoute | null {
  const parts = hash.replace(/^#\/?/, "").split("/");
  if (!views.includes(parts[0] as View)) return null;
  if (parts.length === 1) return { view: parts[0] as View, deviceId: null };
  if (
    parts[0] === "alerts" &&
    parts.length === 2 &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(parts[1]!)
  )
    return { view: "alerts", deviceId: null, alertId: parts[1] };
  if (
    parts.length === 2 &&
    ["settings", "api", "alerts"].includes(parts[0]!) &&
    sections[parts[0]!]!.includes(parts[1]!)
  )
    return { view: parts[0] as View, deviceId: null, section: parts[1] };
  if (
    parts[0] !== "devices" ||
    parts.length > 4 ||
    (parts.length === 4 &&
      (!["alerts", "docker"].includes(parts[2]!) ||
        !sections[parts[2]!]!.includes(parts[3]!))) ||
    (parts.length >= 3 && !detailPages.includes(parts[2] as DetailPage))
  )
    return null;
  try {
    const id = decodeURIComponent(parts[1]!);
    if (!id || id.length > 128 || /[\x00-\x1f\x7f/\\]/.test(id)) return null;
    return {
      view: "devices",
      deviceId: id,
      ...(parts[3] ? { section: parts[3] } : {}),
      ...(parts[2] ? { tab: parts[2] as DetailPage } : {}),
    };
  } catch {
    return null;
  }
}
export function routeHash(route: AppRoute) {
  if (route.view === "alerts" && route.alertId)
    return "#/alerts/" + encodeURIComponent(route.alertId);
  return (
    `#/${route.view}${route.view === "devices" && route.deviceId ? "/" + encodeURIComponent(route.deviceId) + (route.tab ? "/" + route.tab : "") : ""}` +
    (route.section ? "/" + route.section : "")
  );
}
