import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import {
  DOMWrapper,
  flushPromises,
  mount,
  type VueWrapper,
} from "@vue/test-utils";
import type { User } from "../src/api/types";
import { certError, type CertificateResponse } from "../src/cert-center";
import {
  siteUrl,
  validGateway,
  validSiteUpstream,
  type SiteResult,
} from "../src/cert-https-sites";
import * as clipboard from "../src/clipboard";
import CertCenterPanel from "../src/components/CertCenterPanel.vue";

function fixture<T>(name: string): T {
  return JSON.parse(
    readFileSync(
      "../../contracts/v1/fixtures/valid/cert-center-" + name + ".json",
      "utf8",
    ),
  );
}
const result = fixture<SiteResult>("site");
const { gateway, site, task_id } = result;
const { certificate: pending } = fixture<CertificateResponse>("detail");
const certificate = {
  ...pending,
  status: "valid",
  domains: [site.domain],
  fingerprint: result.deployment.last_cert_fingerprint,
  cert_pem: "public certificate",
  deployment_count: 0,
  deployments: [],
};
const wildcard = {
  ...certificate,
  id: "wild",
  name: "通配证书",
  status: "expiring",
  domains: ["*.example.com"],
};
const admin: User = {
  id: "admin",
  username: "管理员",
  role: "admin",
  device_scope: "*",
  group_ids: ["ops"],
};
const agent = {
  id: site.device_id,
  name: site.device_name,
  connection_kind: "agent",
  control_online: true,
  revoked_at: null,
};
const certs = "/cert-center/certificates";
const sites = "/cert-center/sites";
const sitePath = sites + "/" + site.id;
const gatewayPath = "/cert-center/gateways/" + agent.id;
const settings = "/devices/" + agent.id + "/files/settings";
const roots = "/devices/" + agent.id + "/files/roots";
const docker = "/devices/" + agent.id + "/docker/containers";
const task = "/tasks/" + task_id;
const bind = "一键绑定 HTTPS 站点";
const actions = ["read", "write", "upload", "permissions"];
const grant = { id: admin.id, kind: "user", actions };
const root = {
  id: gateway.root_id,
  path: gateway.root_path,
  name: "专用证书",
  revision: 9,
  mount: "/srv",
  actions,
  grants: [grant],
};
const builtin = {
  ...root,
  id: "system",
  name: "服务器根目录",
  path: "/",
  builtin: true,
  grants: [],
};
const empty = { items: [], gateways: [] };
const failure = (error: string, status = 409) =>
  Response.json({ v: 1, error }, { status });

let mounted: VueWrapper;
const page = new DOMWrapper(document.body);
const dialog = '[role="dialog"]';
const table = 'table[aria-label="HTTPS 站点列表"]';
afterEach(() => {
  mounted?.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function start(routes: Record<string, unknown> = {}) {
  vi.useFakeTimers();
  const responses: Record<string, unknown> = {
    [certs]: { items: [certificate, wildcard, { ...pending, id: "pending" }] },
    [certs + "/" + certificate.id]: { certificate },
    [certs + "/wild"]: { certificate: wildcard },
    "/devices": {
      devices: [
        agent,
        { ...agent, id: "ssh", connection_kind: "ssh", name: "仅 SSH" },
        { ...agent, id: "revoked", revoked_at: 123, name: "已撤销" },
      ],
    },
    [sites]: { items: [site], gateways: [gateway] },
    [roots]: { roots: [] },
    ["POST " + sites]: result,
    ["PUT " + sitePath]: result,
    [task]: { task_id, status: "SUCCEEDED" },
    ...routes,
  };
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    const path = url.slice("/api/v1".length);
    const key =
      options.method === "GET"
        ? path.split("?")[0]
        : options.method + " " + path;
    const route = responses[key];
    const value = typeof route === "function" ? await route(path) : route;
    if (value === undefined) return failure("UNEXPECTED_REQUEST", 400);
    return value instanceof Response
      ? value
      : Response.json({ v: 1, ...value });
  });
  vi.stubGlobal("fetch", fetch);
  mounted = mount(CertCenterPanel, {
    props: { user: admin },
    attachTo: document.body,
  });
  await flushPromises();
  return {
    paths: () => fetch.mock.calls.map(([url]) => url.slice("/api/v1".length)),
    reads: (path: string) =>
      fetch.mock.calls
        .filter(
          ([url, req]) => req.method === "GET" && url === "/api/v1" + path,
        )
        .map(([, req]) => req),
    writes: () =>
      fetch.mock.calls
        .filter(([, req]) => req.method !== "GET")
        .map(([url, req]) => ({
          url,
          method: req.method,
          body: JSON.parse(String(req.body)),
        })),
  };
}
function button(label: string, scope = "") {
  const found = page.findAll(scope + " button").find((b) => b.text() === label);
  expect(found, "missing " + label).toBeDefined();
  return found!;
}
async function click(label: string, scope = "") {
  await button(label, scope).trigger("click");
  await flushPromises();
}
function field(name: string, scope = dialog) {
  return page.get<HTMLInputElement>(scope + ' [name="' + name + '"]');
}
async function set(name: string, value: string, scope = dialog) {
  await field(name, scope).setValue(value);
  await flushPromises();
}
async function tick(ms = 2000) {
  await vi.advanceTimersByTimeAsync(ms);
  await flushPromises();
}
async function close() {
  await page.get(dialog + ' [aria-label="关闭"]').trigger("click");
  await flushPromises();
}
async function openSite() {
  await click(bind, "table");
  await set("device_id", agent.id);
}

