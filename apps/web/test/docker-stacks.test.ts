import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import App from "../src/App.vue";
import DockerPanel from "../src/components/DockerPanel.vue";
import DockerHubPanel from "../src/components/DockerHubPanel.vue";
import TaskDetail from "../src/components/TaskDetail.vue";
import { api } from "../src/api/client";
import type { AuditEntry, Device, User } from "../src/api/types";
import {
  auditActionLabels,
  auditSummary,
  auditOutcome,
  auditFields,
} from "../src/audit";
import {
  analyzeComposeWarnings,
  composeTitle,
  type ComposeTask,
  type Stack,
  type StackDetail,
} from "../src/docker-stacks";
import { readAppRoute, routeHash } from "../src/navigation";
import { writeTabSession } from "../src/tab-session";

const admin: User = {
  id: "admin",
  username: "admin",
  role: "admin",
  device_scope: "*",
};
const device: Device = {
  id: "host 1",
  name: "测试主机",
  control_online: true,
  private_data_reachable: null,
  business_healthy: null,
  last_seen: 1,
  revoked_at: null,
  agent_version: "test",
};
const registry = {
  id: "r1",
  name: "内网镜像",
  server_address: "example.test:5000",
  username: "operator",
  has_secret: true,
  updated_at: 1,
  revision: 5,
};
const row: Stack = {
  id: "stack1",
  device_id: device.id,
  device_name: device.name,
  name: "demo",
  description: "示例",
  revision: 9,
  current_revision: 2,
  last_task_id: "original",
  last_operation: "deploy",
  last_status: "SUCCEEDED",
  registry_ids: [registry.id],
  warnings: ["请核对挂载"],
  updated_at: 1,
};
const yaml = "services:\n  web:\n    image: nginx:2\n";
const stack: StackDetail = {
  ...row,
  compose_yaml: yaml,
  env: [
    { key: "TOKEN", value: "", secret: true, has_value: true },
    { key: "LANG", value: "zh", secret: false },
  ],
  revisions: [2, 1].map((revision) => ({
    revision,
    note: revision === 1 ? "初始配置" : "升级",
    task_id: "task",
    created_at: revision,
  })),
};
const output = "ready\n";
const task: ComposeTask = {
  action: "docker.compose",
  stack_name: row.name,
  stack_id: row.id,
  device_id: device.id,
  actor_id: admin.id,
  created_at: 1,
  expires_at: 2,
  task_id: "original",
  operation: "pull_up",
  status: "SUCCEEDED",
  payload_hash: "hash",
  timeout_ms: 300000,
  max_output_bytes: 1048576,
  result: {
    status: "SUCCEEDED",
    reason: null,
    exit_code: 0,
    audit_complete: true,
    started_at: 1,
    finished_at: 2,
    cleanup: "process_group",
    stdout: {
      size: output.length,
      sha256: createHash("sha256").update(output).digest("hex"),
    },
    stderr: null,
  },
};
const list = "/devices/host%201/docker/stacks",
  detail = list + "/stack1",
  registries = "/docker/registries";
