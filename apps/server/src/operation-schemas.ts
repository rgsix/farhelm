// HTTP bodies differ from the Agent envelopes. Reuse the shared payloads where possible.
type Fields = Record<string, object>;
const obj = (properties: Fields, optional: string[] = []) => ({
  type: "object",
  additionalProperties: false,
  properties,
  required: Object.keys(properties).filter((k) => !optional.includes(k)),
});
const body = (fields: Fields = {}, optional: string[] = []) =>
  obj({ v: { const: 1 }, ...fields }, optional);
const array = (items: object) => ({ type: "array", items });
const text = { type: "string" },
  nullable = { type: ["string", "null"] },
  flag = { type: "boolean" };
const number = { type: "integer", minimum: 0 },
  revision = { ...number, minimum: 1 };
const uuid = { ...text, format: "uuid" },
  digest = { ...text, pattern: "^[a-f0-9]{64}$" };
const path = { ...text, minLength: 1, maxLength: 2048 },
  size = { ...number, maximum: 536870912 };
const root = { root_id: uuid, revision },
  offset = { offset: number };
const confirmation = { ...text, minLength: 43, maxLength: 43 };
const pin = {
  task_id: uuid,
  confirmation,
  expires_at: number,
  remaining_ms: number,
};
const reason = { ...text, minLength: 1, maxLength: 240 };
const operation = { enum: ["start", "stop", "restart", "reload"] };
const signal = { enum: ["Term", "Kill"] };
const before = obj({
  active: text,
  sub: text,
  pid: { type: ["integer", "null"] },
  started_at: { type: ["integer", "null"] },
});
const service = {
  task_id: uuid,
  actor: text,
  created_at: number,
  operation,
  status: text,
  reason,
  before,
  result: {
    anyOf: [{ $ref: "#/components/schemas/service-outcome" }, { type: "null" }],
  },
  verification: { type: "object" },
};
const note = { ...text, maxLength: 500 };
const items = {
  ...array(obj({ id: text, revision })),
  minItems: 1,
  maxItems: 100,
};
const policy = {
  used: number,
  revision: number,
  config: obj({
    quota: number,
    days: number,
    versions: number,
    trash_days: number,
  }),
};
const ruleRef = { $ref: "#/components/schemas/alert/properties/rule" };
const signalRequires = (field: string) => ({
  if: { properties: { signal: { const: "Kill" } } },
  then: { required: [field] },
});
export function operationSchemas(rule: { properties: Fields }) {
  const { id, ...input } = rule.properties;
  return {
    "operation-empty": body(),
    "operation-ok": body({ ok: { const: true } }),
    "operation-created": body({ id: uuid }),
    "operation-bytes": { type: "string", format: "binary" },
    "service-prepare-request": body({ operation, revision: digest }),
    "service-prepared-response": body({
      ...pin,
      unit: text,
      operation,
      before,
      checks: array(obj({ name: text, kind: text })),
      stale: flag,
    }),
    "service-control-request": {
      ...body({ operation, confirmation, reason, confirm_unit: text }, [
        "confirm_unit",
      ]),
      if: { properties: { operation: { const: "stop" } } },
      then: { required: ["confirm_unit"] },
    },
    "service-operation": body(service),
    "service-operations": body({ items: array(obj(service)) }),
    "process-prepare-request": {
      ...body({ signal, previous: uuid }, ["previous"]),
      ...signalRequires("previous"),
    },
    "process-prepared-response": body({
      ...pin,
      signal,
      row: { $ref: "#/components/schemas/process-row" },
    }),
    "process-terminate-request": {
      ...body(
        {
          signal,
          confirmation,
          reason,
          confirm_pid: { ...number, minimum: 2, maximum: 4194304 },
        },
        ["confirm_pid"],
      ),
      ...signalRequires("confirm_pid"),
    },
    "process-operation": body({
      task_id: uuid,
      signal,
      status: text,
      result: {
        anyOf: [
          { $ref: "#/components/schemas/process-outcome" },
          { type: "null" },
        ],
      },
    }),
    "file-transfer-request": {
      oneOf: [
        body(
          {
            ...root,
            path,
            direction: { const: "download" },
            size,
            version: digest,
          },
          ["revision"],
        ),
        body(
          {
            ...root,
            path,
            direction: { const: "upload" },
            size,
            sha256: digest,
          },
          ["revision"],
        ),
      ],
    },
    "file-commit-request": body({ sha256: digest }),
    "file-offset": body(offset),
    "file-root-request": body(root),
    "file-storage": body({
      ...policy,
      groups: array(number),
      same_mount: flag,
    }),
    "file-bindings-request": body({ unit: text }),
    "file-bindings": body({ paths: array(text), more: flag }),
    "file-open-request": body({ ...root, path, version: digest }),
    "file-open": body({
      path,
      version: digest,
      sha256: digest,
      content: text,
      unit: nullable,
    }),
    "file-stage-request": {
      oneOf: [
        body({
          ...root,
          op: { const: "edit" },
          size: { ...size, maximum: 524288 },
          sha256: digest,
        }),
        body({ ...root, op: { const: "replace" }, size, sha256: digest }),
      ],
    },
    "file-catalog-request": body(
      {
        ...root,
        path: { ...path, minLength: 0 },
        offset: { ...number, maximum: 10000000 },
      },
      ["path", "offset"],
    ),
    "file-catalog": body({
      ...policy,
      records: array({
        type: "object",
        properties: {
          id: uuid,
          path,
          size: number,
          actor_name: nullable,
          trash: flag,
        },
      }),
      more: flag,
    }),
    "file-archive-request": body({ ...root, offset: size, download: flag }, [
      "offset",
      "download",
    ]),
    "file-archive": body({ content: text }),
    "file-prepare-request": body({
      ...root,
      plan: { $ref: "#/components/schemas/file-plan" },
    }),
    "file-prepared": body({
      id: uuid,
      confirmation,
      expires_at: number,
      stamp: digest,
      size: number,
      count: number,
      before: nullable,
      mode: { type: ["integer", "null"] },
      gid: { type: ["integer", "null"] },
      backup: flag,
      unit: nullable,
    }),
    "file-submit-request": body({ id: uuid, confirmation, confirm: text }, [
      "confirm",
    ]),
    "file-operation": body({
      id: uuid,
      status: text,
      operation: text,
      error: nullable,
      can_cancel: flag,
    }),
    "alert-action": body({ revision, note }, ["note"]),
    "alert-comment": body({ revision, note: { ...note, minLength: 1 } }),
    "alert-mute": body({ revision, note, ends_at: number }, ["note"]),
    "alert-batch": body({ items, note }, ["note"]),
    "alert-batch-mute": body({ items, note, ends_at: number }, ["note"]),
    "alert-count": body({ ok: { const: true }, count: number }),
    "alert-options": body({
      devices: array({
        type: "object",
        properties: {
          id: text,
          name: text,
          connection_kind: text,
          groups: array(text),
          available: array(text),
          pending: array(text),
        },
      }),
      groups: array(obj({ id: text, name: text })),
      templates: { type: "object" },
    }),
    "alert-rules": body({ items: array(ruleRef) }),
    "alert-rule-request": body({ rule: obj(input) }),
    "alert-rule-delete": body({ revision }),
    "alert-window-request": {
      ...body(
        {
          scope: { enum: ["all", "device", "rule"] },
          target: { ...text, maxLength: 128 },
          starts_at: number,
          ends_at: number,
          reason: { ...text, maxLength: 200 },
        },
        ["starts_at", "reason", "target"],
      ),
      if: { properties: { scope: { const: "all" } } },
      then: { properties: { target: { const: "" } } },
      else: { required: ["target"] },
    },
    "alert-windows": body({
      items: array(
        obj({
          id: uuid,
          scope: { enum: ["device", "rule", "all", "alert"] },
          target: text,
          device_id: nullable,
          kind: nullable,
          starts_at: number,
          ends_at: number,
          actor: text,
          reason: text,
          cancelled_at: { type: ["integer", "null"] },
          temporary: { enum: [0, 1] },
        }),
      ),
      total: number,
    }),
  };
}
