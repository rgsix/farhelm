import { afterEach, expect, it, vi } from "vitest";
import {
  DOMWrapper,
  flushPromises,
  mount,
  type VueWrapper,
} from "@vue/test-utils";
import type { User } from "../src/api/types";
import * as clipboard from "../src/clipboard";
import CertCenterPanel from "../src/components/CertCenterPanel.vue";
import {
  certError,
  certTime,
  type CertificateDetail,
  type Deployment,
  type DnsProvider,
} from "../src/cert-center";

const admin: User = {
  id: "admin",
  role: "admin",
  username: "admin",
  device_scope: "*",
  group_ids: ["ops"],
};
const certs = "/cert-center/certificates";
const dns = "/cert-center/dns-providers";
const detail = certs + "/cert";
const deployments = detail + "/deployments";
const agent = "/devices/host%201";
const version = { created_at: 1, updated_at: 2, revision: 7 };
const provider: DnsProvider = {
  ...version,
  id: "provider",
  name: "共享域名",
  provider: "cloudflare",
  credential_summary: "API Token ••••",
};
const device = {
  id: "host 1",
  name: "生产入口",
  control_online: true,
  connection_kind: "agent",
  revoked_at: null,
};
const root = {
  name: "专用目录",
  path: "/srv/ssl",
  id: "ssl",
  actions: ["read", "write", "upload", "permissions"],
};
const builtin = {
  ...root,
  id: "system",
  name: "服务器根目录",
  path: "/",
  builtin: true,
};
const target: Deployment = {
  ...version,
  revision: 19,
  id: "destination",
  device_id: device.id,
  cert_id: "cert",
  root_id: root.id,
  target_dir: "public",
  cert_filename: "fullchain.pem",
  key_filename: "privkey.pem",
  auto_deploy: true,
  reload_kind: "none",
  reload_target: null,
  reload_action: null,
  last_status: "idle",
  last_error: null,
  last_task_id: null,
  last_deployed_at: null,
  last_cert_fingerprint: null,
};
const cert: CertificateDetail = {
  ...version,
  id: "cert",
  name: "入口证书",
  domains: ["example.com", "*.example.com"],
  source: "acme_dns",
  dns_provider_id: provider.id,
  acme_email: "ops@example.com",
  auto_renew: true,
  renew_before_days: 30,
  status: "valid",
  issuer: "证书签发机构",
  subject: "CN=example.com",
  fingerprint: "b".repeat(64),
  valid_from: 1000,
  expires_at: 9000000000,
  days_remaining: 80,
  last_error: null,
  last_attempt_at: null,
  next_attempt_at: null,
  retry_allowed_at: null,
  deployment_count: 0,
  deployment_status: "idle",
  cert_pem: "public chain\n<img src=x>",
  deployments: [],
};
const pending: CertificateDetail = {
  ...cert,
  status: "pending",
  fingerprint: null,
  valid_from: null,
  expires_at: null,
  days_remaining: null,
  cert_pem: null,
};
function withTarget(changes: Partial<Deployment> = {}): CertificateDetail {
  return {
    ...cert,
    deployment_count: 1,
    deployment_status: changes.last_status ?? "idle",
    deployments: [{ ...target, ...changes }],
  };
}
function list(...rows: CertificateDetail[]) {
  return {
    items: rows.map(({ cert_pem, deployments, ...summary }) => summary),
  };
}
const failure = (error: string, status = 409) =>
  Response.json({ v: 1, error }, { status });
function server(routes: Record<string, unknown> = {}) {
  const responses: Record<string, unknown> = {
    [certs]: list(cert),
    [detail]: { certificate: cert },
    [dns]: { items: [provider] },
    "/devices": { devices: [device] },
    [agent + "/files/roots"]: { roots: [root] },
    ...routes,
  };
  const fetch = vi.fn(async (url: string, request: RequestInit) => {
    const path = url.slice("/api/v1".length);
    const route =
      request.method === "GET"
        ? path.split("?")[0]
        : request.method + " " + path;
    const response = responses[route];
    const data = typeof response === "function" ? await response() : response;
    if (data === undefined) return failure("UNEXPECTED_REQUEST", 400);
    return data instanceof Response ? data : Response.json({ v: 1, ...data });
  });
  vi.stubGlobal("fetch", fetch);
  return {
    paths: () => fetch.mock.calls.map(([url]) => url.slice("/api/v1".length)),
    writes: () =>
      fetch.mock.calls
        .filter(([, request]) => request.method !== "GET")
        .map(([url, request]) => ({
          path: url,
          method: request.method,
          body: JSON.parse(String(request.body)),
        })),
  };
}