it("accepts only host endpoints, IP literals and ports supported by the gateway", () => {
  for (const upstream of [
    "1",
    "65535",
    "localhost:80",
    "127.0.0.1:8080",
    "http://app:80",
    "https://host.example.org:443",
    "[::]:80",
    "[::ffff:192.0.2.1]:8080",
    "http://[1:2:3:4:5:6:7::]:443",
    "https://[2001:db8::1]:8443",
  ])
    expect(validSiteUpstream(upstream), upstream).toBe(true);
  for (const upstream of [
    "0",
    "65536",
    "proxy:0",
    "proxy:65536",
    "x:80\n",
    "x:80 #",
    "x:80;foo",
    "x:80{uri}",
    "x:80$VAR",
    "bad host:80",
    "ftp://x:80",
    "http://x:80/",
    "https://user@x:80",
    "x:80?q",
    "10.0.0.999:1",
    "2001:db8::1:80",
    "[fe80::1%en0]:443",
    "[1:2:3]:80",
    "[1::2::3]:80",
  ])
    expect(validSiteUpstream(upstream), upstream).toBe(false);
  for (const bind_address of [
    "localhost",
    "[::]",
    "127.1",
    "0.0.0.256",
    "fe80::1%en0",
  ])
    expect(validGateway({ ...gateway, bind_address }), bind_address).toBe(
      false,
    );
});

it("opens a single preselected wizard from both certificate actions and respects wildcard depth", async () => {
  const { writes } = await start();
  expect(page.findAll(".app-tabs button").map((b) => b.text())).toEqual([
    "证书列表",
    "HTTPS 站点",
    "DNS 服务商",
  ]);
  expect(page.findAll(".cert-bind-action")).toHaveLength(2);
  await click(bind, "table");
  expect(field("cert_id").element.value).toBe(certificate.id);
  expect(field("domain").element.value).toBe(site.domain);
  expect(
    field("cert_id").get('[value="pending"]').attributes("disabled"),
  ).toBeDefined();
  expect(field("device_id").text()).not.toMatch(/仅 SSH|已撤销/);
  await close();
  await click("详情与分发", "tbody tr:nth-child(2)");
  await click(bind, dialog);
  expect(page.findAll(dialog)).toHaveLength(1);
  expect(field("cert_id").element.value).toBe("wild");
  expect(field("domain").element.value).toBe("");
  expect(page.get(dialog).text()).toContain("*.example.com");
  expect(page.get(dialog).text()).toContain("app.example.com");
  await set("device_id", agent.id);
  await set("upstream", "8080");
  for (const host of ["*.example.com", "example.com", "deep.app.example.com"]) {
    await set("domain", host);
    await click("一键部署");
    expect(page.get(dialog + " [role=alert]").text()).toMatch(/域名/);
  }
  expect(writes()).toEqual([]);
  await set("domain", "app.example.com");
  await set("cert_id", certificate.id);
  expect(field("domain").element.value).toBe("app.example.com");
});

it.each([false, true])(
  "uses the built-in root for a first site without sending gateway (advanced opened=%s)",
  async (opened) => {
    const { paths, writes } = await start({
      [sites]: empty,
      [roots]: { roots: [root, builtin] },
    });
    await openSite();
    expect(paths()).toContain(roots);
    expect(paths()).not.toContain(settings);
    expect(page.get(dialog).text()).toContain(
      "/var/lib/farhelm-certs/farhelm-gateway",
    );
    expect(page.get(dialog).text()).toContain("0.0.0.0:80 / 443");
    expect(
      page.get("details.cert-gateway-options").attributes("open"),
    ).toBeUndefined();
    if (opened)
      await page.get("details.cert-gateway-options summary").trigger("click");
    await set("upstream", "8080");
    expect(button("一键部署").attributes("disabled")).toBeUndefined();
    await click("一键部署");
    expect(writes()).toEqual([
      {
        url: "/api/v1" + sites,
        method: "POST",
        body: {
          v: 1,
          device_id: agent.id,
          cert_id: certificate.id,
          domain: site.domain,
          upstream: "8080",
        },
      },
    ]);
  },
);

