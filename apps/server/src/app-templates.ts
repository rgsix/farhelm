import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  builtinAppTemplates,
  categories,
  type TemplateParam,
} from "./builtin-app-templates.js";
import {
  analyzeComposeWarnings,
  isSensitiveEnv,
  maximumYaml,
} from "./compose-config.js";
import {
  hasGlobalDockerScope,
  type DockerAccess,
} from "./docker-registries.js";
import type { Store } from "./store.js";
import type { User } from "./types.js";
import { fail, integer, keys, object, str, version } from "./util.js";

type TemplateRow = {
  id: string;
  slug: string;
  name: string;
  category: string;
  description: string;
  version: string;
  compose_yaml: string;
  params_json: string;
  created_at: number;
  updated_at: number;
  revision: number;
};
const select =
  "SELECT id,slug,name,category,description,version,compose_yaml,params_json,created_at,updated_at,revision FROM app_templates";
function custom({ params_json, ...row }: TemplateRow) {
  return {
    ...row,
    source: "custom" as const,
    params: JSON.parse(params_json) as TemplateParam[],
  };
}
function find(store: Store, id: string) {
  const builtin = builtinAppTemplates.find((t) => t.id === id);
  if (builtin) return builtin;
  const row = store.db.prepare(select + " WHERE id=?").get(id) as
    TemplateRow | undefined;
  if (!row) fail(404, "DOCKER_TEMPLATE_NOT_FOUND");
  return custom(row);
}
function view(template: ReturnType<typeof find>) {
  return {
    ...template,
    warnings: analyzeComposeWarnings(template.compose_yaml),
  };
}

// Validate only at creation, after idempotency lookup. Later edits, retries
// and rollbacks use the saved stack even if its template has been removed.
export function templateOrigin(
  store: Store,
  b: Record<string, unknown>,
  user?: User,
) {
  if (!("template_id" in b || "template_version" in b)) return;
  const id = str(b.template_id, 1, 128);
  const requested = str(b.template_version, 1, 128);
  if (user && !id.startsWith("builtin:") && !hasGlobalDockerScope(user))
    fail(403, "GLOBAL_SCOPE_REQUIRED");
  const template = find(store, id);
  if (requested !== template.version)
    fail(409, "DOCKER_TEMPLATE_VERSION_CONFLICT");
  return { template_id: id, template_version: requested };
}

function parseParams(raw: unknown) {
  if (!Array.isArray(raw) || raw.length > 256)
    fail(400, "INVALID_TEMPLATE_PARAMS");
  const seen = new Set<string>();
  const params = raw.map((item) => {
    const p = object(item);
    keys(p, [
      "key",
      "label",
      "default_value",
      "description",
      "required",
      "secret",
      "generate",
    ]);
    const key = str(p.key, 1, 128),
      label = str(p.label, 1, 128).trim();
    const value = str(p.default_value, 0, 65536);
    if ("description" in p) str(p.description, 0, 1024);
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
      seen.has(key) ||
      !label ||
      ["secret", "required", "generate"].some(
        (k) => k in p && typeof p[k] !== "boolean",
      ) ||
      (p.generate && !p.secret) ||
      ((p.secret || isSensitiveEnv(key, value)) && value !== "")
    )
      fail(400, "INVALID_TEMPLATE_PARAMS");
    seen.add(key);
    return { ...p, key, label, default_value: value };
  });
  const json = JSON.stringify(params);
  if (Buffer.byteLength(json) > 128 * 1024)
    fail(413, "TEMPLATE_PARAMS_TOO_LARGE");
  return json;
}

