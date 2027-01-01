import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import type { AuditEntry, Device, User } from "../src/api/types";
import { auditFields, auditSummary, auditOutcome } from "../src/audit";
import { readAppRoute, routeHash } from "../src/navigation";
import { hasPermission } from "../src/model";
import {
  type Container,
  type DockerTask,
  formatDockerImage,
  summarizeDockerPorts,
} from "../src/docker";
import DockerPanel from "../src/components/DockerPanel.vue";
import DeviceDetail from "../src/components/DeviceDetail.vue";
import TaskDetail from "../src/components/TaskDetail.vue";

const device: Device = {
  id: "设备 1",
  name: "host",
  control_online: true,
  private_data_reachable: null,
  business_healthy: null,
  last_seen: 1,
  revoked_at: null,
  agent_version: "test",
};
const user: User = {
  id: "one",
  username: "operator",
  role: "admin",
  device_scope: "*",
};
const reader: User = {
  ...user,
  role: "ops",
  permissions: ["devices.read", "docker.read"],
};
const base = "/api/v1/devices/" + encodeURIComponent(device.id) + "/docker/";
const env = {
  status: "available",
  socket_mode: "rootful",
  engine_version: "27.1",
  api_version: "1.46",
  compose_version: "2.30",
  container_count: 4,
  running_count: 1,
  image_count: 9,
};
const web: Container = {
  id: "a".repeat(64),
  name: "frontend",
  image: "nginx:1.25",
  state: "running",
  status: "Up 1 hour",
  created_at: 1,
  health: "healthy",
  ports: ["0.0.0.0:8080->80/tcp"],
  managed: true,
  compose_project: "store",
  compose_service: "web",
};
const rows = [
  web,
  ...["exited", "restarting", "paused"].map((state, i) => ({
    ...web,
    id: "job" + i,
    name: "job" + i,
    image: "alpine",
    compose_project: "jobs",
    compose_service: null,
    health: null,
    state,
    status: state,
  })),
];
const path = "containers/" + web.id;
let wrapper: VueWrapper;
afterEach(() => {
  wrapper?.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sessionStorage.clear();
});

function server(overrides: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    environment: env,
    containers: { items: rows },
    [path]: {
      ...web,
      started_at: 1,
      restart_policy: "unless-stopped",
      networks: ["lan"],
      env: ["LANG=zh_CN", "API_TOKEN=******", "DB_PASSWORD=never-show"],
      mounts: [
        { type: "bind", source: "/opt/site", destination: "/site", rw: false },
      ],
    },
    images: {
      items: [
        {
          id: "sha256:abc",
          repo_tags: ["worker:latest"],
          created_at: 1,
          size: 2048,
          containers: 3,
        },
      ],
    },
    networks: {
      items: [
        {
          id: "net",
          name: "bridge0",
          driver: "bridge",
          internal: true,
          scope: "local",
          subnets: ["172.21.0.0/16"],
          container_count: 2,
        },
      ],
    },
    volumes: {
      items: [
        {
          name: "db",
          driver: "local",
          scope: "local",
          mountpoint: "/data/db",
          created_at: null,
        },
      ],
    },
    ...overrides,
  };
  const request = vi.fn(async (url: string, options: RequestInit) => {
    const key = url.startsWith(base) ? url.slice(base.length) : url;
    const value = routes[key];
    if (value instanceof Error) throw value;
    if (typeof value === "function") return value(options);
    if (value === undefined) throw Error("Unexpected request " + url);
    return Response.json(value);
  });
  vi.stubGlobal("fetch", request);
  return request;
}
async function open(account = user, host = device) {
  wrapper = mount(DockerPanel, {
    props: { device: host, user: account },
    global: { stubs: { Teleport: true } },
  });
  await flushPromises();
}
function button(label: string, scope = "") {
  return wrapper.findAll(scope + " button").find((b) => b.text() === label)!;
}
async function click(label: string, scope = "") {
  await button(label, scope).trigger("click");
  await flushPromises();
}