it("sends custom relative gateway paths and ports on the built-in root", async () => {
  const { writes } = await start({
    [sites]: empty,
    [roots]: { roots: [builtin, root] },
  });
  await openSite();
  await page.get("details.cert-gateway-options summary").trigger("click");
  expect(field("root_id").text()).toContain("系统默认根目录");
  expect(field("root_id").element.value).toBe(builtin.id);
  await set("upstream", "8080");
  await set("http_port", "8081");
  await set("https_port", "8443");
  await set("bind_address", "127.0.0.1");
  for (const dir of ["../certs", "/srv/ssl", "ssl//key", "a:$b"]) {
    await set("certs_subdir", dir);
    await click("一键部署");
    expect(page.get("[role=alert]").text()).toContain("相对子目录");
    expect(writes()).toHaveLength(0);
  }
  await set("certs_subdir", "srv/ssl");
  expect(page.get(".cert-gateway-info").text()).toContain("/srv/ssl");
  expect(page.get(".cert-gateway-info").text()).not.toContain("//srv");
  await click("一键部署");
  expect(writes()[0].body.gateway).toEqual({
    certs_subdir: "srv/ssl",
    bind_address: "127.0.0.1",
    http_port: 8081,
    https_port: 8443,
  });
});

it("switches to a custom gateway root without submitting an empty certs_subdir", async () => {
  const { writes } = await start({
    [sites]: empty,
    [roots]: { roots: [builtin, root] },
  });
  await openSite();
  await page.get("details.cert-gateway-options summary").trigger("click");
  await set("root_id", root.id);
  expect(field("certs_subdir").attributes("placeholder")).toBe(
    "farhelm-gateway",
  );
  await set("upstream", "8080");
  await click("一键部署");
  expect(writes()[0].body.gateway).toEqual({
    root_id: root.id,
    bind_address: "0.0.0.0",
    http_port: 80,
    https_port: 443,
  });
});

it("requires a custom directory on a legacy Agent and never offers to grant a stored built-in root", async () => {
  const { writes } = await start({
    [sites]: empty,
    [settings]: {
      roots: [
        builtin,
        { ...root, grants: [] },
        { ...root, id: "incomplete", actions: ["read"] },
      ],
    },
  });
  await openSite();
  await set("upstream", "8080");
  expect(button("一键部署").attributes("disabled")).toBeDefined();
  expect(field("root_id").text()).not.toContain(builtin.name);
  expect(field("grant_root_id").text()).not.toContain(builtin.name);
  await set("root_id", root.id);
  await click("一键部署");
  expect(writes()).toHaveLength(1);
  expect(writes()[0].body.gateway.root_id).toBe(root.id);
});

it("clears advanced options when switching devices and skips root discovery for an existing gateway", async () => {
  const { paths, writes } = await start({
    "/devices": {
      devices: [
        agent,
        { ...agent, id: "legacy" },
        { ...agent, id: "configured" },
      ],
    },
    [sites]: (path: string) =>
      path.endsWith("=configured")
        ? { items: [], gateways: [{ ...gateway, device_id: "configured" }] }
        : empty,
    [roots]: { roots: [builtin] },
    "/devices/legacy/files/roots": { roots: [root] },
  });
  await openSite();
  await set("upstream", "8080");
  await page.get("details.cert-gateway-options summary").trigger("click");
  await set("certs_subdir", "srv/keys");
  await set("http_port", "8081");
  await set("device_id", "configured");
  expect(page.get(dialog).text()).toContain("将复用");
  expect(paths()).not.toContain("/devices/configured/files/roots");
  await set("device_id", "legacy");
  expect(button("一键部署").attributes("disabled")).toBeDefined();
  expect(field("certs_subdir").element.value).toBe("");
  expect(field("http_port").element.value).toBe("80");
  await set("root_id", root.id);
  await click("一键部署");
  expect(writes()[0].body).toMatchObject({
    device_id: "legacy",
    gateway: { root_id: root.id, http_port: 80 },
  });
  expect(writes()[0].body.gateway).not.toHaveProperty("certs_subdir");
});

