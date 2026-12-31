import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  compareVersion,
  manifest,
  releaseVersion,
  type ReleaseCatalog,
} from "./agent-releases.js";
import { auditContext } from "./audit-context.js";
import type { User } from "./types.js";
import {
  ApiError,
  fail,
  hash,
  keys,
  object,
  type RateLimiter,
  version,
} from "./util.js";

const latest = "https://api.github.com/repos/rgsix/farhelm/releases/latest";
const hosts = new Set([
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const machines = ["x86_64", "aarch64"];
const hour = 3600_000;
const interval = 6 * hour;

type ErrorCode =
  | "AGENT_SYNC_FAILED"
  | "AGENT_SYNC_RATE_LIMITED"
  | "AGENT_SYNC_ASSET_MISSING"
  | "AGENT_SYNC_CHECKSUM_MISMATCH"
  | "AGENT_SYNC_UNTRUSTED_REDIRECT";

class SyncError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly delay?: number,
  ) {
    super(code);
  }
}

function sanitized(error: unknown) {
  if (error instanceof SyncError) return error;
  if (
    error instanceof ApiError &&
    ["AGENT_PACKAGE_DIGEST", "AGENT_PACKAGE_SIZE"].includes(error.code)
  )
    return new SyncError("AGENT_SYNC_CHECKSUM_MISMATCH");
  return new SyncError("AGENT_SYNC_FAILED");
}

type SyncStatus = {
  enabled: boolean;
  state: "idle" | "syncing" | "up_to_date" | "error";
  last_checked_at: number | null;
  last_synced_at: number | null;
  latest_remote_version: string | null;
  retry_after: number | null;
  last_error: ErrorCode | null;
};

function retryDelay(header: string | null) {
  if (!header) return interval;
  const now = Date.now();
  const ms = /^\d+$/.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - now;
  return ms > 0 && Number.isSafeInteger(now + ms) ? ms : interval;
}

function trustedUrl(value: string, base?: URL) {
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new SyncError("AGENT_SYNC_UNTRUSTED_REDIRECT");
  }
  if (
    url.protocol !== "https:" ||
    !hosts.has(url.hostname) ||
    url.port ||
    url.username ||
    url.password
  )
    throw new SyncError("AGENT_SYNC_UNTRUSTED_REDIRECT");
  return url;
}

// Each deadline covers redirects and streaming the entire (decoded) body.
async function safeDownload(
  fetcher: typeof fetch,
  address: string,
  maxBytes: number,
  parent: AbortSignal,
  kind: "metadata" | "asset" | "binary" = "asset",
) {
  const metadata = kind === "metadata",
    binary = kind === "binary";
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(),
    binary ? 120_000 : 15_000,
  ).unref();
  const signal = AbortSignal.any([parent, timeout.signal]);
  try {
    let url = trustedUrl(address);
    for (let hop = 0; ; hop++) {
      signal.throwIfAborted();
      const res = await fetcher(url.href, {
        signal,
        redirect: metadata ? "error" : "manual",
        credentials: "omit",
        headers: {
          "User-Agent": "farhelm-server",
          Accept: metadata
            ? "application/vnd.github+json"
            : "application/octet-stream",
        },
      });
      if (
        res.status !== 200 ||
        !res.body ||
        Number(res.headers.get("content-length")) > maxBytes
      ) {
        void res.body?.cancel().catch(() => {});
        if (res.status === 403 || res.status === 429)
          throw new SyncError(
            "AGENT_SYNC_RATE_LIMITED",
            retryDelay(res.headers.get("retry-after")),
          );
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const location = res.headers.get("location");
          if (metadata || !location || hop >= 3)
            throw new SyncError("AGENT_SYNC_UNTRUSTED_REDIRECT");
          url = trustedUrl(location, url);
          continue;
        }
        if (!metadata && res.status === 404)
          throw new SyncError("AGENT_SYNC_ASSET_MISSING");
        throw new SyncError(
          binary && res.status === 200
            ? "AGENT_SYNC_CHECKSUM_MISMATCH"
            : "AGENT_SYNC_FAILED",
        );
      }
      const reader = res.body.getReader();
      const cancel = () => {
        void reader.cancel().catch(() => {});
      };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const bytes = Buffer.allocUnsafe(maxBytes);
        let length = 0;
        for (;;) {
          signal.throwIfAborted();
          const { done, value } = await reader.read();
          signal.throwIfAborted();
          if (done) return bytes.subarray(0, length);
          if (length + value.byteLength > maxBytes)
            throw new SyncError(
              binary ? "AGENT_SYNC_CHECKSUM_MISMATCH" : "AGENT_SYNC_FAILED",
            );
          bytes.set(value, length);
          length += value.byteLength;
        }
      } catch (error) {
        cancel();
        throw error;
      } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

function checksum(lines: string[], name: string) {
  let digest: string | undefined;
  for (const line of lines) {
    const entry = /^(\S+)[ \t]+\*?(\S+)$/.exec(line);
    if (!entry || entry[2] !== name) continue;
    if (digest || !/^[a-f0-9]{64}$/.test(entry[1]!))
      throw new SyncError("AGENT_SYNC_CHECKSUM_MISMATCH");
    digest = entry[1];
  }
  return digest;
}