const accepted = {
  v: 1,
  task_id: "original",
  stack: row,
  status: "SENT",
  warnings: [],
};
const global = { stubs: { Teleport: true } };
let wrapper: VueWrapper;
afterEach(() => {
  wrapper?.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  api.setToken(null);
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});
function server(overrides: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    "/me": admin,
    "/devices/host%201": device,
    "/devices/host%201/docker/environment": {
      status: "available",
      socket_mode: "rootless",
      compose_version: "2.30",
      stacks_dir: "/srv/compose/",
    },
    "/devices/host%201/docker/containers": { items: [] },
    "/device-options": {
      devices: [device],
      page: { number: 1, pages: 1, groups: [], total: 1 },
    },
    "/docker/stacks": { items: [row] },
    [list]: { items: [row] },
    [detail]: { stack },
    [detail + "/revisions/1"]: {
      revision: {
        revision: 1,
        compose_yaml: yaml.replace("nginx:2", "nginx:1"),
      },
    },
    [registries]: { items: [registry] },
    "/tasks": { tasks: [task] },
    "/tasks/original": task,
    "/tasks/summary": { active: 0, unknown: 0 },
    ...overrides,
  };
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    const path = url.slice("/api/v1".length).split("?")[0];
    const value = routes[options.method + " " + path] ?? routes[path] ?? {};
    if (typeof value === "function") return value();
    return Response.json(value);
  });
  vi.stubGlobal("fetch", fetch);
  return {
    paths: () => fetch.mock.calls.map(([url]) => url.slice("/api/v1".length)),
    writes: () =>
      fetch.mock.calls
        .filter(([, o]) => o.method !== "GET")
        .map(([url, o]) => ({
          path: url.slice("/api/v1".length),
          method: o.method,
          body: JSON.parse(String(o.body)),
          key: (o.headers as Headers).get("Idempotency-Key"),
        })),
  };
}
async function hub(user = admin) {
  wrapper = mount(DockerHubPanel, { props: { user }, global });
  await flushPromises();
}
function button(text: string, scope = "") {
  return wrapper.findAll(scope + " button").find((b) => b.text() === text);
}
async function click(text: string, scope = "") {
  const found = button(text, scope);
  expect(found, `missing ${text}`).toBeDefined();
  await found!.trigger("click");
  await flushPromises();
}
async function submit() {
  await wrapper.get('[role="dialog"] form').trigger("submit");
  await flushPromises();
}
async function app() {
  window.history.replaceState(null, "", "/#/docker");
  writeTabSession({ token: "session", view: "devices" });
  wrapper = mount(App, { global: { stubs: { DeviceDetail: true } } });
  await flushPromises();
}
it("opens the permission-gated global route, tabs and device Docker deep link", async () => {
  const route = { view: "docker", deviceId: null } as const;
  expect(readAppRoute(routeHash(route))).toEqual(route);
  server();
  await app();
  await vi.waitFor(() => expect(button("私有镜像仓库")).toBeDefined());
  expect(wrapper.get("h1").text()).toBe("容器与部署");
  expect(wrapper.text()).not.toContain("操作审计列表");
  await click("私有镜像仓库");
  expect(wrapper.text()).toContain(registry.server_address);
  await click("服务栈");
  await click(device.name);
  expect(window.location.hash).toBe("#/devices/host%201/docker");
});
it("does not expose a bookmarked hub without docker.read", async () => {
  const request = server({
    "/me": { ...admin, role: "ops", permissions: ["devices.read"] },
    "/devices": { devices: [] },
  });
  await app();
  expect(wrapper.text()).not.toContain("容器与部署");
  expect(request.paths()).not.toContain("/docker/stacks");
});
it("links a stack task to its title, result and detail in the task center", async () => {
  server();
  await app();
  await vi.waitFor(() => expect(button("部署服务栈", "tbody")).toBeDefined());
  await click("部署服务栈", "tbody");
  expect(window.location.hash).toBe("#/tasks");
  expect(wrapper.get(".task-link").text()).toContain("拉取重建 · demo");
  expect(wrapper.get(".task-detail").text()).toContain("拉取重建 · demo");
});
it("filters across devices and deploys with a nonblocking risk preview and a registry", async () => {
  const request = server({
    ["POST " + list]: { ...accepted, warnings: ["服务端提醒"] },
  });
  await hub();
  await click("选择设备");
  await wrapper.get('[aria-label="设备 测试主机"]').setValue(true);
  const search = wrapper.get('[aria-label="搜索服务栈"]');
  await search.setValue("web");
  await search.trigger("keydown.enter");
  await flushPromises();
  expect(request.paths()).toContain("/docker/stacks?device_id=host+1&q=web");
  await click("清空设备");
  await click("部署服务栈", ".toolbar");
  expect(wrapper.find(".size-lg").exists()).toBe(true);
  await wrapper.get('[aria-label="选择目标设备"]').trigger("click");
  await flushPromises();
  await wrapper.get('[aria-label="目标设备 测试主机"]').setValue(true);
  await wrapper.get(".fields input").setValue("new-stack");
  expect(wrapper.get("#stack-config").text()).toContain("FLEET_STACKS_DIR");
  expect(wrapper.get("#stack-config").text()).toContain(
    "<FLEET_STATE_DIR>/stacks/<服务栈名>/compose.yaml",
  );
  const compose = yaml + "    privileged: true\n";
  await wrapper.get("textarea").setValue(compose);
  expect(wrapper.get(".notice-bar.warn").text()).toContain("特权模式");
  await click("添加变量");
  await wrapper.get('[aria-label="变量名 1"]').setValue("DB");
  await wrapper.get(".variable input[type=checkbox]").setValue(true);
  await wrapper.get('[aria-label="变量值 1"]').setValue("sensitive");
  await wrapper.get('.options label.check input[value="r1"]').setValue(true);
  await submit();
  expect(request.writes()).toEqual([
    {
      path: list,
      method: "POST",
      key: expect.stringMatching(/^[0-9a-f]{32}$/),
      body: {
        v: 1,
        name: "new-stack",
        compose_yaml: compose,
        env: [{ key: "DB", value: "sensitive", secret: true }],
        registry_ids: ["r1"],
        description: "",
        note: "",
      },
    },
  ]);
  expect(wrapper.text()).toContain("服务端提醒");
  expect(wrapper.text()).toContain("执行成功");
  await click("查看任务");
  expect(wrapper.emitted("task")).toEqual([["original"]]);
});
it("matches the five advisory checks, excluding comment lines", () => {
  expect(analyzeComposeWarnings("# privileged: true")).toEqual([]);
  expect(
    analyzeComposeWarnings(
      "privileged: true\nnetwork_mode: 'host'\npid: host\n- /:/mnt\n- 0.0.0.0:9000:5432",
    ),
  ).toHaveLength(5);
});
it("reuses the stack view on one device, locks its target and validates the name", async () => {
  const request = server({ ["POST " + list]: accepted });
  wrapper = mount(DockerPanel, { props: { device, user: admin }, global });
  await flushPromises();
  expect(wrapper.findAll(".app-tabs button").map((b) => b.text())).toEqual([
    "服务栈",
    "容器",
    "镜像",
    "网络",
    "存储卷",
    "守护进程配置",
  ]);
  await click("服务栈");
  expect(request.paths()).toContain(list);
  expect(wrapper.get("header .mono").text()).toBe("/srv/compose/");
  expect(wrapper.text()).not.toContain("所属设备");
  await click("部署服务栈", ".toolbar");
  expect(wrapper.find(".device-picker").exists()).toBe(false);
  await wrapper.get(".fields input").setValue("Bad");
  await wrapper.get("textarea").setValue(yaml);
  await submit();
  expect(request.writes()).toHaveLength(0);
  expect(wrapper.text()).toContain("小写字母");
  await wrapper.get(".fields input").setValue("demo2");
  expect(wrapper.get("#stack-config").text()).toContain(
    "落盘路径：/srv/compose/demo2/compose.yaml",
  );
  await submit();
  expect(request.writes()[0]).toMatchObject({
    path: list,
    body: { name: "demo2" },
  });
});
it.each([false, true])(
  "keeps masked values by key on edit (single device %s)",
  async (single) => {
    const request = server({ ["PUT " + detail]: accepted });
    if (single) {
      wrapper = mount(DockerPanel, { props: { device, user: admin }, global });
      await flushPromises();
      await click("服务栈");
    } else await hub();
    await click("编辑 / 部署");
    expect(wrapper.get("#stack-config").text()).toContain(
      single ? "/srv/compose/demo/compose.yaml" : "FLEET_STACKS_DIR",
    );
    expect(wrapper.text()).toContain("保留原密钥");
    expect(wrapper.text()).toContain("请核对挂载");
    expect(wrapper.find('[aria-label="变量值 1"]').exists()).toBe(false);
    await submit();
    expect(request.writes()[0]).toMatchObject({
      path: detail,
      method: "PUT",
      body: {
        revision: 9,
        env: [
          { key: "TOKEN", keep: true },
          { key: "LANG", secret: false, value: "zh" },
        ],
      },
    });
    expect(request.writes()[0].body.env[0]).toEqual({
      key: "TOKEN",
      keep: true,
    });
    expect(request.writes()[0].body).not.toHaveProperty("name");
  },
);
it("retries a lost reply with the exact in-memory snapshot and never persists secrets", async () => {
  let attempts = 0;
  const request = server({
    ["PUT " + detail]: () => {
      if (!attempts++) throw Error("lost");
      return Response.json({ ...accepted, status: "UNKNOWN" });
    },
  });
  await hub();
  await click("编辑 / 部署");
  await click("修改");
  await wrapper.get('input[type="password"]').setValue("replacement");
  await submit();
  expect(wrapper.text()).toContain("提交结果未确认");
  expect(sessionStorage.length).toBe(0);
  expect(localStorage.length).toBe(0);
  await click("按原请求重试");
  const writes = request.writes();
  expect(writes).toHaveLength(2);
  expect(writes[0].key).toBeTruthy();
  expect(writes[0]).toEqual(writes[1]);
  expect(writes[0].body.env[0]).toEqual({
    key: "TOKEN",
    secret: true,
    value: "replacement",
  });
  expect(wrapper.text()).toContain("先核对服务栈状态");
  expect(button("按原请求重试")).toBeUndefined();
});
it("compares the saved revision with the target and rolls back once", async () => {
  const request = server({ ["POST " + detail + "/rollback"]: accepted });
  await hub();
  await click("历史与回滚");
  await wrapper.findAll(".versions button")[1].trigger("click");
  await flushPromises();
  expect(request.paths()).toContain(detail + "/revisions/1");
  expect(wrapper.get(".diff .removed").text()).toContain("nginx:2");
  expect(wrapper.get(".diff .added").text()).toContain("nginx:1");
  await click("回滚到此版本");
  expect(request.writes()).toEqual([
    {
      path: detail + "/rollback",
      method: "POST",
      key: expect.any(String),
      body: { v: 1, target_revision: 1 },
    },
  ]);
});
it.each([
  ["拉取重建", "pull_up"],
  ["停止", "stop"],
  ["重启", "restart"],
])(
  "dispatches %s and reads the receipt without reissuing a write",
  async (label, operation) => {
    let read = false;
    const request = server({
      ["POST " + detail + "/actions"]: accepted,
      "/tasks/original": () => {
        if (!read) {
          read = true;
          return Response.json({ error: "UNAVAILABLE" }, { status: 503 });
        }
        return Response.json(task);
      },
    });
    await hub();
    await click(label);
    expect(wrapper.text()).toContain("未能读取任务回执");
    await click("重新读取回执");
    expect(wrapper.text()).toContain("执行成功");
    expect(request.writes()).toEqual([
      {
        path: detail + "/actions",
        method: "POST",
        key: expect.any(String),
        body: { v: 1, operation },
      },
    ]);
  },
);
it.each([false, true])(
  "confirms down with explicit volume and record options %s",
  async (remove) => {
    const request = server({ ["POST " + detail + "/actions"]: accepted });
    await hub();
    await click("卸载");
    expect(wrapper.text()).toContain("默认保留数据卷");
    for (const box of wrapper.findAll<HTMLInputElement>(
      'input[type="checkbox"]',
    )) {
      expect(box.element.checked).toBe(false);
      await box.setValue(remove);
    }
    await submit();
    expect(request.writes()[0].body).toEqual({
      v: 1,
      operation: "down",
      remove_volumes: remove,
      delete_stack: remove,
    });
  },
);
it("hides mutations for readers and gates registry writes by global scope", async () => {
  const reader: User = {
    ...admin,
    role: "ops",
    permissions: ["devices.read", "docker.read"],
    device_scope: [device.id],
  };
  const request = server({ ["POST " + detail + "/actions"]: accepted });
  await hub(reader);
  expect(button("拉取重建")).toBeUndefined();
  await click("查看配置");
  expect(wrapper.get("textarea").attributes("readonly")).toBeDefined();
  expect(button("保存并部署")).toBeUndefined();
  await wrapper.get('[aria-label="关闭"]').trigger("click");
  await wrapper.setProps({
    user: { ...reader, permissions: [...reader.permissions!, "docker.manage"] },
  });
  await click("拉取重建");
  expect(request.paths()).not.toContain("/tasks/original");
  expect(button("查看任务")).toBeUndefined();
  await click("私有镜像仓库");
  expect(button("新增仓库")).toBeUndefined();
  expect(button("删除")).toBeUndefined();
});
it("creates, edits and confirms registry deletion, preserving blank passwords and explaining references", async () => {
  let inUse = true;
  const request = server({
    ["DELETE " + registries + "/r1"]: () =>
      inUse
        ? Response.json({ error: "DOCKER_REGISTRY_IN_USE" }, { status: 409 })
        : Response.json({ ok: true }),
  });
  await hub();
  await click("私有镜像仓库");
  await click("新增仓库");
  const values = ["测试仓库", "registry.test", "alice", "password"];
  for (const [index, input] of wrapper.findAll("form input").entries())
    await input.setValue(values[index]);
  await submit();
  expect(request.writes()[0].body).toEqual({
    v: 1,
    name: "测试仓库",
    server_address: "registry.test",
    username: "alice",
    secret: "password",
  });
  await click("编辑");
  expect(
    wrapper.get<HTMLInputElement>('input[type="password"]').element.value,
  ).toBe("");
  await submit();
  expect(request.writes()[1]).toMatchObject({
    method: "PUT",
    path: registries + "/r1",
    body: { revision: 5 },
  });
  expect(request.writes()[1].body).not.toHaveProperty("secret");
  await click("删除");
  expect(request.writes()).toHaveLength(2);
  await submit();
  expect(wrapper.text()).toContain("服务栈引用");
  expect(request.writes()[2]).toMatchObject({
    method: "DELETE",
    body: { revision: 5 },
  });
  inUse = false;
  await submit();
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
});
it("localizes stack operations, rollback targets, registry IDs and unconfirmed outcomes", () => {
  const entry: AuditEntry = {
    id: 1,
    at: 1,
    device_id: device.id,
    actor_id: admin.id,
    task_id: null,
    action: "docker.stack.requested",
    detail: {
      stack_name: "demo",
      operation: "deploy",
      kind: "rollback",
      target_revision: 1,
      revision: 3,
    },
  };
  expect(auditSummary(entry)).toBe("回滚到 v1 · demo · v3");
  expect(auditFields(entry)).toContainEqual({
    label: "操作",
    value: "部署服务栈",
  });
  expect(auditOutcome({ ...entry, action: "docker.stack.unconfirmed" })).toBe(
    "结果不确定",
  );
  expect(auditActionLabels["docker.stack.unconfirmed"]).toContain("未确认");
  const change = {
    ...entry,
    action: "docker.registry.changed",
    detail: { registry_id: "r1", operation: "update" },
  };
  expect(auditSummary(change)).toBe("编辑私有镜像仓库 · r1");
  expect(auditFields(change)).toContainEqual({ label: "仓库 ID", value: "r1" });
});
it("verifies Compose output and does not offer command cancellation", async () => {
  expect(composeTitle({ ...task, operation: "down" })).toBe(
    "卸载服务栈 · demo",
  );
  const read = vi
    .spyOn(api, "output")
    .mockResolvedValue(new TextEncoder().encode(output));
  wrapper = mount(TaskDetail, { props: { user: admin, task } });
  expect(wrapper.text()).toContain("拉取重建 · demo");
  await click("读取输出 · 留痕");
  await vi.waitFor(() =>
    expect(wrapper.get('[data-stream="stdout"]').text()).toBe("ready"),
  );
  expect(read).toHaveBeenCalledWith("/tasks/original/output/stdout");
  await wrapper.setProps({
    task: { ...task, status: "RUNNING", result: null },
  });
  expect(button("请求取消任务")).toBeUndefined();
});
it("shares a pending environment read and refreshes the path without blocking stored stacks", async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  const environment = "/devices/host%201/docker/environment";
  const request = server({
    [environment]: vi
      .fn()
      .mockReturnValueOnce(pending)
      .mockReturnValueOnce(
        Response.json({ status: "not_installed", stacks_dir: "/new" }),
      )
      .mockReturnValueOnce(
        Response.json({ error: "AGENT_OFFLINE" }, { status: 409 }),
      ),
  });
  wrapper = mount(DockerPanel, { props: { device, user: admin }, global });
  await click("服务栈");
  await click("编辑 / 部署");
  expect(wrapper.get("#stack-config").text()).toContain("FLEET_STACKS_DIR");
  resolve(Response.json({ status: "available", stacks_dir: "/old" }));
  await flushPromises();
  expect(request.paths().filter((path) => path === environment)).toHaveLength(
    1,
  );
  expect(wrapper.get("#stack-config").text()).toContain(
    "/old/demo/compose.yaml",
  );
  await click("刷新", "header");
  expect(wrapper.get("#stack-config").text()).toContain(
    "/new/demo/compose.yaml",
  );
  await click("刷新", "header");
  expect(wrapper.get("#stack-config").text()).toContain("FLEET_STACKS_DIR");
  expect(wrapper.text()).not.toContain("/new");
});