it("creates, verifies and selects a directory inside the wizard, then deploys with the first gateway defaults", async () => {
  const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue();
  let saved = false;
  const { paths, writes } = await start({
    [sites]: empty,
    [settings]: () => ({
      roots: saved ? [{ ...root, id: "older" }, root] : [],
      subjects: [],
    }),
    ["PUT " + settings]: () => {
      saved = true;
      return { id: root.id, revision: 1, writable: true };
    },
    [docker]: {
      items: [
        {
          state: "running",
          name: "web",
          ports: [
            "0.0.0.0:8080->80/tcp",
            "[::]:8080->80/tcp",
            "9000/tcp",
            "0.0.0.0:4000->4000/udp",
          ],
        },
        { state: "exited", name: "old", ports: ["0.0.0.0:3000->80/tcp"] },
      ],
    },
  });
  await openSite();
  expect(
    page.get("details.cert-gateway-options").attributes("open"),
  ).toBeUndefined();
  expect(button("一键部署").attributes("disabled")).toBeDefined();
  await click("新增并授权证书目录");
  expect(field("root_name").element.value).toBe("证书目录");
  expect(field("root_path").attributes("placeholder")).toBe(
    "/srv/farhelm-certs",
  );
  await click("复制建目录命令");
  expect(copy).toHaveBeenCalledWith(
    "sudo mkdir -p /srv/farhelm-certs && sudo chown <agent用户> /srv/farhelm-certs",
  );
  await set("root_path", "relative");
  await click("验证并授权");
  expect(page.get('[role="alert"]').text()).toContain("绝对路径");
  await set("root_path", "/srv/certs\u007f");
  await click("验证并授权");
  expect(page.get('[role="alert"]').text()).toContain("控制字符");
  expect(writes()).toEqual([]);
  await set("root_path", root.path);
  await click("验证并授权");
  expect(writes()).toEqual([
    {
      url: "/api/v1" + settings,
      method: "PUT",
      body: {
        v: 1,
        revision: 0,
        name: "证书目录",
        path: root.path,
        actions,
        grants: [grant],
      },
    },
  ]);
  expect(paths().filter((p) => p === settings)).toHaveLength(3);
  expect(field("root_id").element.value).toBe(root.id);
  await click("从 Docker 容器选择端口");
  expect(page.findAll(".cert-port-choices .button")).toHaveLength(1);
  await click("web · 8080");
  expect(field("upstream").element.value).toBe("8080");
  expect(page.get(dialog).text()).toContain("host.docker.internal:8080");
  await click("一键部署");
  expect(writes()[1]).toEqual({
    url: "/api/v1" + sites,
    method: "POST",
    body: {
      v: 1,
      device_id: agent.id,
      cert_id: certificate.id,
      domain: site.domain,
      upstream: "8080",
      gateway: {
        root_id: root.id,
        bind_address: "0.0.0.0",
        http_port: 80,
        https_port: 443,
      },
    },
  });
  expect(page.get(dialog).text()).toContain("部署成功");
});

it("repairs a custom root's action ceiling without losing other grants and takes custom ports", async () => {
  const group = { ...grant, kind: "group", id: "ops" };
  const other = { kind: "role", id: admin.id, actions: ["read", "preview"] };
  const partial = {
    ...root,
    actions: ["read", "preview", "write"],
    grants: [other, { ...grant, actions: ["read", "preview"] }],
  };
  let saved = false;
  const { writes } = await start({
    [sites]: empty,
    [settings]: () => ({
      roots: [
        { ...root, id: "incompatible", path: "/srv/$cert" },
        { ...root, id: "control", path: "/srv/control\u0080" },
        { ...root, id: "group", grants: [group] },
        saved ? root : partial,
      ],
    }),
    ["PUT " + settings]: () => {
      saved = true;
      return { id: root.id, revision: 10 };
    },
    [docker]: () => failure("DOCKER_READ_FAILED"),
  });
  await openSite();
  await set("root_id", "group");
  expect(field("root_id").element.value).toBe("group");
  expect(field("root_id").text()).not.toContain("$cert");
  expect(field("root_id").text()).not.toContain("control");
  expect(field("grant_root_id").element.value).toBe(root.id);
  await click("一键补齐此目录证书权限");
  const merged = ["read", "preview", "write", "upload", "permissions"];
  expect(writes()[0]).toEqual({
    url: "/api/v1" + settings,
    method: "PUT",
    body: {
      v: 1,
      id: root.id,
      name: root.name,
      revision: root.revision,
      path: root.path,
      actions: merged,
      grants: [other, { ...grant, actions: merged }],
    },
  });
  expect(field("root_id").element.value).toBe(root.id);
  await click("从 Docker 容器选择端口");
  expect(page.get(dialog).text()).toContain("请手动填写");
  await set("upstream", "http://backend:7080/path");
  await click("一键部署");
  expect(page.get("[role=alert]").text()).toContain("不含路径或凭据");
  await set("upstream", "http://backend:7080");
  await page.get("details.cert-gateway-options summary").trigger("click");
  await set("bind_address", "[::1]");
  await click("一键部署");
  expect(page.get("[role=alert]").text()).toContain("网关 IP");
  await set("bind_address", "::1");
  await set("http_port", "8081");
  await set("https_port", "8081");
  await click("一键部署");
  expect(writes()).toHaveLength(1);
  expect(page.get("[role=alert]").text()).toContain("不同");
  await set("https_port", "8443");
  await click("一键部署");
  expect(writes()[1].body).toMatchObject({
    upstream: "http://backend:7080",
    gateway: {
      root_id: root.id,
      bind_address: "::1",
      http_port: 8081,
      https_port: 8443,
    },
  });
});