it("groups wildcard bindings by host port, target and protocol, keeping scoped addresses", () => {
  const wildcards = [
    "0.0.0.0:11211->11211/tcp",
    "[::]:11211->11211/tcp",
    ":::11211->11211/tcp",
  ];
  const ports = summarizeDockerPorts([
    "11010/tcp",
    ...wildcards,
    "127.0.0.1:11211->11211/tcp",
    "192.168.1.2:11211->11211/tcp",
    "[2001:db8::1]:11211->11211/tcp",
    "0.0.0.0:11211->11211/udp",
    "[::]:11212->11211/tcp",
    "[::]:11211->11212/tcp",
    "11010/tcp",
  ]);
  expect(ports[0]).toEqual({
    kind: "published",
    label: "11211 → 11211/tcp",
    title: wildcards.join("\n"),
  });
  expect(ports.map((port) => port.label)).toEqual([
    "11211 → 11211/tcp",
    "127.0.0.1:11211 → 11211/tcp",
    "192.168.1.2:11211 → 11211/tcp",
    "[2001:db8::1]:11211 → 11211/tcp",
    "11211 → 11211/udp",
    "11212 → 11211/tcp",
    "11211 → 11212/tcp",
    "11010/tcp",
  ]);
  expect(ports.at(-1)?.kind).toBe("exposed");
});

it("keeps unrecognized port strings verbatim", () => {
  const unusual = ["unexpected", "127.0.0.1:bad->80/tcp", "9000->bad->90/udp"];
  expect(summarizeDockerPorts(unusual)).toEqual(
    unusual.map((raw) => ({ kind: "unknown", label: raw, title: raw })),
  );
  expect(summarizeDockerPorts([])).toEqual([]);
});

it("expands only the selected row, counts merged ports and leaves inspection intact", async () => {
  const exposed = Array.from({ length: 7 }, (_, i) => `${11010 + i}/tcp`);
  const published = [
    "0.0.0.0:11211->11211/tcp",
    "[::]:11211->11211/tcp",
    "0.0.0.0:11211->11211/udp",
  ];
  const ports = [...exposed, ...published];
  const request = server({
    containers: {
      items: [
        { ...web, ports },
        { ...rows[1], ports: exposed },
        { ...rows[2], ports: ["unrecognized", "443/tcp"] },
        { ...rows[3], ports: [] },
      ],
    },
    [path]: { ...web, ports, mounts: [], networks: [], env: [] },
  });
  await open();
  const [first, second, third, last] = wrapper.findAll("tbody tr");
  const chips = () => first.findAll(".port-chip");
  expect(chips().map((x) => x.text())).toEqual([
    "11211 → 11211/tcp",
    "11211 → 11211/udp",
  ]);
  expect(chips()[0].attributes("title")).toBe(published.slice(0, 2).join("\n"));
  const toggle = first.get(".port-toggle");
  expect(toggle.text()).toBe("+7");
  expect(toggle.attributes("aria-expanded")).toBe("false");
  await toggle.trigger("click");
  expect(toggle.attributes("aria-expanded")).toBe("true");
  expect(toggle.text()).toBe("收起");
  expect(
    chips()
      .slice(2)
      .map((x) => x.text()),
  ).toEqual(exposed);
  expect(second.findAll(".port-chip.exposed").map((x) => x.text())).toEqual(
    exposed.slice(0, 2),
  );
  expect(second.get(".port-toggle").text()).toBe("+5");
  expect(third.get(".port-chip.unknown").text()).toBe("unrecognized");
  expect(third.find(".port-toggle").exists()).toBe(false);
  expect(last.get(".ports-cell").text()).toBe("—");
  await toggle.trigger("click");
  expect(chips()).toHaveLength(2);
  expect(toggle.text()).toBe("+7");
  expect(request).toHaveBeenCalledTimes(2);
  await click("详情");
  expect(wrapper.get('[role="dialog"] dl').text()).toContain(ports.join("\n"));
});

it.each([
  ["docker.io/library/nginx:1.25", "nginx:1.25"],
  ["docker.io/headscale/headscale:0.29.3", "headscale/headscale:0.29.3"],
  ["registry.example:5000/team/web:v1", "registry.example:5000/team/web:v1"],
  ["mirror/docker.io/library/redis", "mirror/docker.io/library/redis"],
])("shortens only the default Docker registry in %s", (image, label) => {
  expect(formatDockerImage(image)).toBe(label);
});

