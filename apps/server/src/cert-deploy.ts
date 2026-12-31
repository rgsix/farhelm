import { randomUUID } from "node:crypto";
import type { Credentials } from "./credentials.js";
import type { Store } from "./store.js";
import type { User } from "./types.js";
import type { FileSession } from "./file-session.js";
import { fileRootAccess, relative, type Target } from "./file-policy.js";
import type { registerFiles } from "./files.js";
import { containerId } from "./docker-session.js";
import type { registerDocker } from "./docker.js";
import type { registerDockerStacks } from "./docker-stacks.js";
import { serviceUnit } from "./service-session.js";
import type { registerServices } from "./services.js";
import { hasPermission } from "./permissions.js";
import { ApiError, digest, fail, hash, integer, str } from "./util.js";

export type Deployment = {
  id: string;
  cert_id: string;
  actor_id: string;
  device_id: string;
  root_id: string;
  target_dir: string;
  cert_filename: string;
  key_filename: string;
  auto_deploy: number;
  reload_kind: "none" | "docker_container" | "docker_stack" | "systemd_service";
  reload_target: string | null;
  reload_action: "reload" | "restart" | null;
  last_status: "idle" | "deploying" | "succeeded" | "partial" | "failed";
  last_deployed_at: number | null;
  last_cert_fingerprint: string | null;
  last_error: string | null;
  last_task_id: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
};
export type DeployOptions = {
  store: Store;
  secrets: Credentials;
  fileSession: (id: string) => FileSession;
  upgrading: (id: string) => boolean;
  availableStorage: () => void;
  fileControl: Pick<
    ReturnType<typeof registerFiles>,
    "applyManaged" | "ensureBuiltin"
  >;
  dockerControl: Pick<ReturnType<typeof registerDocker>, "restart">;
  stacks: Pick<
    ReturnType<typeof registerDockerStacks>,
    "restart" | "prepareManaged"
  >;
  serviceControl: Pick<ReturnType<typeof registerServices>, "reload">;
};
export function publicDeployment(row: Deployment) {
  const { actor_id, ...fields } = row;
  return { ...fields, auto_deploy: !!row.auto_deploy };
}
export function booleanFlag(raw: unknown, fallback: boolean) {
  if (raw === undefined) return fallback;
  if (typeof raw !== "boolean") fail(400, "INVALID_BODY");
  return raw;
}
function filename(raw: unknown) {
  const name = str(raw, 1, 255);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name) || name.includes(".."))
    fail(400, "INVALID_CERT_FILENAME");
  return name;
}
function pathIn(dir: string, name: string) {
  return relative(dir ? dir + "/" + name : name, false);
}