it.each(["create", "repair"])(
  "reuses inline %s authorization in the deployment target form",
  async (action) => {
    const other = { ...grant, id: "another-admin" };
    const original = { ...root, actions: ["read"], grants: [other] };
    let saved = false;
    const path = certs + "/" + certificate.id + "/deployments";
    const { writes } = await start({
      [roots]: { roots: [] },
      [settings]: () => ({
        roots: saved ? [root] : action === "create" ? [] : [original],
      }),
      ["PUT " + settings]: () => {
        saved = true;
        return { id: root.id };
      },
      ["POST " + path]: { deployment: result.deployment },
    });
    await click("详情与分发");
    await click("新增分发目标");
    await set("device_id", agent.id);
    if (action === "create") {
      await click("新增并授权证书目录");
      await set("root_name", root.name);
      await set("root_path", root.path);
      await click("验证并授权");
    } else await click("一键补齐此目录证书权限");
    expect(field("root_id").element.value).toBe(root.id);
    expect(writes()[0].body).toEqual({
      v: 1,
      ...(action === "create"
        ? { revision: 0 }
        : { id: root.id, revision: root.revision }),
      path: root.path,
      name: root.name,
      actions,
      grants: action === "create" ? [grant] : [other, grant],
    });
    await click("保存目标");
    expect(writes()[1]).toMatchObject({
      url: "/api/v1" + path,
      body: { v: 1, root_id: root.id, device_id: agent.id },
    });
  },
);

it.each([
  ["SUCCEEDED", "部署成功", "success"],
  ["FAILED", "部署失败", "danger"],
  ["UNKNOWN", "部署结果未知", "warning"],
])(
  "reuses a gateway without file calls and waits for the %s task receipt",
  async (final, text, tone) => {
    let status = "RUNNING";
    const { paths, reads, writes } = await start({
      [task]: () => ({ task_id, status }),
    });
    await openSite();
    expect(reads(sites + "?device_id=" + agent.id)).toHaveLength(1);
    expect(page.get(dialog).text()).toContain("复用");
    expect(page.get(dialog).text()).toContain("0.0.0.0:80 / 443");
    expect(page.get(dialog).text()).toContain(gateway.certs_host_dir);
    expect(
      page
        .find(
          '[name="root_id"], [name="http_port"], [name="https_port"], [name="bind_address"]',
        )
        .exists(),
    ).toBe(false);
    expect(paths().some((path) => path.includes("/files/"))).toBe(false);
    await set("upstream", "8080");
    await click("一键部署");
    expect(writes()).toEqual([
      {
        url: "/api/v1" + sites,
        method: "POST",
        body: {
          v: 1,
          device_id: agent.id,
          cert_id: certificate.id,
          domain: site.domain,
          upstream: "8080",
        },
      },
    ]);
    expect(page.get(".cert-receipt").text()).toContain(
      "证书已落盘，正在部署网关",
    );
    expect(page.get(".cert-receipt").text()).not.toMatch(/成功|生效/);
    expect(reads(task)).toHaveLength(1);
    await tick(0); // Flush immediate DOM focus and selection events before counting poll timers.
    expect(vi.getTimerCount()).toBe(1);
    await tick();
    expect(reads(task)).toHaveLength(2);
    status = final;
    await tick();
    expect(page.get(".cert-receipt." + tone).text()).toContain(text);
    expect(vi.getTimerCount()).toBe(0);
    if (final !== "SUCCEEDED")
      expect(page.get(".cert-receipt").text()).toContain("核对设备状态");
    await click("查看任务详情");
    expect(mounted.emitted("task")).toEqual([[task_id]]);
    await tick(10000);
    expect(reads(task)).toHaveLength(3);
    expect(writes()).toHaveLength(1);
  },
);

it("stops polling on drawer close and never retries the write when a status read fails", async () => {
  let failed = true;
  const { paths, writes } = await start({
    [task]: () =>
      failed ? failure("TASK_READ_FAILED", 503) : { status: "RUNNING" },
  });
  await openSite();
  await set("upstream", "internal:8080");
  await click("一键部署");
  expect(page.get(".cert-receipt").text()).toContain("无法确认部署结果");
  expect(page.get(".cert-receipt").text()).not.toContain("部署失败");
  failed = false;
  await click("重新查询");
  expect(page.get(".cert-receipt").text()).toContain("正在部署网关");
  await tick(0); // Flush immediate DOM focus and selection events before counting poll timers.
  expect(vi.getTimerCount()).toBe(1);
  await close();
  expect(vi.getTimerCount()).toBe(0);
  await tick(12000);
  expect(paths().filter((path) => path === task)).toHaveLength(2);
  expect(writes()).toHaveLength(1);
});

it("aborts an in-flight task read on close and ignores its late response", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { reads, writes } = await start({
    [task]: async () => {
      await wait;
      return { task_id, status: "RUNNING" };
    },
  });
  await openSite();
  await set("upstream", "https://[2001:db8::1]:8443");
  await click("一键部署");
  const signal = reads(task)[0].signal;
  expect(signal?.aborted).toBe(false);
  await tick(6000);
  expect(reads(task)).toHaveLength(1);
  await close();
  expect(signal?.aborted).toBe(true);
  release();
  await flushPromises();
  expect(vi.getTimerCount()).toBe(0);
  await tick(6000);
  expect(reads(task)).toHaveLength(1);
  expect(writes()).toHaveLength(1);
});