it("retains full image titles and all running container actions in one cell", async () => {
  const image = "docker.io/headscale/headscale:0.29.3";
  const tags = [
    "docker.io/library/nginx:1.25",
    "registry.example:5000/team/web:v1",
  ];
  server({
    containers: { items: [{ ...web, image }] },
    images: {
      items: [
        {
          id: "sha256:abc",
          repo_tags: tags,
          created_at: 1,
          size: 2048,
          containers: 3,
        },
      ],
    },
  });
  await open();
  expect(wrapper.get(".image-name").text()).toBe("headscale/headscale:0.29.3");
  expect(wrapper.get(".image-name").attributes("title")).toBe(image);
  expect(
    wrapper
      .get("tbody td:last-child .actions")
      .findAll("button")
      .map((b) => b.text()),
  ).toEqual(["详情", "日志", "停止", "重启", "删除"]);
  await click("镜像");
  const labels = wrapper.findAll(".image-name");
  expect(labels.map((el) => el.text())).toEqual(["nginx:1.25", tags[1]]);
  expect(labels.map((el) => el.attributes("title"))).toEqual(tags);
});

it("offsets the Docker header only when its scroll wrapper passes under the topbar", async () => {
  const workspace = document.createElement("div");
  workspace.className = "workspace";
  const topbar = document.createElement("header");
  topbar.className = "topbar";
  workspace.append(topbar);
  server();
  wrapper = mount(DockerPanel, {
    props: { device, user },
    attachTo: workspace,
  });
  await flushPromises();
  const area = wrapper.get(".table-scroll").element;
  const head = wrapper.get("thead").element;
  const offset = () => head.style.getPropertyValue("--docker-header-top");
  const barRect = vi.spyOn(topbar, "getBoundingClientRect");
  const areaRect = vi.spyOn(area, "getBoundingClientRect");
  barRect.mockReturnValue(new DOMRect(0, 0, 1280, 56));
  areaRect.mockReturnValue(new DOMRect(0, 37, 900, 1500));
  window.dispatchEvent(new Event("scroll"));
  expect(offset()).toBe("19px");
  barRect.mockReturnValue(new DOMRect(0, 0, 390, 72));
  areaRect.mockReturnValue(new DOMRect(0, -120, 360, 1500));
  window.dispatchEvent(new Event("scroll"));
  expect(offset()).toBe("192px");
  areaRect.mockReturnValue(new DOMRect(0, 100, 360, 1500));
  window.dispatchEvent(new Event("scroll"));
  expect(offset()).toBe("0px");
});

it("routes Docker under runtime and enforces read permission, device scope and revocation", async () => {
  const route = {
    view: "devices",
    deviceId: device.id,
    tab: "docker",
  } as const;
  expect(readAppRoute(routeHash(route))).toEqual(route);
  expect(hasPermission({ ...user, role: "ops" }, "docker.manage")).toBe(false);
  expect(hasPermission({ ...user, role: "ops" }, "docker.read")).toBe(false);
  const request = server();
  wrapper = mount(DeviceDetail, {
    props: { device, user, tab: "docker", ready: false },
    global: { stubs: { Teleport: true } },
  });
  const pages = () =>
    wrapper.findAll(".detail-mobile-select option").map((b) => b.text());
  expect(pages()[pages().indexOf("服务") + 1]).toBe("Docker");
  await wrapper.get(".detail-mobile-select").setValue("docker");
  expect(wrapper.emitted("navigate")).toEqual([["docker"]]);
  for (const account of [
    { ...reader, permissions: ["devices.read"] },
    { ...reader, permissions: ["docker.read"] },
    { ...reader, device_scope: [] },
  ] as User[]) {
    await wrapper.setProps({ user: account, ready: true });
    expect(pages()).not.toContain("Docker");
  }
  await wrapper.setProps({
    user: reader,
    device: { ...device, revoked_at: 1 },
  });
  expect(pages()).not.toContain("Docker");
  expect(request).not.toHaveBeenCalled();
  await wrapper.setProps({ device });
  await vi.waitFor(() => expect(wrapper.text()).toContain("frontend"));
  expect(button("停止")).toBeUndefined();
  expect(button("删除")).toBeUndefined();
  await click("详情");
  expect(wrapper.get('[role="dialog"]').text()).toContain("/opt/site");
  expect(button("打开文件管理")).toBeUndefined();
  await wrapper.setProps({ user });
  await click("打开文件管理");
  expect(wrapper.emitted("navigate")?.at(-1)).toEqual(["files"]);
});