export function certificateDirectory(
  root: string,
  raw: unknown,
  gateway = false,
) {
  const error = gateway ? "INVALID_GATEWAY_CONFIG" : "FILE_PROTECTED";
  let dir: string;
  try {
    dir = relative(raw, !gateway);
  } catch {
    fail(400, error);
  }
  const host = root.replace(/\/$/, "") + (dir ? "/" + dir : "");
  if (
    !root.startsWith("/") ||
    host.includes("..") ||
    /[:$\\\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(host) ||
    /^\/(?:proc|sys|dev|run|etc\/(?:farhelm-agent|ssh|ssl\/private|sudoers\.d)|var\/lib\/farhelm-agent)(?:\/|$)/.test(
      host,
    ) ||
    /\/(?:\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.git|\.env[^/]*|farhelm-agent)(?:\/|$)/i.test(
      host,
    ) ||
    (gateway && /^\/(?:etc|etc\/ssl|var|var\/lib)$/.test(host))
  )
    fail(400, error);
  return dir;
}

export function certDeployer(d: DeployOptions, signal: AbortSignal) {
  const {
    store,
    store: { db },
  } = d;
  const roots = fileRootAccess(store);
  function checkDevice(user: User, id: string) {
    if (user.api_token_id || user.role !== "admin")
      fail(403, "PERMISSION_DENIED");
    const device = db
      .prepare("SELECT connection_kind,revoked_at FROM devices WHERE id=?")
      .get(id);
    if (!device) fail(404, "DEVICE_NOT_FOUND");
    if (device.revoked_at !== null) fail(409, "DEVICE_REVOKED");
    if (device.connection_kind !== "agent") fail(409, "FILE_AGENT_REQUIRED");
  }
  async function defaultRoot(user: User, id: string, authorize: () => void) {
    checkDevice(user, id);
    if (!d.fileSession(id).changes) fail(409, "FILE_AGENT_UPDATE_REQUIRED");
    return d.fileControl.ensureBuiltin(id, user, () => {
      authorize();
      checkDevice(currentAdmin(user.id), id);
    });
  }
  function rootFor(user: User, id: string, root: string) {
    checkDevice(user, id);
    const r = roots.find(id, root);
    if (!r) fail(400, "INVALID_CERT_ROOT");
    const actions = roots.allowed(r, user);
    for (const action of ["read", "write", "upload", "permissions"] as const)
      if (!actions.includes(action)) fail(403, "CERT_ROOT_PERMISSION_DENIED");
    return r;
  }
  function configure(
    certId: string,
    user: User,
    b: Record<string, any>,
    old?: Deployment,
  ) {
    const arg = (key: keyof Deployment, fallback?: unknown) =>
      b[key] === undefined ? (old ? old[key] : fallback) : b[key];
    const device_id = str(arg("device_id"), 1, 128),
      root_id = str(arg("root_id"), 36, 36);
    const root = rootFor(user, device_id, root_id);
    const target_dir = certificateDirectory(
      root.path,
      arg(
        "target_dir",
        root.path === "/" ? "var/lib/farhelm-certs/" + certId : "",
      ),
    );
    const cert_filename = filename(arg("cert_filename", "fullchain.pem")),
      key_filename = filename(arg("key_filename", "privkey.pem"));
    if (cert_filename === key_filename) fail(400, "INVALID_CERT_FILENAME");
    pathIn(target_dir, cert_filename);
    pathIn(target_dir, key_filename);
    if (
      db
        .prepare(
          `SELECT 1 FROM cert_deployments d JOIN file_roots r ON d.root_id=r.id
           WHERE d.device_id=? AND rtrim(r.path,'/') || CASE WHEN d.target_dir='' THEN '' ELSE '/'||d.target_dir END = ?
           AND d.id<>? AND (cert_filename IN (?,?) OR key_filename IN (?,?))`,
        )
        .get(
          device_id,
          root.path.replace(/\/$/, "") + (target_dir ? "/" + target_dir : ""),
          old?.id ?? "",
          cert_filename,
          key_filename,
          cert_filename,
          key_filename,
        )
    )
      fail(409, "CERT_PATH_IN_USE");
    const reload_kind = str(arg("reload_kind", "none"), 1, 32);
    const changed = reload_kind !== old?.reload_kind;
    const target = changed ? b.reload_target : arg("reload_target");
    const action = changed ? b.reload_action : arg("reload_action");
    let reload_target: string | null = null,
      reload_action: "restart" | "reload" | null = null;
    if (reload_kind === "none") {
      if (target != null || action != null) fail(400, "INVALID_CERT_RELOAD");
    } else if (reload_kind === "systemd_service") {
      reload_target = serviceUnit(target);
      if (action !== "reload" && action !== "restart")
        fail(400, "INVALID_CERT_RELOAD");
      reload_action = action;
    } else if (
      reload_kind === "docker_container" ||
      reload_kind === "docker_stack"
    ) {
      if (action !== undefined && action !== "restart")
        fail(400, "INVALID_CERT_RELOAD");
      reload_action = "restart";
      reload_target =
        reload_kind === "docker_container"
          ? containerId(target)
          : str(target, 36, 36);
      if (
        reload_kind === "docker_stack" &&
        !db
          .prepare("SELECT 1 FROM docker_stacks WHERE device_id=? AND id=?")
          .get(device_id, reload_target)
      )
        fail(404, "DOCKER_STACK_NOT_FOUND");
    } else fail(400, "INVALID_CERT_RELOAD");
    return {
      device_id,
      root_id,
      target_dir,
      cert_filename,
      key_filename,
      auto_deploy: Number(
        booleanFlag(b.auto_deploy, old ? !!old.auto_deploy : true),
      ),
      reload_kind,
      reload_target,
      reload_action,
    };
  }

  function get(id: string) {
    return db
      .prepare("SELECT * FROM cert_deployments WHERE id=?")
      .get(id) as Deployment;
  }
  function save(
    certId: string,
    user: User,
    b: Record<string, any>,
    old?: Deployment,
  ) {
    if (old?.last_status === "deploying") fail(409, "CERT_BUSY");
    const cfg = configure(certId, user, b, old),
      id = old?.id ?? randomUUID(),
      now = Date.now();
    const params = [
      cfg.device_id,
      cfg.root_id,
      user.id,
      cfg.target_dir,
      cfg.cert_filename,
      cfg.key_filename,
      cfg.auto_deploy,
      cfg.reload_kind,
      cfg.reload_target,
      cfg.reload_action,
    ];
    if (old) {
      db.prepare(
        "UPDATE cert_deployments SET device_id=?,root_id=?,actor_id=?,target_dir=?,cert_filename=?,key_filename=?,auto_deploy=?,reload_kind=?,reload_target=?,reload_action=?,revision=revision+1,updated_at=?,last_status='idle',last_deployed_at=NULL,last_cert_fingerprint=NULL,last_task_id=NULL,last_error=NULL WHERE id=?",
      ).run(...params, now, id);
    } else
      db.prepare(
        "INSERT INTO cert_deployments(id,cert_id,device_id,root_id,actor_id,target_dir,cert_filename,key_filename,auto_deploy,reload_kind,reload_target,reload_action,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(id, certId, ...params, now, now);
    store.audit(
      "cert_center.deployment_changed",
      user.id,
      cfg.device_id,
      null,
      {
        cert_id: certId,
        deployment_id: id,
        operation: old ? "update" : "create",
      },
    );
    return get(id);
  }

  function begin(row: Deployment, actorId: string) {
    if (row.last_status === "deploying") fail(409, "CERT_BUSY");
    db.prepare(
      "UPDATE cert_deployments SET last_status='deploying',last_error=NULL,last_task_id=NULL,revision=revision+1,updated_at=? WHERE id=?",
    ).run(Date.now(), row.id);
    store.audit("cert_center.deployed", actorId, row.device_id, null, {
      cert_id: row.cert_id,
      deployment_id: row.id,
      status: "deploying",
    });
    return get(row.id);
  }

  function currentAdmin(actorId: string) {
    signal.throwIfAborted();
    const account = db
      .prepare("SELECT * FROM users WHERE id=? AND enabled=1")
      .get(actorId);
    if (!account) fail(403, "PERMISSION_DENIED");
    const user = store.user(account);
    if (
      user.role !== "admin" ||
      user.must_change_password ||
      !hasPermission(user, "devices.read")
    )
      fail(403, "PERMISSION_DENIED");
    return user;
  }
  function checkedRoot(user: User, device: string, rootId: string) {
    const root = rootFor(user, device, rootId);
    // Keep only a root snapshot and actor ID for delayed Compose bundle
    // authorization. Grants, roles and the device may change after submit.
    const actorId = user.id;
    function check() {
      const current = rootFor(currentAdmin(actorId), device, rootId);
      if (current.revision !== root.revision || current.anchor !== root.anchor)
        fail(409, "FILE_CHANGED");
    }
    return { root, check };
  }
  function actorFor(row: Deployment, actorId: string) {
    const user = currentAdmin(actorId);
    if (
      !db
        .prepare("SELECT 1 FROM cert_deployments WHERE id=? AND revision=?")
        .get(row.id, row.revision)
    )
      fail(409, "REVISION_CONFLICT");
    return user;
  }
  function access(row: Deployment, actorId: string): Target {
    const id = row.device_id,
      user = actorFor(row, actorId),
      r = rootFor(user, id, row.root_id);
    const session = d.fileSession(id);
    if (!session.changes || (r.path === "/" && !session.systemRoot))
      fail(409, "FILE_AGENT_UPDATE_REQUIRED");
    const guard = () => {
      const current = rootFor(actorFor(row, actorId), id, row.root_id);
      if (
        current.revision !== r.revision ||
        current.anchor !== r.anchor ||
        d.fileSession(id) !== session
      )
        fail(409, "FILE_CHANGED");
      if (d.upgrading(id)) fail(409, "FILE_BUSY");
      d.availableStorage();
    };
    guard();
    return {
      id,
      user,
      r,
      session,
      guard,
      owner: "cert:" + row.id,
      host: { root: r.path, anchor: r.anchor },
    };
  }

  async function writeFiles(row: Deployment, actor: string) {
    const t = access(row, actor);
    const cert = db
      .prepare(
        "SELECT cert_pem,key_enc,fingerprint FROM managed_certificates WHERE id=?",
      )
      .get(row.cert_id);
    if (!cert?.key_enc || !cert.cert_pem) fail(409, "CERT_NOT_READY");
    const key = d.secrets.open(
      "managed-cert:" + row.cert_id,
      String(cert.key_enc),
    ).pem!;
    const host = { ...t.host, root_id: t.r.id };
    const apply = (plan: Record<string, unknown>, mode?: number) =>
      d.fileControl.applyManaged(t, plan, signal, mode);
    async function stat(path: string, kind: "file" | "dir") {
      try {
        const { data } = await t.session.request(
          { ...t.host, kind: "stat", path },
          t.guard,
        );
        if (data.kind !== kind) fail(409, "FILE_PROTECTED");
        return {
          version: digest(data.version),
          mode: integer(data.mode, 0, 4095),
        };
      } catch (error) {
        if (error instanceof ApiError && error.code === "FILE_NOT_FOUND")
          return null;
        throw error;
      }
    }
    let dir = "";
    for (const part of row.target_dir ? row.target_dir.split("/") : []) {
      dir = pathIn(dir, part);
      if (!(await stat(dir, "dir"))) await apply({ op: "mkdir", path: dir });
    }
    async function write(name: string, pem: string, mode: number) {
      const path = pathIn(dir, name);
      let current;
      if (!t.session.systemRoot) {
        // Retain the original exchange for legacy Agents on custom roots.
        current = await stat(path, "file");
        if (!current) {
          await apply({ op: "create", path });
          current = await stat(path, "file");
        }
        if (!current) fail(409, "FILE_CHANGED");
        if (mode === 0o600 && current.mode !== mode) {
          await apply({ op: "chmod", path, mode, version: current.version });
          current = await stat(path, "file");
          if (current?.mode !== mode) fail(409, "FILE_PROTECTED");
        }
      }
      const bytes = Buffer.from(pem),
        size = bytes.length,
        sha = hash(bytes),
        stage = randomUUID();
      let applied = false;
      try {
        const { data } = await t.session.request(
          { ...host, kind: "stage", stage, size, offset: 0, digest: sha },
          t.guard,
          bytes,
        );
        if (data.offset !== size || data.sha256 !== sha)
          fail(409, "FILE_INTEGRITY");
        await apply(
          {
            op: "replace",
            path,
            stage,
            ...(current
              ? { version: current.version }
              : { certificate: mode === 0o600 ? "key" : "chain" }),
            digest: sha,
            size,
          },
          current?.mode,
        );
        applied = true;
      } finally {
        bytes.fill(0);
        if (!applied)
          await t.session
            .request({ ...host, kind: "discard", stage }, t.guard)
            .catch(() => {});
      }
      if (t.session.systemRoot) return;
      let result = await stat(path, "file");
      if (result && mode === 0o644 && result.mode !== mode) {
        await apply({ op: "chmod", path, mode, version: result.version });
        result = await stat(path, "file");
      }
      if (result?.mode !== mode) fail(409, "FILE_PROTECTED");
    }
    await write(row.key_filename, key, 0o600);
    await write(row.cert_filename, String(cert.cert_pem), 0o644);
    return String(cert.fingerprint);
  }

  async function reload(row: Deployment, actorId: string) {
    const id = row.device_id,
      target = row.reload_target!;
    const actor = () => {
      const user = actorFor(row, actorId);
      rootFor(user, id, row.root_id);
      if (
        row.reload_kind !== "systemd_service" &&
        !hasPermission(user, "docker.manage")
      )
        fail(403, "PERMISSION_DENIED");
      return user;
    };
    switch (row.reload_kind) {
      case "docker_container":
        return d.dockerControl.restart(id, target, actor);
      case "docker_stack":
        return d.stacks.restart(id, target, actor);
      case "systemd_service":
        return d.serviceControl.reload(id, target, row.reload_action!, actor);
      case "none":
        return null;
    }
  }
  async function run(row: Deployment, actorId: string) {
    let fingerprint: string | null = null,
      task: string | null = null,
      error: string | null = null;
    try {
      fingerprint = await writeFiles(row, actorId);
      const result = await reload(row, actorId);
      if (result) {
        task = result.task_id;
        if (!result.sent) fail(409, "CERT_RELOAD_NOT_SENT");
      }
    } catch (e) {
      error =
        e instanceof ApiError
          ? e.code
          : signal.aborted
            ? "CERT_DEPLOY_INTERRUPTED"
            : fingerprint
              ? "CERT_RELOAD_FAILED"
              : "CERT_WRITE_FAILED";
    }
    store.transaction(() => finish(row, actorId, fingerprint, task, error));
  }
  function finish(
    row: Deployment,
    actorId: string,
    fingerprint: string | null,
    task: string | null,
    error: string | null,
  ) {
    const status = error ? (fingerprint ? "partial" : "failed") : "succeeded";
    const at = Date.now();
    db.prepare(
      "UPDATE cert_deployments SET last_status=?,last_task_id=?,last_error=?,last_deployed_at=coalesce(?,last_deployed_at),last_cert_fingerprint=coalesce(?,last_cert_fingerprint),updated_at=? WHERE id=? AND revision=?",
    ).run(
      status,
      task,
      error,
      fingerprint ? at : null,
      fingerprint,
      at,
      row.id,
      row.revision,
    );
    store.audit("cert_center.deployed", actorId, row.device_id, task, {
      cert_id: row.cert_id,
      deployment_id: row.id,
      status,
    });
  }
  // The task outbox can settle after the deploy response or a disconnect.
  // Only the most recent reload may change this target. A durable late
  // success can resolve an earlier UNKNOWN without executing a second time.
  function reconcileReloads() {
    const rows = db
      .prepare(
        `SELECT d.id,d.cert_id,d.last_task_id,d.device_id,t.actor_id,t.status
      FROM cert_deployments d JOIN tasks t ON t.id=d.last_task_id
      WHERE d.last_task_id IS NOT NULL AND (
        (d.last_status='succeeded' AND t.status IN ('FAILED','CANCELLED','EXPIRED','TIMED_OUT','UNKNOWN')) OR
        (d.last_error='CERT_RELOAD_UNKNOWN' AND t.status IN ('SUCCEEDED','FAILED'))
      ) LIMIT 64`,
      )
      .all();
    for (const r of rows) {
      const status = r.status === "SUCCEEDED" ? "succeeded" : "partial";
      const error =
        r.status === "UNKNOWN"
          ? "CERT_RELOAD_UNKNOWN"
          : status === "partial"
            ? "CERT_RELOAD_FAILED"
            : null;
      store.transaction(() => {
        db.prepare(
          "UPDATE cert_deployments SET last_status=?,last_error=?,updated_at=? WHERE id=? AND last_task_id=?",
        ).run(status, error, Date.now(), r.id!, r.last_task_id!);
        store.audit(
          "cert_center.deployed",
          String(r.actor_id),
          String(r.device_id),
          String(r.last_task_id),
          { cert_id: r.cert_id, deployment_id: r.id, status },
        );
      });
    }
  }
  return {
    defaultRoot,
    checkedRoot,
    get,
    save,
    begin,
    writeFiles,
    finish,
    run,
    reconcileReloads,
  };
}