it("does not offer first-time setup on a failed gateway lookup or leak a previous device's response", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let failed = true;
  const { paths } = await start({
    "/devices": { devices: [agent, { ...agent, id: "second" }] },
    [sites]: async (path: string) => {
      if (path.endsWith("=second")) {
        await wait;
        return empty;
      }
      return failed
        ? failure("RATE_LIMIT", 429)
        : { items: [site], gateways: [gateway] };
    },
  });
  await openSite();
  expect(page.get("[role=alert]").text()).toContain("频繁");
  expect(page.find('[name="root_id"]').exists()).toBe(false);
  await set("device_id", "second");
  failed = false;
  await set("device_id", agent.id);
  release();
  await flushPromises();
  expect(page.get(dialog).text()).toContain(gateway.certs_host_dir);
  expect(paths().some((path) => path.includes("/files/"))).toBe(false);
});

it("shows inline file policy errors and reloads the latest revision before granting", async () => {
  let revision = 4;
  const { writes } = await start({
    [sites]: empty,
    [settings]: () => ({
      roots: [{ ...root, revision, actions: ["read"], grants: [] }],
    }),
    ["PUT " + settings]: () =>
      failure(revision++ === 4 ? "FILE_CHANGED" : "FILE_WRITE_UNAVAILABLE"),
  });
  await openSite();
  await click("一键补齐此目录证书权限");
  expect(page.get("[role=alert]").text()).toContain("已变更");
  await click("刷新目录");
  await click("一键补齐此目录证书权限");
  expect(writes().map((w) => w.body.revision)).toEqual([4, 5]);
  expect(page.get("[role=alert]").text()).toContain("无法安全写入");
  expect(field("root_id").element.value).toBe("");
});

it("opens the wizard from the new tab, escapes fields and previews only valid URLs", async () => {
  const custom = { ...gateway, https_port: 8443, site_count: 3 };
  await start({
    [sites]: {
      items: [
        site,
        {
          ...site,
          id: "disabled",
          enabled: false,
          domain: "off.example.com",
          deployment_status: null,
        },
        {
          ...site,
          id: "unsafe",
          domain: "user@evil.test",
          upstream: "<img src=x>",
        },
      ],
      gateways: [custom],
    },
  });
  await click("HTTPS 站点");
  const cards = page.get(".cert-gateways");
  expect(cards.text()).toContain(gateway.certs_host_dir);
  expect(cards.text()).toContain("3 个站点");
  expect(cards.text()).toContain("版本 1");
  expect(page.get(table).text()).toContain(site.cert_name);
  expect(page.get(table).text()).toContain("分发成功");
  expect(page.get(table).text()).toContain("目标缺失");
  expect(page.get(table).text()).toContain("已停用");
  expect(page.get(table).text()).toContain("<img src=x>");
  expect(page.find("img").exists()).toBe(false);
  expect(page.findAll(table + " a")).toHaveLength(1);
  expect(page.get(table + " a").attributes()).toMatchObject({
    href: "https://" + site.domain + ":8443",
    target: "_blank",
    rel: "noopener noreferrer",
  });
  expect(siteUrl(site, gateway)).toBe("https://" + site.domain);
  expect(siteUrl(site, { ...gateway, https_port: 65536 })).toBeUndefined();
  expect(siteUrl(site, { ...gateway, stack_id: null })).toBeUndefined();
  expect(siteUrl({ ...site, gateway_stack_id: null }, gateway)).toBeUndefined();
  await click(bind);
  expect(field("cert_id").element.value).toBe("");
  await set("cert_id", certificate.id);
  expect(field("domain").element.value).toBe(site.domain);
});

it("filters both lists by device, debounces search and keeps a gateway with no matching sites", async () => {
  const second = { ...agent, id: "second", name: "备用设备" };
  const other = { ...gateway, device_id: second.id, site_count: 0 };
  const filtered = sites + "?device_id=" + agent.id;
  const searched = filtered + "&q=A+%26+B";
  const { reads } = await start({
    "/devices": { devices: [agent, second] },
    [sites]: (path: string) => ({
      items: path === searched ? [] : [site],
      gateways: path === sites ? [gateway, other] : [gateway],
    }),
  });
  await click("HTTPS 站点");
  expect(page.findAll(".cert-gateways article")).toHaveLength(2);
  await set("device_id", agent.id, ".cert-toolbar");
  expect(reads(filtered)).toHaveLength(1);
  expect(page.findAll(".cert-gateways article")).toHaveLength(1);
  expect(page.get(".cert-gateways").text()).not.toContain(second.name);
  await set("q", "  A & B  ", ".cert-toolbar");
  await tick(249);
  expect(reads(searched)).toHaveLength(0);
  expect(page.get(table).text()).toContain(site.domain);
  await tick(1);
  expect(reads(searched)).toHaveLength(1);
  expect(page.find(table).exists()).toBe(false);
  expect(page.get(".cert-empty").text()).toContain("没有符合筛选条件");
  expect(page.get(".cert-gateways").text()).toContain(gateway.certs_host_dir);
  await set("q", "", ".cert-toolbar");
  await tick(250);
  expect(reads(filtered)).toHaveLength(2);
  expect(page.get(table).text()).toContain(site.domain);
});