it.each([undefined, null])(
  "shows the default Compose directory for a legacy Agent (%s)",
  async (stacks_dir) => {
    server({ environment: { ...env, stacks_dir } });
    await open();
    expect(wrapper.get("header").text()).toContain("Compose 目录");
    expect(wrapper.get("header .mono").text()).toBe(
      "默认（Agent 状态目录/stacks）",
    );
  },
);

it.each([
  ["not_installed", "未检测到 Docker"],
  ["permission_denied", "套接字权限"],
  ["unreachable", "守护进程"],
])(
  "handles environment %s without querying containers",
  async (status, hint) => {
    const request = server({
      environment: { status, socket_mode: null, stacks_dir: "/srv/compose" },
    });
    await open();
    expect(wrapper.text()).toContain(hint);
    expect(wrapper.get("header .mono").text()).toBe("/srv/compose");
    expect(request).toHaveBeenCalledTimes(1);
  },
);
it("distinguishes old Agent API errors from SSH-only hosts", async () => {
  const request = server({
    environment: () =>
      Response.json({ error: "DOCKER_AGENT_UPDATE_REQUIRED" }, { status: 409 }),
  });
  await open();
  expect(wrapper.text()).toContain("当前连接不支持此 Docker 操作");
  wrapper.unmount();
  await open(user, { ...device, connection_kind: "ssh" });
  expect(wrapper.text()).toContain("纯 SSH");
  expect(request).toHaveBeenCalledTimes(1);
});

it("filters the complete snapshot by name, image, state and Compose project", async () => {
  const request = server();
  await open();
  for (const text of [
    "27.1",
    "Rootful",
    "2.30",
    "1 / 4",
    "健康",
    "store / web",
    "8080",
  ])
    expect(wrapper.text()).toContain(text);
  const names = () => wrapper.findAll("tbody strong").map((x) => x.text());
  const search = wrapper.get('[aria-label="搜索容器"]');
  for (const q of ["front", "NGINX", " store "]) {
    await search.setValue(q);
    expect(names()).toEqual(["frontend"]);
  }
  await search.setValue("");
  for (const [state, name] of [
    ["running", "frontend"],
    ["stopped", "job0"],
    ["restarting", "job1"],
    ["other", "job2"],
  ]) {
    await wrapper.get('[aria-label="容器状态"]').setValue(state);
    expect(names()).toEqual([name]);
  }
  await wrapper.get('[aria-label="Compose 项目"]').setValue("store");
  expect(wrapper.text()).toContain("没有匹配");
  expect(request).toHaveBeenCalledTimes(2);
});
it("shows a masked inspection and opens only the host path", async () => {
  server();
  await open();
  await click("详情");
  const panel = wrapper.get('[role="dialog"]');
  expect(panel.find(".size-md").exists()).toBe(true);
  for (const text of [
    "unless-stopped",
    "lan",
    "8080",
    "/opt/site",
    "只读",
    "LANG=zh_CN",
    "API_TOKEN=******",
    "DB_PASSWORD=******",
  ])
    expect(panel.text()).toContain(text);
  expect(panel.text()).not.toContain("never-show");
  await click("打开文件管理");
  expect(wrapper.emitted("files")).toEqual([["/opt/site"]]);
});
it("reloads plain-text logs with tail and timestamps, ignoring stale responses", async () => {
  let resolve!: (r: Response) => void;
  const request = server({
    [path + "/logs?tail=200&timestamps=false"]: {
      text: "<b>ok</b>",
      truncated: true,
    },
    [path + "/logs?tail=2000&timestamps=false"]: () =>
      new Promise((r) => (resolve = r)),
    [path + "/logs?tail=2000&timestamps=true"]: {
      text: "new",
      truncated: false,
    },
  });
  await open();
  await click("日志");
  expect(wrapper.get(".size-lg pre").text()).toBe("<b>ok</b>");
  expect(wrapper.text()).toContain("仅展示最新日志（已截断）");
  expect(
    wrapper
      .findAll('[aria-label="日志行数"] option')
      .map((o) => o.attributes("value")),
  ).toEqual(["200", "500", "1000", "2000"]);
  await wrapper.get('[aria-label="日志行数"]').setValue("2000");
  await wrapper.get('input[type="checkbox"]').setValue(true);
  await flushPromises();
  resolve(Response.json({ text: "old", truncated: true }));
  await flushPromises();
  expect(wrapper.get("pre").text()).toBe("new");
  expect(wrapper.text()).not.toContain("已截断");
  await click("刷新", '[role="dialog"]');
  expect(request.mock.calls.at(-1)?.[0]).toBe(
    base + path + "/logs?tail=2000&timestamps=true",
  );
  await wrapper.get('[aria-label="关闭"]').trigger("click");
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
});

