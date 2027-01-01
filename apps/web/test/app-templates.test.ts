import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { builtinAppTemplates } from "../../server/src/builtin-app-templates";
import DockerHubPanel from "../src/components/DockerHubPanel.vue";
import type { User, AuditEntry } from "../src/api/types";
import { auditActionLabels, auditFields, auditSummary } from "../src/audit";
import type { AppTemplate, TemplateDraft } from "../src/docker-templates";

const admin: User = {
  id: "admin",
  username: "admin",
  role: "admin",
  device_scope: "*",
};
const builtin: AppTemplate[] = builtinAppTemplates.map((t) => ({
  ...t,
  warnings: [],
}));
const pg = builtin.find((t) => t.slug === "postgresql")!;
const catalog = "/docker/templates";
const stackPath = "/devices/host%201/docker/stacks";
let wrapper: VueWrapper;
afterEach(() => {
  wrapper?.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function hub(user = admin) {
  let custom: AppTemplate[] = [];
  const writes: {
    path: string;
    method: string;
    body: Record<string, unknown>;
    key: string | null;
  }[] = [];
  let loads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, o: RequestInit) => {
      const path = url.slice("/api/v1".length).split("?")[0];
      if (o.method === "GET") {
        if (path === "/devices/host%201/docker/environment")
          return Response.json({
            status: "available",
            compose_version: "2.30",
          });
        if (path === catalog)
          return Response.json({ items: [...builtin, ...custom] });
        if (path === "/docker/stacks") loads++;
        if (path === "/device-options")
          return Response.json({
            devices: [
              {
                id: "host 1",
                name: "测试主机",
                control_online: true,
                revoked_at: null,
              },
            ],
            page: { number: 1, pages: 1, groups: [], total: 1 },
          });
        return Response.json({ items: [] });
      }
      const body = JSON.parse(String(o.body));
      writes.push({
        path,
        method: o.method!,
        body,
        key: (o.headers as Headers).get("Idempotency-Key"),
      });
      if (path === stackPath)
        return Response.json({
          task_id: "task",
          status: "SUCCEEDED",
          warnings: [],
        });
      if (o.method === "DELETE") {
        custom = [];
        return Response.json({ ok: true });
      }
      const template: AppTemplate = {
        ...(body as TemplateDraft),
        source: "custom",
        warnings: [],
        id: "custom1",
        revision: (body.revision ?? 0) + 1,
      };
      custom = [template];
      return Response.json({ template });
    }),
  );
  wrapper = mount(DockerHubPanel, {
    props: { user },
    global: { stubs: { Teleport: true } },
  });
  await flushPromises();
  return { writes, loads: () => loads };
}
function button(text: string, scope = "") {
  return wrapper.findAll(scope + " button").find((b) => b.text() === text);
}
async function click(text: string, scope = "") {
  const b = button(text, scope);
  expect(b, "missing " + text).toBeDefined();
  await b!.trigger("click");
  await flushPromises();
}
async function submit(scope: string) {
  await wrapper.get(scope).trigger("submit");
  await flushPromises();
}
const edit = '[aria-label="新建模板"] form';
const postgres = 'article[aria-label="PostgreSQL"]';
it("filters the catalog by category and search, and keeps template writes global", async () => {
  await hub({
    ...admin,
    role: "ops",
    device_scope: ["host 1"],
    permissions: ["devices.read", "docker.read", "docker.manage"],
  });
  await click("应用模板");
  expect(wrapper.findAll(".card-grid article")).toHaveLength(builtin.length);
  expect(wrapper.get('article[aria-label="Caddy"]').text()).toContain(
    "HTTP 站点",
  );
  expect(
    wrapper.get('article[aria-label="Caddy HTTPS 反向代理"]').text(),
  ).toContain("证书中心");
  expect(button("新建模板")).toBeUndefined();
  expect(button("复制为我的模板")).toBeUndefined();
  await click("数据库与缓存");
  expect(wrapper.findAll("article")).toHaveLength(4);
  await wrapper.get('[aria-label="搜索应用模板"]').setValue("POSTGRES");
  expect(wrapper.findAll("article")).toHaveLength(1);
  await click("一键部署", postgres);
  expect(button("存为模板")).toBeUndefined();
  await click("取消");
  expect(button("我的模板")).toBeUndefined();
  await wrapper.setProps({
    user: {
      ...admin,
      role: "ops",
      permissions: ["devices.read", "docker.read"],
    },
  });
  expect(button("我的模板")).toBeDefined();
  await click("全部");
  expect(button("一键部署")).toBeUndefined();
  expect(button("新建模板")).toBeUndefined();
});