it("edits without changing device, toggles with the latest site revision and tracks online removal", async () => {
  let current = { ...site, revision: 11 };
  let removed = false;
  let status = "SUCCEEDED";
  let index = 0;
  const { writes, paths } = await start({
    [sites]: () => ({ items: removed ? [] : [current], gateways: [gateway] }),
    ["PUT " + sitePath]: () => {
      index++;
      current = {
        ...current,
        upstream: "api:8088",
        revision: current.revision + 1,
        enabled: index !== 2,
      };
      return { ...result, site: current, task_id: "task-" + index };
    },
    ["/tasks/task-1"]: { status: "SUCCEEDED" },
    ["/tasks/task-2"]: () => ({ status }),
    ["/tasks/task-3"]: { status: "SUCCEEDED" },
    ["DELETE " + sitePath]: () => {
      removed = true;
      return { gateway_synced: true, task_id };
    },
  });
  await click("HTTPS 站点");
  await click("编辑");
  expect(field("device_id").element.disabled).toBe(true);
  expect(field("upstream").element.value).toBe(site.upstream);
  await set("upstream", "api:8088");
  await click("保存并部署");
  expect(writes()[0]).toEqual({
    url: "/api/v1" + sitePath,
    method: "PUT",
    body: {
      v: 1,
      revision: 11,
      domain: site.domain,
      cert_id: site.cert_id,
      upstream: "api:8088",
    },
  });
  expect(page.get(dialog).text()).toContain("部署成功");
  await close();
  expect(page.get(table).text()).toContain("api:8088");
  status = "SENT";
  await click("停用");
  expect(button("启用").attributes("disabled")).toBeDefined();
  expect(page.get(".cert-receipt").text()).not.toContain("部署成功");
  expect(page.find(table + " a").exists()).toBe(false);
  status = "SUCCEEDED";
  await tick();
  await click("启用");
  expect(
    writes()
      .slice(1)
      .map((w) => w.body),
  ).toEqual([
    { v: 1, revision: 12, enabled: false },
    { v: 1, revision: 13, enabled: true },
  ]);
  await click("删除", table);
  await click("确认删除");
  expect(writes()[3]).toEqual({
    url: "/api/v1" + sitePath,
    method: "DELETE",
    body: { v: 1, revision: 14 },
  });
  expect(paths()).toContain(task);
  expect(page.find(table).exists()).toBe(false);
  expect(page.get(".cert-receipt").text()).toContain("部署成功");
});

it("tracks a missed delivery with a task ID without reporting the device as offline", async () => {
  let removed = false;
  let status = "QUEUED";
  const { reads } = await start({
    [sites]: () => ({ items: removed ? [] : [site], gateways: [gateway] }),
    ["DELETE " + sitePath]: () => {
      removed = true;
      return { task_id, gateway_synced: false };
    },
    [task]: () => ({ task_id, status }),
  });
  await click("HTTPS 站点");
  await click("删除", table);
  await click("确认删除");
  const warning = page.get(".notice.warning").text();
  expect(warning).toContain("未能投递");
  expect(warning).toContain("立即同步");
  expect(warning).not.toContain("离线");
  expect(button("立即同步").attributes("disabled")).toBeDefined();
  expect(reads(task)).toHaveLength(1);
  status = "SUCCEEDED";
  await tick();
  expect(reads(task)).toHaveLength(2);
  expect(page.find(".notice.warning").exists()).toBe(false);
  expect(page.get(".cert-receipt").text()).toContain("部署成功");
});