it("switches inventories and links volumes for file readers only", async () => {
  server();
  await open();
  await click("镜像");
  expect(wrapper.get("table").text()).toContain("worker:latest");
  expect(wrapper.get("table").text()).toContain("2 KiB");
  await click("网络");
  expect(wrapper.get("table").text()).toContain("172.21.0.0/16");
  expect(wrapper.get("table").text()).toContain("是");
  await click("存储卷");
  await click("打开文件管理");
  expect(wrapper.emitted("files")).toEqual([["/data/db"]]);
  await wrapper.setProps({ user: reader });
  expect(button("打开文件管理")).toBeUndefined();
});

it.each([
  ["启动", "start", "containers/job0"],
  ["停止", "stop", path],
  ["重启", "restart", path],
])(
  "submits %s once and follows its task to refresh",
  async (label, operation, target) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let completed = false;
    const request = server({
      [target + "/actions"]: { task_id: "task", status: "SENT" },
      "/api/v1/tasks/task": () =>
        Response.json(
          completed
            ? { status: "SUCCEEDED", result: { docker_result: "done" } }
            : { status: "RUNNING", result: null },
        ),
    });
    await open();
    await click(label);
    const post = request.mock.calls.find(([url]) => url.endsWith("/actions"))!;
    expect(post[0]).toBe(base + target + "/actions");
    expect(post[1].method).toBe("POST");
    expect((post[1].headers as Headers).get("Idempotency-Key")).toMatch(
      /^[a-f0-9]{32}$/,
    );
    expect(JSON.parse(String(post[1].body))).toEqual({ v: 1, operation });
    expect(button(label).attributes("disabled")).toBeDefined();
    await click("查看任务");
    expect(wrapper.emitted("task")).toEqual([["task"]]);
    completed = true;
    await vi.advanceTimersByTimeAsync(1500);
    await flushPromises();
    expect(wrapper.text()).toContain("操作完成");
    expect(
      request.mock.calls.filter(([p]) => p === base + "containers"),
    ).toHaveLength(2);
    expect(
      request.mock.calls.filter(([p]) => p.endsWith("/actions")),
    ).toHaveLength(1);
  },
);
it("preserves forced removal and idempotency key after a lost reply and remount", async () => {
  let attempts = 0;
  const request = server({
    [path + "/actions"]: () => {
      if (!attempts++) throw Error("lost");
      return Response.json({ task_id: "original", status: "UNKNOWN" });
    },
    "/api/v1/tasks/original": {
      status: "UNKNOWN",
      result: { docker_result: "unknown" },
    },
  });
  await open();
  await click("删除");
  expect(wrapper.text()).toContain("保留挂载数据卷");
  const box = wrapper.get<HTMLInputElement>('input[type="checkbox"]');
  expect(box.element.checked).toBe(false);
  await box.setValue(true);
  await wrapper.get("form").trigger("submit");
  await flushPromises();
  expect(wrapper.text()).toContain("提交结果未确认");
  expect(button("删除").attributes("disabled")).toBeDefined();
  wrapper.unmount();
  await open();
  expect(attempts).toBe(1);
  await click("按原请求重试");
  const posts = request.mock.calls
    .filter(([p]) => p === base + path + "/actions")
    .map(([, o]) => o);
  expect(posts).toHaveLength(2);
  expect(posts[0].body).toBe(posts[1].body);
  expect(JSON.parse(String(posts[1].body))).toEqual({
    v: 1,
    operation: "remove",
    force: true,
  });
  expect(
    new Set(posts.map((o) => (o.headers as Headers).get("Idempotency-Key")))
      .size,
  ).toBe(1);
  expect(wrapper.text()).toContain("请先核对容器状态");
  expect(button("按原请求重试")).toBeUndefined();
});
it("does not retry a definitive denial or request a receipt without tasks.read", async () => {
  const request = server({
    [path + "/actions"]: () =>
      Response.json({ error: "DOCKER_BUSY" }, { status: 429 }),
    "containers/job0/actions": { task_id: "private", status: "SENT" },
  });
  await open({
    ...reader,
    permissions: ["devices.read", "docker.read", "docker.manage"],
  });
  await click("停止");
  expect(wrapper.text()).toContain("正忙");
  expect(button("按原请求重试")).toBeUndefined();
  await click("启动");
  expect(wrapper.text()).toContain("无权读取任务回执");
  expect(button("查看任务")).toBeUndefined();
  expect(request.mock.calls.some(([p]) => p.includes("/tasks/"))).toBe(false);
});
it.each([
  ["done", "SUCCEEDED", "操作完成"],
  ["failed", "FAILED", "操作失败"],
  ["not_sent", "FAILED", "未发送到 Docker"],
  ["unknown", "UNKNOWN", "先核对容器状态"],
] as const)(
  "renders %s Docker results without command actions",
  (docker_result, status, text) => {
    const task: DockerTask = {
      task_id: "task",
      device_id: device.id,
      actor_id: user.id,
      created_at: 0,
      expires_at: 100,
      payload_hash: "hash",
      status,
      action: "docker.container",
      operation: "start",
      container_id: "nginx",
      result: {
        status,
        docker_result,
        started_at: 1,
        finished_at: 2,
        audit_complete: status !== "UNKNOWN",
      },
    };
    wrapper = mount(TaskDetail, { props: { task, user } });
    expect(wrapper.text()).toContain("启动容器 · nginx");
    expect(wrapper.text()).toContain(text);
    expect(wrapper.text()).not.toContain("退出码");
  },
);
it("localizes Docker reads, mutations, results and permissions in audit records", () => {
  const entry: AuditEntry = {
    id: 1,
    at: 1,
    actor_id: "one",
    device_id: device.id,
    task_id: null,
    action: "docker.read",
    detail: { kind: "logs", container_id: "web" },
  };
  expect(auditSummary(entry)).toBe("容器日志 · web");
  expect(auditFields(entry)).toContainEqual({ label: "容器 ID", value: "web" });
  expect(
    auditSummary({
      ...entry,
      action: "docker.requested",
      detail: { operation: "remove", container_id: "web", force: true },
    }),
  ).toBe("强制删除容器 · web");
  expect(auditOutcome({ ...entry, action: "docker.unconfirmed" })).toBe(
    "结果不确定",
  );
  expect(
    auditSummary({
      ...entry,
      action: "task.finished",
      detail: { payload: { docker_result: "not_sent" } },
    }),
  ).toContain("未发送");
  expect(
    auditFields({
      ...entry,
      action: "access.role_created",
      detail: { permissions: ["docker.read", "docker.manage"] },
    })[0].value,
  ).toBe("查看 Docker、管理 Docker");
});