let mounted: VueWrapper;
const wrapper = new DOMWrapper(document.body);
afterEach(() => {
  mounted?.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function panel() {
  mounted = mount(CertCenterPanel, {
    props: { user: admin },
    attachTo: document.body,
  });
  await flushPromises();
}
const dialog = '[role="dialog"]';
function button(text: string, scope = "") {
  const found = wrapper
    .findAll(scope + " button")
    .find((b) => b.text() === text);
  expect(found, "missing " + text).toBeDefined();
  return found!;
}
async function click(text: string, scope = "") {
  await button(text, scope).trigger("click");
  await flushPromises();
}
const field = (name: string, scope = dialog) =>
  wrapper.get<HTMLInputElement>(scope + ' [name="' + name + '"]');
async function set(name: string, value: string | boolean, scope = dialog) {
  await field(name, scope).setValue(value);
  await flushPromises();
}
async function submit() {
  await wrapper.get(dialog + " form").trigger("submit");
  await flushPromises();
}
async function tick(ms = 2000) {
  await vi.advanceTimersByTimeAsync(ms);
  await flushPromises();
}

it.each([
  ["cloudflare", { api_token: "example-token" }],
  [
    "aliyun",
    { access_key_id: "example-id", access_key_secret: "example-secret" },
  ],
  ["tencent", { secret_id: "example-id", secret_key: "example-key" }],
] as const)(
  "creates a %s DNS provider with only its own nested credentials",
  async (kind, credentials) => {
    const { writes } = server({ ["POST " + dns]: { provider } });
    await panel();
    await click("DNS 服务商");
    expect(wrapper.text()).toContain(provider.credential_summary);
    await click("新增 DNS 服务商");
    await set("name", "生产 DNS");
    await set("provider", kind);
    expect(wrapper.findAll('input[type="password"]')).toHaveLength(
      Object.keys(credentials).length,
    );
    for (const [key, value] of Object.entries(credentials)) {
      expect(field(key).attributes("type")).toBe("password");
      await set(key, value);
    }
    await submit();
    expect(writes()).toEqual([
      {
        path: "/api/v1" + dns,
        method: "POST",
        body: { v: 1, name: "生产 DNS", provider: kind, credentials },
      },
    ]);
    expect(wrapper.find(dialog).exists()).toBe(false);
    await click("新增 DNS 服务商");
    await set("provider", kind);
    for (const key of Object.keys(credentials))
      expect(field(key).element.value).toBe("");
  },
);

it("retains credentials only for the same provider, clears stale input and explains an in-use deletion", async () => {
  const path = dns + "/" + provider.id;
  const { writes } = server({
    ["PUT " + path]: { provider },
    ["DELETE " + path]: () => failure("DNS_PROVIDER_IN_USE"),
  });
  await panel();
  await click("DNS 服务商");
  await click("编辑");
  expect(field("keep_credentials").element.checked).toBe(true);
  expect(wrapper.find('input[type="password"]').exists()).toBe(false);
  await set("name", "新名称");
  await submit();
  expect(writes()[0]).toEqual({
    path: "/api/v1" + path,
    method: "PUT",
    body: {
      v: 1,
      revision: provider.revision,
      name: "新名称",
      provider: "cloudflare",
      keep_credentials: true,
    },
  });
  await click("编辑");
  await set("keep_credentials", false);
  await set("api_token", "old-value");
  await set("provider", "aliyun");
  expect(wrapper.find('[name="keep_credentials"]').exists()).toBe(false);
  await submit();
  expect(writes()).toHaveLength(1);
  expect(wrapper.get('[role="alert"]').text()).toContain("完整填写");
  await set("access_key_id", "id");
  await set("access_key_secret", "secret");
  await submit();
  expect(writes()[1].body).toEqual({
    v: 1,
    revision: 7,
    name: provider.name,
    provider: "aliyun",
    credentials: { access_key_id: "id", access_key_secret: "secret" },
  });
  await click("删除");
  await submit();
  expect(writes()[2]).toEqual({
    path: "/api/v1" + path,
    method: "DELETE",
    body: { v: 1, revision: 7 },
  });
  expect(wrapper.get('[role="alert"]').text()).toContain("仍被证书引用");
});

it("encodes list filters and highlights expiring and expired entries", async () => {
  vi.useFakeTimers();
  const { paths } = server({
    [certs]: list(
      { ...cert, status: "expiring", days_remaining: 30 },
      { ...cert, id: "second", status: "expired", days_remaining: -2 },
    ),
  });
  await panel();
  expect(wrapper.get(".cert-days.text-warning").text()).toContain("30 天");
  expect(wrapper.get(".cert-days.text-danger").text()).toContain("已过期 2 天");
  expect(wrapper.text()).toContain("*.example.com");
  await set("q", "a & b", ".cert-toolbar");
  await tick(250);
  await set("status", "expiring", ".cert-toolbar");
  await set("source", "acme_dns", ".cert-toolbar");
  expect(paths().at(-1)).toBe(
    certs + "?q=a+%26+b&status=expiring&source=acme_dns",
  );
  await wrapper.get("form.cert-toolbar").trigger("submit");
  await flushPromises();
  expect(paths().at(-1)).toBe(paths().at(-2));
});

it("clears the pasted private key immediately on submit, maps key mismatch and imports both local files", async () => {
  let finish!: (value: Response) => void;
  let attempt = 0;
  const { writes } = server({
    ["POST " + certs]: () =>
      ++attempt === 1
        ? new Promise<Response>((resolve) => {
            finish = resolve;
          })
        : { certificate: cert },
  });
  await panel();
  await click("新增证书");
  await set("source", "manual");
  await set("name", "外部签发");
  await set("cert_pem", "chain");
  await set("key_pem", "invalid-key");
  await submit();
  expect(field("key_pem").element.value).toBe("");
  expect(writes()[0].body).toEqual({
    v: 1,
    name: "外部签发",
    source: "manual",
    cert_pem: "chain",
    key_pem: "invalid-key",
    renew_before_days: 30,
  });
  finish(failure("CERT_KEY_MISMATCH", 400));
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("证书与私钥不匹配");
  const inputs = wrapper.findAll<HTMLInputElement>('input[type="file"]');
  expect(inputs).toHaveLength(2);
  for (const [index, text] of ["new-chain", "new-key"].entries()) {
    expect(inputs[index].attributes("accept")).toBe(".pem,.crt,.cer,.key,.txt");
    Object.defineProperty(inputs[index].element, "files", {
      value: [new File([text], "cert.pem")],
    });
    await inputs[index].trigger("change");
  }
  await vi.waitFor(() =>
    expect(field("key_pem").element.value).toBe("new-key"),
  );
  expect(field("cert_pem").element.value).toBe("new-chain");
  await submit();
  expect(writes()[1].body).toMatchObject({
    cert_pem: "new-chain",
    key_pem: "new-key",
  });
  expect(wrapper.find(dialog).exists()).toBe(false);
});

it("preserves manual PEM when editing metadata, requires paired replacements and deletes with the displayed revision", async () => {
  const row = { ...cert, source: "manual" as const, auto_renew: false };
  const { writes } = server({
    [certs]: list(row),
    ["PUT " + detail]: { certificate: row },
    ["DELETE " + detail]: {},
  });
  await panel();
  await click("编辑");
  expect(field("source").attributes("disabled")).toBeDefined();
  await set("cert_pem", "replacement");
  await submit();
  expect(wrapper.get('[role="alert"]').text()).toContain("成对填写");
  expect(writes()).toHaveLength(0);
  await set("cert_pem", "");
  await set("renew_before_days", "21");
  await submit();
  expect(writes()[0]).toEqual({
    path: "/api/v1" + detail,
    method: "PUT",
    body: { v: 1, revision: 7, name: row.name, renew_before_days: 21 },
  });
  await click("删除");
  expect(wrapper.get(dialog).text()).toContain("文件会保留");
  await submit();
  expect(writes()[1]).toEqual({
    path: "/api/v1" + detail,
    method: "DELETE",
    body: { v: 1, revision: 7 },
  });
});

it("adds a missing provider in place, submits wildcard DNS-01 and polls through issuance to a valid certificate", async () => {
  vi.useFakeTimers();
  let row = { ...pending, status: "issuing" as const } as CertificateDetail;
  const { paths, writes } = server({
    [dns]: { items: [] },
    ["POST " + dns]: { provider },
    [certs]: () => list(row),
    ["POST " + certs]: { certificate: row },
    [detail]: () => ({ certificate: row }),
  });
  await panel();
  await click("新增证书");
  await set("name", "多域名");
  await set("domains", "example.com, *.example.com\nlogin.example.com");
  await click("新增 DNS 服务商", dialog);
  await set("name", provider.name);
  await set("api_token", "test-value");
  await submit();
  expect(field("name").element.value).toBe("多域名");
  expect(field("dns_provider_id").element.value).toBe(provider.id);
  await set("acme_email", cert.acme_email!);
  await submit();
  expect(writes()[1]).toEqual({
    path: "/api/v1" + certs,
    method: "POST",
    body: {
      v: 1,
      name: "多域名",
      domains: [...cert.domains, "login.example.com"],
      source: "acme_dns",
      acme_email: cert.acme_email,
      dns_provider_id: provider.id,
      renew_before_days: 30,
      auto_renew: true,
      issue_now: true,
    },
  });
  expect(wrapper.get(dialog).text()).toContain("签发中");
  await tick(1999);
  expect(paths()).not.toContain(detail);
  await tick(1);
  expect(paths().filter((p) => p === detail)).toHaveLength(1);
  row = cert;
  await tick();
  expect(wrapper.get(dialog + " .cert-badge").text()).toBe("有效");
  expect(wrapper.get("table .cert-days").text()).toContain("剩余 80 天");
  const calls = paths().length;
  await tick(10000);
  expect(paths()).toHaveLength(calls);
});

it("omits immutable fields on ACME edits and allows deferring the first issuance", async () => {
  const { writes } = server({
    ["PUT " + detail]: { certificate: cert },
    ["POST " + certs]: { certificate: pending },
  });
  await panel();
  await click("编辑");
  expect(field("domains").attributes("readonly")).toBeDefined();
  expect(field("source").attributes("disabled")).toBeDefined();
  expect(wrapper.find('[name="issue_now"]').exists()).toBe(false);
  await set("auto_renew", false);
  await submit();
  expect(writes()[0].body).toEqual({
    v: 1,
    revision: 7,
    name: cert.name,
    dns_provider_id: provider.id,
    acme_email: cert.acme_email,
    auto_renew: false,
    renew_before_days: 30,
  });
  await click("新增证书");
  await set("name", "延迟签发");
  await set("domains", "*.example.com");
  await set("acme_email", cert.acme_email!);
  await set("dns_provider_id", provider.id);
  await set("issue_now", false);
  await submit();
  expect(writes()[1].body.issue_now).toBe(false);
  expect(wrapper.find(dialog).exists()).toBe(false);
});

it("escapes untrusted text, copies only the public chain and respects the retry window for renewal", async () => {
  vi.useFakeTimers();
  const retry = Date.now() + 180000;
  const write = vi.spyOn(clipboard, "copyText").mockResolvedValue();
  const row: CertificateDetail = {
    ...cert,
    domains: ["<img src=x>"],
    status: "error",
    last_error: "ACME_RATE_LIMITED",
    retry_allowed_at: retry,
  };
  const { paths, writes } = server({
    [certs]: list(row),
    [detail]: { certificate: { ...row, key_pem: "forbidden" } },
    ["POST " + detail + "/issue"]: {
      certificate: {
        ...row,
        status: "renewing",
        revision: 8,
        last_error: null,
      },
    },
  });
  await panel();
  expect(button("立即续签").attributes("disabled")).toBeDefined();
  await click("详情与分发");
  const drawer = wrapper.get(dialog);
  expect(drawer.text()).toContain(certTime(retry));
  expect(drawer.text()).toContain("限流");
  expect(drawer.text()).toContain(cert.fingerprint);
  expect(drawer.text()).toContain(cert.subject);
  expect(drawer.text()).toContain(cert.issuer);
  expect(drawer.text()).not.toContain("forbidden");
  expect(wrapper.find("img").exists()).toBe(false);
  expect(drawer.get("pre").element.textContent).toBe(cert.cert_pem);
  await click("复制证书链");
  expect(write).toHaveBeenCalledWith(cert.cert_pem);
  expect(button("立即续签", dialog).attributes("disabled")).toBeDefined();
  await tick(180000);
  expect(button("立即续签", dialog).attributes("disabled")).toBeUndefined();
  await click("立即续签", dialog);
  expect(writes()[0]).toEqual({
    path: "/api/v1" + detail + "/issue",
    method: "POST",
    body: { v: 1, revision: 7 },
  });
  expect(wrapper.get(dialog).text()).toContain("续签中");
  await wrapper.get(dialog + ' [aria-label="关闭"]').trigger("click");
  await tick(4000);
  expect(paths().filter((p) => p === detail)).toHaveLength(1);
});

it.each(["issuing", "renewing", "deploying"] as const)(
  "refreshes a busy %s list until terminal and releases timers on unmount",
  async (status) => {
    vi.useFakeTimers();
    let busy = true;
    const { paths } = server({
      [certs]: () =>
        list(
          !busy
            ? cert
            : status === "deploying"
              ? withTarget({ last_status: status })
              : { ...cert, status },
        ),
    });
    await panel();
    await tick();
    expect(paths()).toEqual([certs, certs]);
    busy = false;
    await tick();
    await tick(8000);
    expect(paths()).toEqual([certs, certs, certs]);
    busy = true;
    await wrapper.get(".cert-toolbar").trigger("submit");
    await flushPromises();
    mounted.unmount();
    await tick(4000);
    expect(paths()).toHaveLength(4);
  },
);

const reloadRoutes = {
  [agent + "/docker/containers"]: {
    items: [{ id: "container-1", name: "proxy" }],
  },
  [agent + "/docker/stacks"]: { items: [{ id: "stack-1", name: "site" }] },
  [agent + "/services"]: {
    items: [{ unit: "nginx.service" }, { unit: "web@public.service" }],
  },
  [agent + "/services/nginx.service"]: {
    actions: ["start", "reload", "restart", "stop"],
  },
  [agent + "/services/web%40public.service"]: { actions: ["start", "stop"] },
};
it("saves a new default deployment without root_id, target_dir or self authorization", async () => {
  const { paths, writes } = server({
    [agent + "/files/roots"]: { roots: [root, builtin] },
    ["POST " + deployments]: { deployment: target },
  });
  await panel();
  await click("详情与分发");
  await click("新增分发目标");
  await set("device_id", device.id);
  expect(field("use_default_dir").element.checked).toBe(true);
  expect(wrapper.get(dialog).text()).toContain("/var/lib/farhelm-certs/cert");
  expect(wrapper.find('[name="root_id"], [name="target_dir"]').exists()).toBe(
    false,
  );
  expect(paths()).not.toContain(agent + "/files/settings");
  await click("保存目标");
  expect(writes()).toHaveLength(1);
  expect(writes()[0]).toMatchObject({
    path: "/api/v1" + deployments,
    method: "POST",
    body: { v: 1, device_id: device.id },
  });
  expect(writes()[0].body).not.toHaveProperty("root_id");
  expect(writes()[0].body).not.toHaveProperty("target_dir");
});

it.each([
  [builtin.id, "srv/keys"],
  [root.id, "site"],
  [root.id, ""],
])(
  "keeps an explicit deployment path on %s including an empty target_dir (%s)",
  async (rootId, dir) => {
    const { writes } = server({
      [agent + "/files/roots"]: { roots: [root, builtin] },
      ["POST " + deployments]: { deployment: target },
    });
    await panel();
    await click("详情与分发");
    await click("新增分发目标");
    await set("device_id", device.id);
    await set("use_default_dir", false);
    expect(field("root_id").element.value).toBe(builtin.id);
    expect(field("root_id").text()).toContain("系统默认根目录");
    await set("root_id", rootId);
    await set("target_dir", dir);
    await click("保存目标");
    expect(writes()[0].body).toMatchObject({
      root_id: rootId,
      target_dir: dir,
    });
  },
);

it("preserves edits to existing roots and sends the resolved path when resetting via PUT", async () => {
  const path = deployments + "/" + target.id;
  const { writes } = server({
    [detail]: { certificate: withTarget() },
    [agent + "/files/roots"]: { roots: [builtin, root] },
    ["PUT " + path]: { deployment: target },
  });
  await panel();
  await click("详情与分发");
  await click("编辑", dialog);
  expect(field("use_default_dir").element.checked).toBe(false);
  expect(field("root_id").element.value).toBe(target.root_id);
  expect(field("target_dir").element.value).toBe(target.target_dir);
  await set("use_default_dir", true);
  await click("保存目标");
  expect(writes()[0]).toMatchObject({
    method: "PUT",
    body: {
      revision: target.revision,
      root_id: builtin.id,
      target_dir: "var/lib/farhelm-certs/cert",
    },
  });
});

it("never auto-selects a read-only built-in root or offers to edit its permissions", async () => {
  const { writes } = server({
    [agent + "/files/roots"]: { roots: [{ ...builtin, actions: ["read"] }] },
    [agent + "/files/settings"]: { roots: [{ ...builtin, grants: [] }] },
  });
  await panel();
  await click("详情与分发");
  await click("新增分发目标");
  await set("device_id", device.id);
  expect(
    wrapper.find('[name="use_default_dir"], [name="grant_root_id"]').exists(),
  ).toBe(false);
  expect(button("保存目标").attributes("disabled")).toBeDefined();
  expect(writes()).toHaveLength(0);
});

it("limits deployment to eligible Agent roots, discovers all reload kinds and validates service actions", async () => {
  const { paths, writes } = server({
    ...reloadRoutes,
    "/devices": {
      devices: [
        device,
        { ...device, id: "revoked", name: "撤销设备", revoked_at: 11 },
        { ...device, id: "ssh", name: "纯 SSH", connection_kind: "ssh" },
      ],
    },
    [agent + "/files/roots"]: {
      roots: [
        root,
        ...root.actions.map((missing) => ({
          ...root,
          id: missing,
          name: "缺少 " + missing,
          actions: root.actions.filter((a) => a !== missing),
        })),
      ],
    },
    ["POST " + deployments]: { deployment: target },
  });
  await panel();
  await click("详情与分发");
  await click("新增分发目标");
  expect(field("device_id").text()).toContain(device.name);
  expect(field("device_id").text()).not.toMatch(/撤销设备|纯 SSH/);
  await set("device_id", device.id);
  expect(field("root_id").text()).toContain(root.path);
  expect(field("root_id").text()).not.toContain("缺少");
  expect(paths()).not.toContain(agent + "/files/settings");
  await set("root_id", root.id);
  await set("target_dir", "../etc");
  await submit();
  expect(wrapper.get('[role="alert"]').text()).toContain("相对子目录");
  expect(writes()).toHaveLength(0);
  await set("target_dir", "https/default");
  await set("reload_kind", "docker_container");
  expect(field("reload_target").text()).toContain("proxy");
  await set("reload_target", "container-1");
  await set("reload_kind", "docker_stack");
  expect(field("reload_target").text()).toContain("site");
  expect(field("reload_target").element.value).toBe("");
  expect(wrapper.get(dialog).text()).toContain("Caddy HTTPS 反向代理");
  await set("reload_kind", "systemd_service");
  expect(paths()).toContain(agent + "/services?operable=true");
  await set("reload_target", "web@public.service");
  expect(paths()).toContain(agent + "/services/web%40public.service");
  expect(field("reload_action").element.disabled).toBe(true);
  expect(button("保存目标").attributes("disabled")).toBeDefined();
  await set("reload_target", "nginx.service");
  expect(
    field("reload_action")
      .findAll("option")
      .map((o) => o.attributes("value")),
  ).toEqual(["", "reload", "restart"]);
  await set("reload_action", "reload");
  await submit();
  expect(writes()).toEqual([
    {
      path: "/api/v1" + deployments,
      method: "POST",
      body: {
        v: 1,
        device_id: device.id,
        root_id: root.id,
        target_dir: "https/default",
        cert_filename: "fullchain.pem",
        key_filename: "privkey.pem",
        auto_deploy: true,
        reload_kind: "systemd_service",
        reload_target: "nginx.service",
        reload_action: "reload",
      },
    },
  ]);
});

it.each([
  ["docker_container", "container-1", "restart"],
  ["docker_stack", "stack-1", "restart"],
  ["none", null, null],
] as const)(
  "updates a %s target, then removes it by target revision without deleting device files",
  async (kind, id, action) => {
    const path = deployments + "/" + target.id;
    const row = withTarget({
      reload_kind: "systemd_service",
      reload_target: "nginx.service",
      reload_action: "reload",
    });
    const { writes } = server({
      ...reloadRoutes,
      [detail]: { certificate: row },
      ["PUT " + path]: { deployment: target },
      ["DELETE " + path]: {},
    });
    await panel();
    await click("详情与分发");
    expect(wrapper.get("article").text()).toContain(
      "/srv/ssl/public/fullchain.pem",
    );
    expect(wrapper.get("article").text()).toContain(
      "/srv/ssl/public/privkey.pem",
    );
    await click("编辑", dialog);
    expect(field("root_id").element.value).toBe(root.id);
    expect(field("reload_action").element.value).toBe("reload");
    await set("reload_kind", kind);
    if (id) await set("reload_target", id);
    await set("auto_deploy", false);
    await submit();
    expect(writes()[0]).toEqual({
      path: "/api/v1" + path,
      method: "PUT",
      body: {
        v: 1,
        revision: 19,
        device_id: device.id,
        root_id: root.id,
        target_dir: "public",
        cert_filename: "fullchain.pem",
        key_filename: "privkey.pem",
        auto_deploy: false,
        reload_kind: kind,
        reload_target: id,
        reload_action: action,
      },
    });
    await click("删除", dialog);
    expect(wrapper.get(dialog).text()).toContain("保留设备上的文件");
    await click("确认删除");
    expect(writes()[1]).toEqual({
      path: "/api/v1" + path,
      method: "DELETE",
      body: { v: 1, revision: 19 },
    });
  },
);

it.each([true, false])(
  "uses the root actions in admin settings without a self grant when online=%s and no usable live root",
  async (online) => {
    const { paths } = server({
      "/devices": { devices: [{ ...device, control_online: online }] },
      [agent + "/files/roots"]: { roots: [{ ...root, actions: ["read"] }] },
      [agent + "/files/settings"]: {
        roots: [
          {
            ...root,
            grants: [
              { kind: "user", id: "admin", actions: ["read", "upload"] },
              { kind: "group", id: "ops", actions: ["write", "permissions"] },
            ],
          },
          {
            ...root,
            id: "other",
            name: "其他人的目录",
            grants: [{ kind: "user", id: "operator", actions: root.actions }],
          },
        ],
      },
    });
    await panel();
    await click("详情与分发");
    await click("新增分发目标");
    await set("device_id", device.id);
    expect(paths().includes(agent + "/files/roots")).toBe(online);
    expect(paths()).toContain(agent + "/files/settings");
    expect(field("root_id").text()).toContain(root.name);
    expect(field("root_id").text()).toContain("其他人的目录");
    expect(wrapper.get(".cert-target .notice").text()).toContain(
      "专用可写目录",
    );
  },
);

it("discards slow root and container responses after changing devices", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  server({
    "/devices": {
      devices: [device, { ...device, id: "second", name: "备用设备" }],
    },
    [agent + "/files/roots"]: async () => {
      await wait;
      return { roots: [root] };
    },
    [agent + "/docker/containers"]: async () => {
      await wait;
      return { items: [{ id: "old", name: "旧容器" }] };
    },
    "/devices/second/files/roots": {
      roots: [{ ...root, id: "new", name: "新目录" }],
    },
    "/devices/second/docker/containers": {
      items: [{ id: "current", name: "新容器" }],
    },
  });
  await panel();
  await click("详情与分发");
  await click("新增分发目标");
  await set("device_id", device.id);
  await set("reload_kind", "docker_container");
  await set("device_id", "second");
  release();
  await flushPromises();
  expect(field("root_id").text()).toContain("新目录");
  expect(field("root_id").text()).not.toContain(root.name);
  expect(field("reload_target").text()).toContain("新容器");
  expect(field("reload_target").text()).not.toContain("旧容器");
});

it.each([
  ["立即同步", "succeeded", null, "分发成功"],
  ["全部分发到设备", "partial", "CERT_RELOAD_UNKNOWN", "重载结果未知"],
  ["全部分发", "failed", "CERT_WRITE_FAILED", "证书文件写入失败"],
] as const)(
  "uses the correct revision for %s and polls until %s",
  async (label, status, error, expected) => {
    vi.useFakeTimers();
    const single = label === "立即同步";
    const path = (single ? deployments + "/" + target.id : detail) + "/deploy";
    let row = withTarget();
    const { paths, writes } = server({
      [certs]: () => list(row),
      [detail]: () => ({ certificate: row }),
      ["POST " + path]: () => {
        row = withTarget({ last_status: "deploying", revision: 20 });
        return { certificate: row };
      },
    });
    await panel();
    if (label === "全部分发") await click(label, "table");
    else {
      await click("详情与分发");
      await click(label, dialog);
    }
    expect(writes()).toEqual([
      {
        path: "/api/v1" + path,
        method: "POST",
        body: { v: 1, revision: single ? 19 : 7 },
      },
    ]);
    expect(wrapper.get("article").text()).toContain("分发中");
    expect(button("立即同步").attributes("disabled")).toBeDefined();
    const before = paths().filter((p) => p === detail).length;
    await tick();
    expect(paths().filter((p) => p === detail)).toHaveLength(before + 1);
    row = withTarget({
      last_status: status,
      revision: 20,
      last_task_id: "task-1",
      last_error: error,
      last_deployed_at: 12345678,
    });
    await tick();
    expect(paths().filter((p) => p === detail)).toHaveLength(before + 2);
    expect(wrapper.get("article").text()).toContain(expected);
    expect(wrapper.get("article").text()).toContain(certTime(12345678));
    expect(wrapper.find("table [data-status='" + status + "']").exists()).toBe(
      true,
    );
    await click("task-1");
    expect(mounted.emitted("task")).toEqual([["task-1"]]);
    const count = paths().length;
    await tick(10000);
    expect(paths()).toHaveLength(count);
  },
);

it("reports revision conflicts and reloads the latest revision without replaying the request", async () => {
  let row = withTarget();
  const { writes } = server({
    [detail]: () => ({ certificate: row }),
    ["POST " + deployments + "/" + target.id + "/deploy"]: () => {
      row = withTarget({ revision: 21 });
      return failure("REVISION_CONFLICT");
    },
  });
  await panel();
  await click("详情与分发");
  await click("立即同步");
  expect(wrapper.get('[role="alert"]').text()).toContain("版本冲突");
  expect(writes()).toHaveLength(1);
  expect(writes()[0].body.revision).toBe(19);
  await click("立即同步");
  expect(writes()[1].body.revision).toBe(21);
});

it("uses the list's certificate revision on first issue and stops polling when the workspace unmounts", async () => {
  vi.useFakeTimers();
  const issuing = { ...pending, status: "issuing", revision: 8 };
  const { paths, writes } = server({
    [certs]: list(pending),
    [detail]: { certificate: issuing },
    ["POST " + detail + "/issue"]: { certificate: issuing },
  });
  await panel();
  await click("立即签发");
  expect(writes()[0]).toEqual({
    path: "/api/v1" + detail + "/issue",
    method: "POST",
    body: { v: 1, revision: 7 },
  });
  await tick();
  expect(paths()).toContain(detail);
  mounted.unmount();
  const count = paths().length;
  await tick(5000);
  expect(paths()).toHaveLength(count);
});

it("preserves an unknown diagnostic code as plain text in the UI", async () => {
  const code = "FUTURE_DNS_ERROR";
  expect(certError(code)).toBe(code);
  server({ [certs]: () => failure("FUTURE_ERROR<img src=x>", 400) });
  await panel();
  expect(wrapper.get('[role="alert"]').text()).toContain(
    "FUTURE_ERROR<img src=x>",
  );
  expect(wrapper.find("img").exists()).toBe(false);
});