async function synchronize(
  fetcher: typeof fetch,
  signal: AbortSignal,
  releases: ReleaseCatalog,
  status: SyncStatus,
  actor: string | null,
) {
  const data = await safeDownload(
    fetcher,
    latest,
    2 * 1024 * 1024,
    signal,
    "metadata",
  );
  signal.throwIfAborted();
  const release = object(JSON.parse(data.toString()));
  if (
    release.draft !== false ||
    release.prerelease !== false ||
    typeof release.tag_name !== "string" ||
    !/^v\d+\.\d+\.\d+$/.test(release.tag_name)
  )
    throw new SyncError("AGENT_SYNC_FAILED");
  const remote = releaseVersion(release.tag_name.slice(1));
  status.latest_remote_version = remote;
  const current = (arch: string) =>
    releases
      .list()
      .some((r) => r.arch === arch && compareVersion(r.version, remote) >= 0);
  // Disabled releases and local builds are equally authoritative.
  if (machines.every(current)) return;
  function asset(name: string): string {
    const found = Array.isArray(release.assets)
      ? release.assets.filter(
          (a: unknown) =>
            a && typeof a === "object" && "name" in a && a.name === name,
        )
      : [];
    if (found.length !== 1 || typeof found[0].browser_download_url !== "string")
      throw new SyncError("AGENT_SYNC_ASSET_MISSING");
    return found[0].browser_download_url;
  }
  const sums = (
    await safeDownload(fetcher, asset("SHA256SUMS"), 64 * 1024, signal)
  )
    .toString()
    .split(/\r?\n/);
  let failure: SyncError | undefined;
  for (const arch of machines) {
    signal.throwIfAborted();
    if (current(arch)) continue;
    try {
      const name = "farhelm-agent-linux-" + arch;
      const binary = asset(name),
        json = asset(name + ".json");
      const digest = checksum(sums, name),
        jsonDigest = checksum(sums, name + ".json");
      if (!digest) throw new SyncError("AGENT_SYNC_CHECKSUM_MISMATCH");
      const bytes = await safeDownload(fetcher, json, 4096, signal);
      if (jsonDigest && hash(bytes) !== jsonDigest)
        throw new SyncError("AGENT_SYNC_CHECKSUM_MISMATCH");
      const m = manifest(JSON.parse(bytes.toString()));
      if (m.arch !== arch || m.version !== remote || m.sha256 !== digest)
        throw new SyncError("AGENT_SYNC_CHECKSUM_MISMATCH");
      // The strict manifest caps m.size at 64 MiB.
      const payload = await safeDownload(
        fetcher,
        binary,
        m.size,
        signal,
        "binary",
      );
      signal.throwIfAborted();
      // A local upload or directory import may have won the race during download.
      if (current(arch)) continue;
      releases.save(m, payload, "sync", actor);
      status.last_synced_at = Date.now();
    } catch (error) {
      const issue = sanitized(error);
      if (issue.code === "AGENT_SYNC_RATE_LIMITED") throw issue;
      failure ??= issue;
    }
  }
  if (failure) throw failure;
}

export function registerAgentReleaseSync(
  app: FastifyInstance,
  d: {
    admin: (req: FastifyRequest) => User;
    releases: ReleaseCatalog;
    rate: RateLimiter;
    fetcher?: typeof fetch;
  },
) {
  const { releases, fetcher } = d;
  const status: SyncStatus = {
    enabled: !!fetcher,
    state: "idle",
    last_checked_at: null,
    last_synced_at: null,
    latest_remote_version: null,
    retry_after: null,
    last_error: null,
  };
  const lifetime = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let failures = 0,
    nextCheck = 0;
  function schedule(delay: number) {
    // Avoid retaining an HTTP request's audit context in the periodic timer.
    auditContext.exit(() => {
      timer = setTimeout(
        () => {
          const remaining = nextCheck - Date.now();
          if (remaining > 0) schedule(remaining);
          else trigger(null);
        },
        Math.min(delay, 2_147_483_647),
      ).unref();
    });
  }
  async function check(download: typeof fetch, actor: string | null) {
    let delay = interval;
    try {
      await synchronize(download, lifetime.signal, releases, status, actor);
      failures = 0;
      status.state = "up_to_date";
    } catch (error) {
      if (lifetime.signal.aborted) return;
      const failure = sanitized(error);
      failures++;
      delay =
        failure.delay ??
        (failures === 1 ? 15 * 60_000 : failures === 2 ? hour : interval);
      status.state = "error";
      status.last_error = failure.code;
    }
    if (lifetime.signal.aborted) return;
    status.last_checked_at = Date.now();
    nextCheck = status.last_checked_at + delay;
    status.retry_after = status.state === "error" ? nextCheck : null;
    schedule(delay);
  }
  function trigger(actor: string | null) {
    if (!fetcher || lifetime.signal.aborted || status.state === "syncing")
      return;
    if (
      Date.now() < nextCheck &&
      (!actor || status.last_error === "AGENT_SYNC_RATE_LIMITED")
    )
      return;
    if (actor) d.rate.check("agent-release-sync", 3);
    clearTimeout(timer);
    status.state = "syncing";
    status.retry_after = null;
    status.last_error = null;
    if (actor) void check(fetcher, actor);
    else
      auditContext.exit(() => {
        void check(fetcher, null);
      });
  }
  function onDemand() {
    if (machines.some((arch) => !releases.has(arch))) trigger(null);
  }
  app.get("/api/v1/agent-releases", async (req) => {
    d.admin(req);
    const rows = releases.list();
    onDemand();
    return { v: 1, releases: rows, sync: { ...status } };
  });
  app.post("/api/v1/agent-releases/sync", async (req) => {
    const user = d.admin(req);
    if (user.api_token_id) fail(403, "INTERACTIVE_LOGIN_REQUIRED");
    const body = object(req.body);
    version(body);
    keys(body, ["v"]);
    trigger(user.id);
    return { v: 1, releases: releases.list(), sync: { ...status } };
  });
  return {
    onDemand,
    start() {
      if (fetcher) schedule(2000);
    },
    close() {
      clearTimeout(timer);
      lifetime.abort();
    },
  };
}