it("rechecks a failed task read without repeating the original mutation", async () => {
  let failed = true;
  const request = server({
    [path + "/actions"]: { task_id: "task", status: "SENT" },
    "/api/v1/tasks/task": () =>
      failed
        ? Response.json({ error: "UNAVAILABLE" }, { status: 503 })
        : Response.json({
            status: "FAILED",
            result: { docker_result: "not_sent" },
          }),
  });
  await open();
  await click("停止");
  expect(wrapper.text()).toContain("未能读取任务回执");
  expect(button("停止").attributes("disabled")).toBeDefined();
  failed = false;
  await click("重新读取回执");
  expect(wrapper.text()).toContain("未发送到 Docker");
  expect(
    request.mock.calls.filter(([p]) => p.endsWith("/actions")),
  ).toHaveLength(1);
});

it("refreshes environment state and recovers from offline and missing Docker", async () => {
  let state = "ready";
  server({
    environment: () =>
      state === "offline"
        ? Response.json({ error: "AGENT_OFFLINE" }, { status: 409 })
        : Response.json({
            ...env,
            status: state === "missing" ? "not_installed" : "available",
            socket_mode: "rootless",
          }),
  });
  await open();
  expect(wrapper.text()).toContain("Rootless");
  state = "offline";
  await click("刷新");
  expect(wrapper.text()).toContain("离线");
  expect(wrapper.text()).not.toContain("Rootless");
  state = "missing";
  await click("刷新");
  expect(wrapper.text()).toContain("未检测到 Docker");
  state = "ready";
  await click("刷新");
  expect(wrapper.text()).toContain("frontend");
});
