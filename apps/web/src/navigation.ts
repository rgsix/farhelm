export const views = [
  "devices",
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
  "disks",
  "disk-io",
  "network",
  "interfaces",
  "listeners",
  "connections",
  "diagnostics",
  "network-records",
  "processes",
  "services",
  "files",
  "workbench",
  "activity",
] as const;
export type DetailPage = (typeof detailPages)[number];
export type AppRoute = {
  view: View;
  deviceId: string | null;
  tab?: DetailPage;
};

// Fragment routes work with both the built-in server and existing reverse proxies.
export function readAppRoute(hash = window.location.hash): AppRoute | null {
  const parts = hash.replace(/^#\/?/, "").split("/");
  if (!views.includes(parts[0] as View)) return null;
  if (parts.length === 1) return { view: parts[0] as View, deviceId: null };
  if (
    parts[0] !== "devices" ||
    parts.length > 3 ||
    (parts.length === 3 && !detailPages.includes(parts[2] as DetailPage))
  )
    return null;
  try {
    const id = decodeURIComponent(parts[1]!);
    if (!id || id.length > 128 || /[\x00-\x1f\x7f/\\]/.test(id)) return null;
    return {
      view: "devices",
      deviceId: id,
      ...(parts[2] ? { tab: parts[2] as DetailPage } : {}),
    };
  } catch {
    return null;
  }
}
export function routeHash(route: AppRoute) {
  return `#/${route.view}${route.view === "devices" && route.deviceId ? "/" + encodeURIComponent(route.deviceId) + (route.tab ? "/" + route.tab : "") : ""}`;
}