export function registerAppTemplates(
  app: FastifyInstance,
  d: Omit<DockerAccess, "secrets">,
) {
  const { store, rate } = d,
    { db } = store;
  const base = "/api/v1/docker/templates";
  app.register(async (api) => {
    api.addHook("onRequest", async (_req, reply) => {
      reply.header("cache-control", "no-store");
    });
    api.get(base, async (req) => {
      const user = d.account(req, "docker.read");
      rate.check("docker-read:" + user.id, 120);
      const q = object(req.query);
      keys(q, ["category", "source", "q"]);
      if (
        ("category" in q && !categories.includes(q.category)) ||
        ("source" in q && !["builtin", "custom"].includes(q.source))
      )
        fail(400, "INVALID_TEMPLATE_FILTER");
      const globalScope = hasGlobalDockerScope(user);
      if (q.source === "custom" && !globalScope)
        fail(403, "GLOBAL_SCOPE_REQUIRED");
      const search = str(q.q ?? "", 0, 256)
        .trim()
        .toLowerCase();
      const rows =
        q.source === "builtin" || !globalScope
          ? []
          : (db.prepare(select + " ORDER BY name,id").all() as TemplateRow[]);
      const templates = [
        ...(q.source === "custom" ? [] : builtinAppTemplates),
        ...rows.map(custom),
      ];
      const items = templates
        .filter(
          (t) =>
            (!q.category || t.category === q.category) &&
            [t.name, t.slug, t.description].some((value) =>
              value.toLowerCase().includes(search),
            ),
        )
        .map(view);
      store.audit("docker.read", user.id, null, null, { kind: "templates" });
      return { v: 1, items };
    });
    api.get(base + "/:templateId", async (req) => {
      const user = d.account(req, "docker.read");
      rate.check("docker-read:" + user.id, 120);
      keys(object(req.query), []);
      const id = str(object(req.params).templateId, 1, 128);
      if (!id.startsWith("builtin:") && !hasGlobalDockerScope(user))
        fail(403, "GLOBAL_SCOPE_REQUIRED");
      const template = find(store, id);
      store.audit("docker.read", user.id, null, null, {
        kind: "template",
        template_id: template.id,
      });
      return { v: 1, template: view(template) };
    });
    for (const method of ["POST", "PUT", "DELETE"] as const) {
      const create = method === "POST",
        remove = method === "DELETE";
      api.route({
        method,
        url: base + (create ? "" : "/:id"),
        bodyLimit: 2 * 1024 * 1024,
        handler: async (req) => {
          const user = d.account(req, "docker.manage");
          if (user.role !== "admin" && user.device_scope !== "*")
            fail(403, "GLOBAL_SCOPE_REQUIRED");
          rate.check("docker-manage:" + user.id, 30);
          keys(object(req.query), []);
          const id = create ? randomUUID() : str(object(req.params).id, 1, 128);
          if (id.startsWith("builtin:"))
            fail(403, "BUILTIN_TEMPLATE_READ_ONLY");
          const b =
            remove && req.body === undefined ? { v: 1 } : object(req.body);
          version(b);
          keys(b, [
            "v",
            ...(create ? [] : ["revision"]),
            ...(remove
              ? []
              : [
                  "name",
                  "slug",
                  "category",
                  "version",
                  "description",
                  "compose_yaml",
                  "params",
                ]),
          ]);
          d.availableStorage();
          return store.transaction(() => {
            const old = create ? undefined : find(store, id);
            if (
              old?.source === "custom" &&
              (!remove || "revision" in b) &&
              integer(b.revision, 1, Number.MAX_SAFE_INTEGER) !== old.revision
            )
              fail(409, "REVISION_CONFLICT");
            if (remove)
              db.prepare("DELETE FROM app_templates WHERE id=?").run(id);
            else {
              const slug = str(b.slug, 1, 63),
                name = str(b.name, 1, 128).trim();
              const category = b.category,
                description = str(
                  b.description === undefined ? "" : b.description,
                  0,
                  2048,
                );
              const release = str(
                b.version === undefined ? "1.0.0" : b.version,
                1,
                128,
              ).trim();
              const yaml = str(b.compose_yaml, 1, maximumYaml);
              if (
                !name ||
                !release ||
                !categories.includes(category) ||
                !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(slug)
              )
                fail(400, "INVALID_DOCKER_TEMPLATE");
              if (!yaml.trim() || Buffer.byteLength(yaml) > maximumYaml)
                fail(400, "INVALID_COMPOSE_YAML");
              const params = parseParams(
                b.params === undefined ? [] : b.params,
              );
              if (
                builtinAppTemplates.some((t) => t.slug === slug) ||
                db
                  .prepare("SELECT 1 FROM app_templates WHERE slug=? AND id<>?")
                  .get(slug, id)
              )
                fail(409, "DOCKER_TEMPLATE_SLUG_EXISTS");
              const now = Date.now();
              if (create)
                db.prepare(
                  "INSERT INTO app_templates(id,slug,name,category,description,version,compose_yaml,params_json,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                ).run(
                  id,
                  slug,
                  name,
                  category,
                  description,
                  release,
                  yaml,
                  params,
                  user.id,
                  now,
                  now,
                );
              else
                db.prepare(
                  "UPDATE app_templates SET slug=?,name=?,category=?,description=?,version=?,compose_yaml=?,params_json=?,updated_at=?,revision=revision+1 WHERE id=?",
                ).run(
                  slug,
                  name,
                  category,
                  description,
                  release,
                  yaml,
                  params,
                  now,
                  id,
                );
            }
            store.audit("docker.template.changed", user.id, null, null, {
              template_id: id,
              operation: remove ? "delete" : create ? "create" : "update",
            });
            return remove
              ? { v: 1, ok: true }
              : { v: 1, template: view(find(store, id)) };
          });
        },
      });
    }
  });
}