it("prefills editable YAML and fresh secrets and posts a normal stack with template origin", async () => {
  const { writes, loads } = await hub();
  const random = vi.spyOn(crypto, "getRandomValues");
  await click("应用模板");
  await click("一键部署", postgres);
  const name = wrapper.get<HTMLInputElement>(".fields input");
  expect(name.element.value).toBe("postgresql");
  const yaml = wrapper.get<HTMLTextAreaElement>("#compose-yaml");
  expect(yaml.element.value).toBe(pg.compose_yaml);
  const secret = () =>
    wrapper.get<HTMLInputElement>('[aria-label="变量值 6"]').element;
  expect(secret().type).toBe("password");
  const initial = secret().value;
  expect(initial).toMatch(/^[A-Za-z0-9_-]{32}$/);
  await click("生成强密码");
  const generated = secret().value;
  expect(random).toHaveBeenCalledTimes(2);
  expect(generated !== initial).toBe(true);
  await click("显示密码");
  expect(secret().type).toBe("text");
  await click("隐藏密码");
  await name.setValue("pg-two");
  await yaml.setValue(pg.compose_yaml + "# edited");
  await wrapper.get('[aria-label="变量值 2"]').setValue("5544");
  await wrapper.get('[aria-label="选择目标设备"]').trigger("click");
  await flushPromises();
  await wrapper.get('[aria-label="目标设备 测试主机"]').setValue(true);
  await flushPromises();
  await submit("#stack-config");
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    path: stackPath,
    method: "POST",
    key: expect.any(String),
    body: {
      name: "pg-two",
      description: pg.description,
      template_id: pg.id,
      template_version: pg.version,
      compose_yaml: pg.compose_yaml + "# edited",
      env: expect.arrayContaining([
        { key: "POSTGRES_PASSWORD", value: generated, secret: true },
        { key: "PORT", value: "5544", secret: false },
      ]),
    },
  });
  expect(wrapper.get('[aria-current="page"]').text()).toBe("服务栈");
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  expect(loads()).toBe(2);
  expect(wrapper.text()).toContain("部署服务栈 · pg-two");
});
it("creates, edits and deletes a custom definition using the current revision", async () => {
  const { writes } = await hub({
    ...admin,
    role: "ops",
    permissions: ["devices.read", "docker.read", "docker.manage"],
  });
  await click("应用模板");
  await click("新建模板");
  await wrapper.get('[aria-label="模板名称"]').setValue("新站点");
  await wrapper.get('[aria-label="模板标识"]').setValue("site");
  await wrapper.get('[aria-label="模板分类"]').setValue("web");
  await wrapper
    .get('[aria-label="模板 Compose YAML"]')
    .setValue("services:\n  web:\n    image: nginx:alpine");
  await click("添加参数");
  await wrapper.get('[aria-label="参数变量名 1"]').setValue("PORT");
  await wrapper.get('[aria-label="参数名称 1"]').setValue("端口");
  await wrapper.get('[aria-label="参数默认值 1"]').setValue("80");
  await submit(edit);
  expect(writes[0]).toMatchObject({
    method: "POST",
    path: catalog,
    body: {
      name: "新站点",
      slug: "site",
      category: "web",
      params: [{ key: "PORT", label: "端口", default_value: "80" }],
    },
  });
  expect(wrapper.get("article").text()).toContain("自定义");
  await click("编辑");
  await wrapper.get('[aria-label="模板版本"]').setValue("2.0");
  await submit('[aria-label="编辑模板"] form');
  expect(writes[1]).toMatchObject({
    method: "PUT",
    path: catalog + "/custom1",
    body: { version: "2.0", revision: 1 },
  });
  await click("删除");
  await submit('[aria-label="删除模板"] form');
  expect(writes[2]).toMatchObject({
    method: "DELETE",
    path: catalog + "/custom1",
    body: { v: 1, revision: 2 },
  });
  expect(wrapper.find("article").exists()).toBe(false);
});
it("copies a built-in into a separate draft and strips source and revision", async () => {
  const { writes } = await hub();
  await click("应用模板");
  await click("复制为我的模板", postgres);
  await submit(edit);
  expect(writes[0].body).toMatchObject({
    slug: "postgresql-copy",
    compose_yaml: pg.compose_yaml,
  });
  expect(writes[0].body).not.toHaveProperty("source");
  expect(writes[0].body).not.toHaveProperty("revision");
});
it("saves the current stack draft without exporting secret values or losing unsaved edits", async () => {
  const { writes } = await hub();
  await click("部署服务栈");
  await wrapper.get(".fields input").setValue("api");
  await wrapper.get("#compose-yaml").setValue(pg.compose_yaml);
  await click("添加变量");
  await wrapper.get('[aria-label="变量名 1"]').setValue("DB_PASSWORD");
  await wrapper.get('[aria-label="变量值 1"]').setValue("private-test-value");
  await click("存为模板");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await flushPromises();
  expect(wrapper.find("#stack-config").exists()).toBe(true);
  expect(wrapper.find(edit).exists()).toBe(false);
  await click("存为模板");
  await submit(edit);
  expect(writes[0]).toMatchObject({
    method: "POST",
    path: catalog,
    body: {
      slug: "api",
      compose_yaml: pg.compose_yaml,
      params: [{ key: "DB_PASSWORD", secret: true, default_value: "" }],
    },
  });
  expect(JSON.stringify(writes)).not.toContain("private-test-value");
  expect(
    wrapper.get<HTMLInputElement>('[aria-label="变量值 1"]').element.value,
  ).toBe("private-test-value");
  expect(wrapper.text()).toContain("已存为模板");
});
it("localizes template reads and writes", () => {
  const entry: AuditEntry = {
    id: 1,
    at: 1,
    actor_id: admin.id,
    device_id: null,
    task_id: null,
    action: "docker.template.changed",
    detail: { operation: "update", template_id: "site" },
  };
  expect(auditActionLabels[entry.action]).toBe("变更应用模板");
  expect(auditSummary(entry)).toBe("编辑应用模板 · site");
  expect(auditFields(entry)).toContainEqual({
    label: "模板 ID",
    value: "site",
  });
  expect(
    auditSummary({
      ...entry,
      action: "docker.read",
      detail: { kind: "template", template_id: pg.id },
    }),
  ).toBe("应用模板详情 · builtin:postgresql");
});