it("opens stored definitions while the device is offline", async () => {
  const request = server({
    "/devices/host%201/docker/environment": () =>
      Response.json({ error: "AGENT_OFFLINE" }, { status: 409 }),
  });
  wrapper = mount(DockerPanel, {
    props: { user: admin, device: { ...device, control_online: false } },
    global,
  });
  await flushPromises();
  expect(wrapper.text()).toContain("离线");
  await click("服务栈");
  await click("编辑 / 部署");
  expect(wrapper.get<HTMLTextAreaElement>("textarea").element.value).toBe(yaml);
  expect(wrapper.get("#stack-config").text()).toContain("FLEET_STACKS_DIR");
  expect(request.writes()).toHaveLength(0);
});
it("redeploys an unchanged definition without creating a revision and follows progress", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let done = false;
  const request = server({
    ["POST " + detail + "/actions"]: accepted,
    "/tasks/original": () =>
      Response.json(done ? task : { ...task, status: "RUNNING", result: null }),
  });
  await hub();
  await click("编辑 / 部署");
  await wrapper.get("textarea").setValue(yaml + "    pid: host");
  expect(button("部署当前版本")).toBeUndefined();
  await wrapper.get("textarea").setValue(yaml);
  await click("部署当前版本");
  expect(wrapper.text()).toContain("执行中");
  done = true;
  await vi.advanceTimersByTimeAsync(2000);
  await flushPromises();
  expect(wrapper.text()).toContain("执行成功");
  expect(request.writes()).toEqual([
    {
      path: detail + "/actions",
      method: "POST",
      body: { v: 1, operation: "deploy" },
      key: expect.any(String),
    },
  ]);
});
it("preserves the editor on revision conflicts, without offering an ambiguous retry", async () => {
  const request = server({
    ["PUT " + detail]: () =>
      Response.json({ error: "REVISION_CONFLICT" }, { status: 409 }),
  });
  await hub();
  await click("编辑 / 部署");
  const editor = wrapper.get<HTMLTextAreaElement>("textarea");
  editor.element.setSelectionRange(0, yaml.length);
  await editor.trigger("keydown", { key: "Tab" });
  expect(editor.element.value).toContain("  services:\n    web:");
  await submit();
  expect(wrapper.text()).toContain("配置已被其他人修改");
  expect(button("按原请求重试")).toBeUndefined();
  expect(request.writes()).toHaveLength(1);
});

it("preflights the selected target before allowing a new stack", async () => {
  const request = server({
    "/devices/host%201/docker/environment": { status: "not_installed" },
  });
  await hub();
  await click("部署服务栈", ".toolbar");
  await wrapper.get('[aria-label="选择目标设备"]').trigger("click");
  await flushPromises();
  await wrapper.get('[aria-label="目标设备 测试主机"]').setValue(true);
  await flushPromises();
  expect(wrapper.get("#stack-config").text()).toContain("未检测到 Docker");
  expect(
    wrapper.get("button[form=stack-config]").attributes("disabled"),
  ).toBeDefined();
  expect(request.writes()).toHaveLength(0);
});