it("keeps an offline deletion warning until manual sync succeeds and uses fresh revisions to change ports", async () => {
  let removed = false;
  let current = { ...gateway, revision: 5 };
  let status = "RUNNING";
  const { writes, paths } = await start({
    [sites]: () => ({
      items: removed ? [] : [site],
      gateways: [current],
    }),
    ["DELETE " + sitePath]: () => {
      removed = true;
      current = { ...current, revision: 6, site_count: 0 };
      return { task_id: null, gateway_synced: false };
    },
    ["POST " + gatewayPath + "/sync"]: () => {
      current = { ...current, revision: 7 };
      return { gateway: current, task_id };
    },
    ["PUT " + gatewayPath]: () => {
      current = {
        ...current,
        revision: 8,
        bind_address: "127.0.0.1",
        http_port: 8081,
        https_port: 8443,
      };
      return { gateway: current, task_id: "ports" };
    },
    [task]: () => ({ status }),
    "/tasks/ports": { status: "SUCCEEDED" },
  });
  await click("HTTPS 站点");
  await click("删除", table);
  await click("确认删除");
  expect(writes()[0]).toEqual({
    url: "/api/v1" + sitePath,
    method: "DELETE",
    body: { v: 1, revision: site.revision },
  });
  expect(page.get(".notice.warning").text()).toContain(
    "站点记录已删除，但设备当前离线",
  );
  expect(page.get(".notice.warning").text()).toContain("立即同步");
  expect(paths().filter((path) => path.startsWith("/tasks/"))).toEqual([]);
  expect(page.get(".cert-gateways").text()).toContain("0 个站点");
  await click("立即同步");
  expect(writes()[1]).toEqual({
    url: "/api/v1" + gatewayPath + "/sync",
    method: "POST",
    body: { v: 1, revision: 6 },
  });
  expect(page.get(".notice.warning").text()).toContain("离线");
  expect(page.get(".cert-receipt").text()).toContain("正在部署网关");
  status = "SUCCEEDED";
  await tick();
  expect(page.find(".notice.warning").exists()).toBe(false);
  expect(page.get(".cert-receipt").text()).toContain("部署成功");
  await click("查看任务详情");
  expect(mounted.emitted("task")).toEqual([[task_id]]);
  await click("修改端口");
  await set("bind_address", "127.0.0.1");
  await set("http_port", "8081");
  await set("https_port", "8443");
  await click("保存并部署");
  expect(writes()[2]).toEqual({
    url: "/api/v1" + gatewayPath,
    method: "PUT",
    body: {
      v: 1,
      revision: 7,
      bind_address: "127.0.0.1",
      http_port: 8081,
      https_port: 8443,
    },
  });
  expect(page.find(dialog).exists()).toBe(false);
  expect(page.get(".cert-gateways").text()).toContain("127.0.0.1:8081 / 8443");
  expect(page.get(".cert-gateways").text()).toContain("版本 8");
  expect(paths()).toContain("/tasks/ports");
  expect(page.get(".cert-receipt").text()).toContain("部署成功");
});

it("tracks a changed gateway through failure and cleans up a pending sync when leaving the tab", async () => {
  let status = "RUNNING";
  const { paths } = await start({
    ["PUT " + gatewayPath]: { gateway, task_id },
    ["POST " + gatewayPath + "/sync"]: { gateway, task_id: "sync" },
    [task]: () => ({ status }),
    "/tasks/sync": { status: "RUNNING" },
  });
  await click("HTTPS 站点");
  await click("修改端口");
  await set("https_port", "8443");
  await click("保存并部署");
  expect(page.get(".cert-receipt").text()).toContain("正在部署网关");
  status = "FAILED";
  await tick();
  expect(page.get(".cert-receipt.danger").text()).toContain("部署失败");
  await click("立即同步");
  await tick(0); // Flush immediate DOM focus and selection events before counting poll timers.
  expect(vi.getTimerCount()).toBe(1);
  await click("证书列表");
  expect(vi.getTimerCount()).toBe(0);
  await tick(8000);
  expect(paths().filter((p) => p === "/tasks/sync")).toHaveLength(1);
});

it("explains how to release a referenced certificate and preserves future diagnostic codes", async () => {
  await start({
    ["DELETE " + certs + "/" + certificate.id]: () =>
      failure("CERT_SITE_IN_USE"),
  });
  await click("删除", "tbody tr:first-child");
  await click("确认删除");
  const message = page.get(dialog + " [role=alert]").text();
  expect(message).toContain("仍被 HTTPS 站点引用");
  expect(message).toContain("已停用");
  expect(message).toContain("更换绑定证书或删除相关站点");
  for (const code of [
    "INVALID_SITE_DOMAIN",
    "CERT_DOMAIN_MISMATCH",
    "INVALID_SITE_UPSTREAM",
    "INVALID_GATEWAY_CONFIG",
    "INVALID_COMPOSE_YAML",
    "SITE_NOT_FOUND",
    "GATEWAY_NOT_FOUND",
    "SITE_DOMAIN_EXISTS",
    "CERT_SITE_IN_USE",
    "DOCKER_COMPOSE_AGENT_UPDATE_REQUIRED",
    "DOCKER_STACK_BUSY",
    "DOCKER_STACK_EXISTS",
    "FILE_WRITE_UNAVAILABLE",
    "FILE_OVERLAP",
  ])
    expect(certError(code)).toMatch(/[\u4e00-\u9fff]/);
  expect(certError("DOCKER_FUTURE_ERROR")).toBe("DOCKER_FUTURE_ERROR");
  expect(certError("FUTURE_SITE_ERROR")).toBe("FUTURE_SITE_ERROR");
});

it("starts PEM import instead of binding when no certificate can be used", async () => {
  const { writes } = await start({ [certs]: { items: [] }, [sites]: empty });
  await click("HTTPS 站点");
  expect(page.text()).toContain("暂无可绑定的证书");
  expect(page.findAll("button").some((b) => b.text() === bind)).toBe(false);
  await click("上传 PEM");
  expect(field("source").element.value).toBe("manual");
  await close();
  expect(page.text()).toContain("DNS 签发");
  expect(writes()).toEqual([]);
});
