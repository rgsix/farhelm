import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Store } from "./store.js";
import type { User } from "./types.js";
import {
  fail,
  keys,
  object,
  passwordVerifyAsync,
  type RateLimiter,
  str,
  version,
} from "./util.js";

const currentVersion: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;
const latestUrl =
  "https://api.github.com/repos/chenrgSix/farhelm/releases/latest";
const route = "/api/v1/system/upgrade";
const queuedLifetime = 300_000;
const activeLifetime = 2 * 60 * 60_000;
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function isTag(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    value.startsWith("v") &&
    stable.test(value.slice(1))
  );
}
function newer(tag: string) {
  if (!stable.test(currentVersion)) return false;
  const installed = currentVersion.split(".");
  for (const [i, part] of tag.slice(1).split(".").entries()) {
    const diff = BigInt(part) - BigInt(installed[i]!);
    if (diff !== 0n) return diff > 0n;
  }
  return false;
}

async function fetchRelease(fetcher: typeof fetch) {
  try {
    const response = await fetcher(latestUrl, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "farhelm-server",
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw Error();
    const r = await response.json();
    if (r.draft !== false || r.prerelease !== false || !isTag(r.tag_name))
      return null;
    const published = Date.parse(r.published_at);
    if (typeof r.published_at !== "string" || !timestamp(published))
      throw Error();
    const tag = r.tag_name;
    return {
      tag,
      version: tag.slice(1),
      name:
        typeof r.name === "string" && r.name
          ? r.name.slice(0, 256).toWellFormed()
          : tag,
      published_at: published,
      html_url: "https://github.com/chenrgSix/farhelm/releases/tag/" + tag,
      notes:
        typeof r.body === "string" ? r.body.slice(0, 8192).toWellFormed() : "",
      checked_at: Date.now(),
      update_available: newer(tag),
    };
  } catch {
    fail(502, "RELEASE_CHECK_FAILED");
  }
}

const pending = new Set([
  "queued",
  "validating",
  "downloading",
  "building",
  "backing_up",
  "restarting",
]);
const final = new Set(["succeeded", "failed", "rolled_back"]);
function timestamp(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}
function bounded(value: unknown, max: number) {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}
function readJob(dir: string) {
  try {
    if (!lstatSync(dir).isDirectory()) return null;
    const fd = openSync(
      join(dir, "status.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 4096) return null;
      const bytes = Buffer.alloc(stat.size);
      if (readSync(fd, bytes) !== bytes.length) return null;
      const job = JSON.parse(bytes.toString());
      const failed = job?.state === "failed";
      const rolledBack = job?.state === "rolled_back";
      if (
        job?.v !== 1 ||
        typeof job.request_id !== "string" ||
        !/^[a-zA-Z0-9-]{8,64}$/.test(job.request_id) ||
        (!pending.has(job.state) && !final.has(job.state)) ||
        !timestamp(job.requested_at) ||
        !timestamp(job.updated_at) ||
        (pending.has(job.state)
          ? job.finished_at !== null
          : !timestamp(job.finished_at)) ||
        (job.from_version === null
          ? !failed
          : !bounded(job.from_version, 63) || !stable.test(job.from_version)) ||
        (job.target_tag === null
          ? !failed || job.target_version !== null
          : !isTag(job.target_tag) ||
            job.target_version !== job.target_tag.slice(1)) ||
        job.to_version !==
          (job.state === "succeeded" ? job.target_version : null) ||
        (job.backup_dir === null
          ? rolledBack
          : !bounded(job.backup_dir, 512)) ||
        (failed || rolledBack ? !bounded(job.error, 256) : job.error !== null)
      )
        return null;
      keys(job, [
        "v",
        "request_id",
        "state",
        "from_version",
        "target_tag",
        "target_version",
        "to_version",
        "backup_dir",
        "error",
        "requested_at",
        "updated_at",
        "finished_at",
      ]);
      return job;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function writeJson(path: string, data: unknown) {
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(data) + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function registerServerUpgrade(
  app: FastifyInstance,
  d: {
    store: Store;
    admin(req: FastifyRequest): User;
    confirmTotp(id: string, code: unknown): string | null;
    availableStorage(): void;
    rate: RateLimiter;
    webUpgradeEnabled?: boolean;
    releaseFetcher?: typeof fetch;
  },
) {
  const { store, rate } = d;
  const { dataDir, db } = store;
  const dir = join(dataDir, "web-upgrade");
  const status = join(dir, "status.json");
  const request = join(dir, "request.json");
  const switchedOn =
    d.webUpgradeEnabled ?? process.env.FLEET_WEB_UPGRADE_ENABLED === "1";
  const native =
    switchedOn ||
    (dataDir === "/var/lib/farhelm" &&
      existsSync("/opt/farhelm/installer-owned"));
  function enabled() {
    if (!switchedOn || !isAbsolute(dataDir) || dataDir === "/") return false;
    try {
      const folder = lstatSync(dir, { throwIfNoEntry: false });
      if (
        !lstatSync(dataDir).isDirectory() ||
        (folder && !folder.isDirectory())
      )
        return false;
      accessSync(folder ? dir : dataDir, constants.W_OK | constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  function requireIdle() {
    if (!enabled()) fail(409, "WEB_UPGRADE_DISABLED");
    const job = readJob(dir);
    if (job && pending.has(job.state)) {
      const expired =
        job.state === "queued"
          ? Date.now() - job.requested_at > queuedLifetime
          : Date.now() - job.updated_at > activeLifetime;
      if (!expired) fail(409, "UPGRADE_ALREADY_IN_PROGRESS");
    } else {
      const file = lstatSync(request, { throwIfNoEntry: false });
      if (file && Date.now() - file.mtimeMs <= queuedLifetime)
        fail(409, "UPGRADE_ALREADY_IN_PROGRESS");
    }
  }
  let latest: Awaited<ReturnType<typeof fetchRelease>> = null;
  let checking: ReturnType<typeof fetchRelease> | undefined;
  async function refresh() {
    if (!checking) {
      rate.check("upgrade-check-global", 20);
      checking = fetchRelease(d.releaseFetcher ?? fetch).finally(() => {
        checking = undefined;
      });
    }
    latest = await checking;
    return latest;
  }

  app.get(route, async (req) => {
    d.admin(req);
    const job = readJob(dir);
    return {
      v: 1,
      current_version: currentVersion,
      deployment_mode: native ? "native-systemd" : "other",
      web_upgrade_enabled: enabled(),
      latest_release: latest,
      job,
      watcher_stale:
        job?.state === "queued" && Date.now() - job.requested_at > 45_000,
    };
  });

  app.post(route + "/check", async (req) => {
    const user = d.admin(req);
    rate.check("upgrade-check:" + user.id, 6);
    const b = object(req.body);
    keys(b, ["v"]);
    version(b);
    const latest_release = await refresh();
    return {
      v: 1,
      current_version: currentVersion,
      latest_release,
      no_release: latest_release === null,
    };
  });

  app.post(route, async (req) => {
    const user = d.admin(req);
    if (user.api_token_id) fail(403, "INTERACTIVE_LOGIN_REQUIRED");
    rate.check("upgrade:" + user.id, 5);
    rate.check("upgrade-global", 20);
    const b = object(req.body);
    keys(b, ["v", "target_tag", "password", "totp_code"]);
    version(b);
    requireIdle();
    const tag = b.target_tag;
    if (!isTag(tag)) fail(400, "INVALID_UPGRADE_TARGET");
    if (!newer(tag)) fail(409, "UPGRADE_NOT_NEWER");
    const password = str(b.password, 1, 1024);
    const current = db
      .prepare("SELECT password_hash,auth_revision FROM users WHERE id=?")
      .get(user.id)!;
    function audit(
      action: "system.upgrade_requested" | "system.upgrade_denied",
      detail: object,
    ) {
      try {
        store.audit(action, user.id, null, null, detail);
      } catch {
        fail(503, "AUDIT_STORAGE_FAILURE");
      }
    }
    function denied(reason: string): never {
      audit("system.upgrade_denied", { reason });
      fail(reason === "TOTP_CODE_REQUIRED" ? 400 : 401, reason);
    }
    if (!(await passwordVerifyAsync(password, String(current.password_hash))))
      denied("INVALID_CREDENTIALS");
    if (user.totp_enabled && (b.totp_code === undefined || b.totp_code === ""))
      denied("TOTP_CODE_REQUIRED");
    if (
      b.totp_code !== undefined &&
      (typeof b.totp_code !== "string" || !/^\d{6}$/.test(b.totp_code))
    )
      denied("INVALID_TOTP_CODE");
    if (!latest || Date.now() - latest.checked_at > 600_000) await refresh();
    if (latest?.tag !== tag) fail(409, "UPGRADE_TARGET_MISMATCH");

    // No await between the final recheck, committed audit and request publication.
    const request_id = randomUUID();
    const requested_at = Date.now();
    const detail = {
      request_id,
      from_version: currentVersion,
      target_tag: tag,
    };
    const rejection = store.transaction(() => {
      if (
        d.admin(req).id !== user.id ||
        !db
          .prepare(
            "SELECT 1 FROM users WHERE id=? AND auth_revision=? AND password_hash=?",
          )
          .get(user.id, current.auth_revision!, current.password_hash!)
      )
        fail(409, "REVISION_CONFLICT");
      requireIdle();
      d.availableStorage();
      const reason = d.confirmTotp(user.id, b.totp_code);
      if (reason) return reason;
      audit("system.upgrade_requested", detail);
      return null;
    });
    if (rejection) denied(rejection);
    const job = {
      v: 1,
      ...detail,
      state: "queued",
      target_version: tag.slice(1),
      to_version: null,
      backup_dir: null,
      error: null,
      requested_at,
      updated_at: requested_at,
      finished_at: null,
    };
    let queued = false;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) throw Error();
      chmodSync(dir, 0o700);
      writeJson(status, job);
      queued = true;
      writeJson(request, {
        request_id,
        target_tag: tag,
        requested_at,
        requested_by: user.id,
      });
    } catch {
      if (queued) {
        const now = Date.now();
        try {
          writeJson(status, {
            ...job,
            state: "failed",
            error: "无法写入升级请求",
            updated_at: now,
            finished_at: now,
          });
        } catch {
          // The same storage failure can prevent the terminal update.
        }
      }
      fail(503, "UPGRADE_STORAGE_FAILURE");
    }
    return { v: 1, job };
  });
}
