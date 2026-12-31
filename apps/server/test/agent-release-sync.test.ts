import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { assertValid } from "../../../tests/contracts/validate.mjs";
import { runtimeConfig } from "../src/runtime-config.js";
import { buildServer } from "../src/server.js";
import type { ServerConfig } from "../src/types.js";
import { hash } from "../src/util.js";

const root = mkdtempSync(join(tmpdir(), "fh-release-sync-"));
after(() => rmSync(root, { recursive: true, force: true }));
execFileSync(
  "bash",
  [
    join(import.meta.dirname, "../../../deploy/dev/generate-tls.sh"),
    join(root, "tls"),
  ],
  { stdio: "ignore" },
);
const password = "sync-test-password1";
const latest = "https://api.github.com/repos/rgsix/farhelm/releases/latest";
const releasePath = "/api/v1/agent-releases";
const remote = "1.10.2";
const machines = ["x86_64", "aarch64"];
const hour = 3600_000;
const binaryName = (arch: string) => "farhelm-agent-linux-" + arch;
function artifact(arch: string, version = remote, byte = 1) {
  const bytes = Buffer.alloc(128, byte);
  bytes.write("7f454c460201", "hex");
  bytes.writeUInt16LE(arch === "x86_64" ? 62 : 183, 18);
  const manifest = {
    arch,
    version,
    size: bytes.length,
    sha256: hash(bytes),
    upgrade_protocol: 1,
  };
  return { bytes, manifest };
}

function github() {
  const files = new Map<string, Buffer>();
  for (const arch of machines) {
    const { bytes, manifest } = artifact(arch);
    files.set(binaryName(arch), bytes);
    files.set(
      binaryName(arch) + ".json",
      Buffer.from(JSON.stringify(manifest) + "\n"),
    );
  }
  const sums = () =>
    Buffer.from(
      [...files]
        .filter(([name]) => name !== "SHA256SUMS")
        .map(([name, bytes]) => hash(bytes) + "  " + name + "\n")
        .join(""),
    );
  files.set("SHA256SUMS", sums());
  const release = {
    draft: false,
    prerelease: false,
    tag_name: "v" + remote,
    assets: [...files.keys()].map((name) => ({
      name,
      browser_download_url:
        "https://github.com/rgsix/farhelm/releases/download/v" +
        remote +
        "/" +
        name,
    })),
  };
  const calls: { url: string; options: RequestInit }[] = [];
  let intercept: (
    url: string,
    options: RequestInit,
  ) => Response | Promise<Response> | undefined = () => undefined;
  const fetcher: typeof fetch = async (input, options = {}) => {
    const url = String(input);
    calls.push({ url, options });
    const result = intercept(url, options);
    if (result) return result;
    if (url === latest) return Response.json(release);
    const bytes = files.get(new URL(url).pathname.split("/").pop()!);
    return bytes
      ? new Response(new Uint8Array(bytes))
      : new Response(null, { status: 404 });
  };
  return {
    release,
    files,
    calls,
    sums,
    fetcher,
    respond(fn: typeof intercept) {
      intercept = fn;
    },
  };
}

async function fixture(t: TestContext, overrides: Partial<ServerConfig> = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const upstream = github();
  const dataDir = mkdtempSync(join(root, "data-"));
  const server = await buildServer({
    dataDir,
    tlsCert: join(root, "tls/server.crt"),
    tlsKey: join(root, "tls/server.key"),
    adminUsername: "admin",
    adminPassword: password,
    sessionTtlMs: 86400000,
    agentInstall: {
      distDir: join(dataDir, "agent-dist"),
      publicUrl: "https://fleet.example.test",
    },
    testMode: true,
    agentReleaseAutoSync: true,
    agentReleaseFetcher: upstream.fetcher,
    ...overrides,
  });
  let closed = false;
  async function close() {
    if (!closed) await server.close();
    closed = true;
  }
  t.after(close);
  const login = async (username: string) =>
    (
      await server.app.inject({
        method: "POST",
        url: "/api/v1/login",
        payload: { username, password },
      })
    ).json();
  const { access_token, user } = await login("admin");
  async function api(
    url: string,
    payload?: object,
    expect = 200,
    auth = access_token,
  ) {
    const response = await server.app.inject({
      method: payload ? "POST" : "GET",
      url,
      payload,
      headers: auth ? { authorization: "Bearer " + auth } : {},
    });
    assert.equal(response.statusCode, expect, url + " " + response.body);
    return response.json();
  }
  const list = async () =>
    assertValid("agent-releases-response", await api(releasePath));
  const sync = async () =>
    assertValid(
      "agent-releases-response",
      await api(releasePath + "/sync", { v: 1 }),
    );
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  async function upload(a: ReturnType<typeof artifact>) {
    const res = await server.app.inject({
      method: "PUT",
      url: releasePath + "/" + a.manifest.sha256,
      payload: a.bytes,
      headers: {
        authorization: "Bearer " + access_token,
        "content-type": "application/octet-stream",
        "x-agent-manifest": JSON.stringify(a.manifest),
      },
    });
    assert.equal(res.statusCode, 200, res.body);
  }
  const audits = async () =>
    (await api("/api/v1/audit")).audit
      .filter((a: any) => a.action === "agent.release_synced")
      .map((a: any) => assertValid("audit", a));
  return {
    ...server,
    ...upstream,
    tick,
    list,
    sync,
    upload,
    login,
    user,
    api,
    close,
    audits,
    dataDir,
  };
}

test("startup fetches both official builds through trusted redirects, audits them and pins new installations without upgrading devices", async (t) => {
  const f = await fixture(t);
  f.respond((url) => {
    if (url.startsWith("https://github.com/"))
      return Response.redirect(
        "https://objects.githubusercontent.com/" +
          url.split("/").pop() +
          "?signature=private",
      );
  });
  await f.app.listen({ host: "127.0.0.1", port: 0 });
  assert.equal((await f.app.inject("/healthz")).statusCode, 200);
  await f.tick(1999);
  assert.equal(f.calls.length, 0);
  await f.tick(1);
  const { sync, releases } = await f.list();
  assert.equal(sync.state, "up_to_date");
  assert.equal(sync.enabled, true);
  assert.equal(sync.latest_remote_version, remote);
  assert.equal(sync.last_checked_at, Date.now());
  assert.equal(sync.last_synced_at, Date.now());
  assert.equal(sync.last_error, null);
  assert.equal(sync.retry_after, null);
  assert.equal(f.calls.length, 11);
  assert.equal(f.calls[0]!.url, latest);
  assert.equal(f.calls[0]!.options.redirect, "error");
  const headers = new Headers(f.calls[0]!.options.headers);
  assert.equal(headers.get("accept"), "application/vnd.github+json");
  assert.equal(headers.get("user-agent"), "farhelm-server");
  for (const { options } of f.calls.slice(1)) {
    assert.equal(options.redirect, "manual");
    assert.equal(new Headers(options.headers).has("authorization"), false);
    assert.equal(options.credentials, "omit");
  }
  assert.equal(releases.length, 2);
  const audits = await f.audits();
  assert.equal(audits.length, 2);
  const install = await f.api("/api/v1/agent-installations", {
    v: 1,
    name: "fresh",
  });
  assert.ok(install.command);
  const row = f.store.db
    .prepare("SELECT config_json FROM agent_installations WHERE id=?")
    .get(install.id) as any;
  for (const arch of machines) {
    const a = artifact(arch);
    const { upgrade_protocol, ...identity } = a.manifest;
    const entry = releases.find((r: any) => r.arch === arch);
    assert.deepEqual(entry, {
      ...identity,
      enabled: true,
      source: "sync",
      created_at: Date.now(),
    });
    assert.deepEqual(
      readFileSync(join(f.dataDir, "objects/agent-releases", entry.sha256)),
      a.bytes,
    );
    assert.equal(JSON.parse(row.config_json).artifacts[arch], entry.sha256);
    const audit = audits.find((r: any) => r.detail.arch === arch);
    assert.equal(audit.actor_id, null);
    assert.deepEqual(audit.detail, identity);
  }
  assert.equal(
    f.store.db.prepare("SELECT 1 FROM agent_upgrades").get(),
    undefined,
  );
  await f.tick(6 * hour);
  assert.equal(f.calls.length, 12);
  assert.equal(f.calls.at(-1)!.url, latest);
  assert.equal((await f.audits()).length, 2);
  assert.equal((await f.list()).sync.last_synced_at, sync.last_synced_at);
});

test("all redirect hops and initial asset URLs enforce HTTPS, exact hosts, no credentials or custom ports and at most three hops", async (t) => {
  const f = await fixture(t);
  const asset = f.release.assets.find((a) => a.name === "SHA256SUMS")!;
  const original = asset.browser_download_url;
  for (const target of [
    "https://objects.githubusercontent.com.evil.invalid/signed",
    "http://github.com/insecure",
    "https://github.com:8443/port",
    "https://user:pass@github.com/secret",
    "https://127.0.0.1/secret",
  ]) {
    f.respond((url) =>
      url === original
        ? Response.redirect(
            "https://release-assets.githubusercontent.com/first",
            307,
          )
        : url.endsWith("/first")
          ? Response.redirect(target, 308)
          : undefined,
    );
    await f.sync();
    await f.tick(0);
    const result = await f.list();
    assert.equal(result.sync.last_error, "AGENT_SYNC_UNTRUSTED_REDIRECT");
    assert.deepEqual(result.releases, []);
    assert.ok(!f.calls.some((c) => c.url === target));
    assert.ok(!JSON.stringify(result).includes(target));
    await f.tick(60_000);
  }
  const before = f.calls.length;
  f.respond((url) =>
    url === latest
      ? undefined
      : Response.redirect("https://github.com/loop", 301),
  );
  await f.tick(6 * hour);
  assert.equal(f.calls.length - before, 5);
  assert.equal(
    (await f.list()).sync.last_error,
    "AGENT_SYNC_UNTRUSTED_REDIRECT",
  );
  asset.browser_download_url = "https://example.invalid/bad";
  await f.tick(6 * hour);
  assert.equal(f.calls.at(-1)!.url, latest);
  assert.equal(
    (await f.list()).sync.last_error,
    "AGENT_SYNC_UNTRUSTED_REDIRECT",
  );
});

test("checksums protect the JSON, manifest digest and actual ELF bytes independently and preserve the other architecture", async (t) => {
  const f = await fixture(t);
  const bad = binaryName("x86_64");
  const json = bad + ".json";
  const original = f.files.get(json)!;
  f.files.set(json, Buffer.concat([original, Buffer.from(" ")]));
  await f.tick(2000);
  const partial = await f.list();
  assert.equal(partial.sync.last_error, "AGENT_SYNC_CHECKSUM_MISMATCH");
  assert.deepEqual(
    partial.releases.map((r: any) => r.arch),
    ["aarch64"],
  );
  assert.ok(partial.sync.last_synced_at);
  assert.equal(
    f.calls.some((c) => c.url.endsWith("/" + bad)),
    false,
  );
  f.files.set(
    json,
    Buffer.from(
      JSON.stringify({
        ...artifact("x86_64").manifest,
        sha256: "a".repeat(64),
      }),
    ),
  );
  f.files.set("SHA256SUMS", f.sums());
  await f.tick(hour / 4);
  assert.equal(
    (await f.list()).sync.last_error,
    "AGENT_SYNC_CHECKSUM_MISMATCH",
  );
  assert.equal(
    f.calls.some((c) => c.url.endsWith("/" + bad)),
    false,
  );
  f.files.set(json, original);
  f.files.set("SHA256SUMS", f.sums());
  f.files.set(bad, artifact("x86_64", remote, 2).bytes);
  await f.tick(hour);
  assert.equal(
    (await f.list()).sync.last_error,
    "AGENT_SYNC_CHECKSUM_MISMATCH",
  );
  assert.equal((await f.list()).releases.length, 1);
  assert.equal((await f.audits()).length, 1);
  f.files.set(bad, artifact("x86_64").bytes);
  // Legacy release checksums may omit the JSON entry, never the binary entry.
  f.files.set(
    "SHA256SUMS",
    Buffer.from(hash(f.files.get(bad)!) + " *" + bad + "\n"),
  );
  await f.tick(6 * hour);
  assert.equal((await f.list()).sync.state, "up_to_date");
  assert.equal((await f.audits()).length, 2);
});

test("rejects drafts, prereleases, invalid tags, missing assets and oversized streamed data", async (t) => {
  const f = await fixture(t);
  for (const change of [
    { draft: true },
    { prerelease: true },
    { tag_name: "v1.2.3-rc1" },
  ]) {
    f.respond(() => Response.json({ ...f.release, ...change }));
    await f.sync();
    await f.tick(0);
    assert.equal((await f.list()).sync.last_error, "AGENT_SYNC_FAILED");
  }
  assert.ok(f.calls.every((c) => c.url === latest));
  f.respond(() => Response.json({ ...f.release, assets: [] }));
  await f.tick(6 * hour);
  assert.equal((await f.list()).sync.last_error, "AGENT_SYNC_ASSET_MISSING");
  for (const file of ["SHA256SUMS", ".json"]) {
    const max = file === ".json" ? 4096 : 65536;
    let cancelled = 0;
    f.respond((url) =>
      url.endsWith(file)
        ? new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(max));
                controller.enqueue(new Uint8Array(1));
              },
              cancel() {
                cancelled++;
              },
            }),
          )
        : undefined,
    );
    await f.sync();
    await f.tick(0);
    assert.ok(cancelled > 0);
    assert.equal((await f.list()).sync.last_error, "AGENT_SYNC_FAILED");
    assert.deepEqual((await f.list()).releases, []);
  }
});

test("matching hashes do not bypass version, ELF machine or manifest protocol validation", async (t) => {
  const f = await fixture(t);
  const x = binaryName("x86_64"),
    arm = binaryName("aarch64");
  const bytes = artifact("aarch64").bytes;
  f.files.set(x, bytes);
  f.files.set(
    x + ".json",
    Buffer.from(
      JSON.stringify({ ...artifact("x86_64").manifest, sha256: hash(bytes) }),
    ),
  );
  f.files.set(
    arm + ".json",
    Buffer.from(
      JSON.stringify({ ...artifact("aarch64").manifest, upgrade_protocol: 2 }),
    ),
  );
  f.files.set("SHA256SUMS", f.sums());
  await f.tick(2000);
  assert.equal((await f.list()).sync.state, "error");
  assert.deepEqual((await f.list()).releases, []);
  f.files.set(
    arm + ".json",
    Buffer.from(JSON.stringify(artifact("aarch64", "9.0.0").manifest)),
  );
  f.files.set("SHA256SUMS", f.sums());
  await f.tick(hour / 4);
  assert.deepEqual((await f.list()).releases, []);
  assert.deepEqual(await f.audits(), []);
});

test("same-version local builds, disabled releases and higher versions prevent any asset download or overwrite", async (t) => {
  const f = await fixture(t);
  const a = artifact("aarch64", remote, 3),
    b = artifact("x86_64", "1.11.0", 4);
  await f.upload(a);
  await f.upload(b);
  await f.api(releasePath + "/" + a.manifest.sha256, { v: 1, enabled: false });
  assert.equal((await f.list()).sync.state, "idle");
  assert.equal(f.calls.length, 0);
  await f.tick(2000);
  const result = await f.list();
  assert.equal(result.sync.state, "up_to_date");
  assert.equal(result.sync.last_synced_at, null);
  assert.deepEqual(
    f.calls.map((c) => c.url),
    [latest],
  );
  assert.deepEqual(
    result.releases.map((r: any) => [r.sha256, r.source, r.enabled]),
    [
      [b.manifest.sha256, "upload", true],
      [a.manifest.sha256, "upload", false],
    ],
  );
  assert.deepEqual(await f.audits(), []);
});

test("administrator-only manual sync is asynchronous, coalesced, rate limited and yields to a local upload during download", async (t) => {
  const f = await fixture(t);
  const url = releasePath + "/sync";
  f.store.seedUser({
    username: "ops",
    password,
    role: "ops",
    deviceScope: "*",
  });
  await f.api(url, { v: 1 }, 401, "");
  await f.api(url, { v: 1 }, 403, (await f.login("ops")).access_token);
  const { secret } = await f.api("/api/v1/api-tokens", {
    v: 1,
    name: "token",
    permissions: ["devices.read"],
    device_scope: "*",
    expires_at: Date.now() + hour,
  });
  await f.api(url, { v: 1 }, 403, secret);
  await f.api(url, { v: 1, url: "https://example.invalid" }, 400);
  await f.api(url, { v: 2 }, 400);
  assert.equal(f.calls.length, 0);
  const pending = Promise.withResolvers<Response>();
  const name = binaryName("x86_64");
  f.respond((url) => (url.endsWith("/" + name) ? pending.promise : undefined));
  const concurrent = await Promise.all(Array.from({ length: 5 }, f.sync));
  assert.ok(concurrent.every((r) => r.sync.state === "syncing"));
  await f.tick(2000);
  assert.equal(f.calls.filter((r) => r.url === latest).length, 1);
  const local = artifact("x86_64", "1.11.0", 5);
  await f.upload(local);
  pending.resolve(new Response(new Uint8Array(f.files.get(name)!)));
  await f.tick(0);
  const result = await f.list();
  assert.equal(result.sync.state, "up_to_date");
  assert.equal(result.releases[0].sha256, local.manifest.sha256);
  assert.equal(result.releases.length, 2);
  const audits = await f.audits();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor_id, f.user.id);
  for (let i = 0; i < 2; i++) {
    await f.sync();
    await f.tick(0);
  }
  assert.equal((await f.api(url, { v: 1 }, 429)).error, "RATE_LIMIT");
});

test("offline start and on-demand reads respect 15 minute, 1 hour and 6 hour backoff without leaking network errors", async (t) => {
  const f = await fixture(t);
  f.respond(() => {
    throw Error("private signed URL and response body");
  });
  assertValid(
    "agent-install-options",
    await f.api("/api/v1/agent-install/options"),
  );
  await f.tick(0);
  for (const delay of [hour / 4, hour, 6 * hour]) {
    const { sync } = await f.list();
    assert.equal(sync.last_error, "AGENT_SYNC_FAILED");
    assert.equal(sync.retry_after, Date.now() + delay);
    assert.doesNotMatch(JSON.stringify(sync), /private/);
    const before = f.calls.length;
    await f.tick(delay - 1);
    await f.list();
    await f.api("/api/v1/agent-install/availability");
    assert.equal(f.calls.length, before);
    assert.equal((await f.app.inject("/healthz")).statusCode, 200);
    await f.tick(1);
    assert.equal(f.calls.length, before + 1);
  }
});

test("429 at metadata and 403 on assets respect Retry-After, including manual triggers, or wait six hours", async (t) => {
  const f = await fixture(t);
  f.respond(
    () =>
      new Response("private", {
        status: 429,
        headers: { "Retry-After": "90" },
      }),
  );
  assert.equal((await f.list()).sync.state, "syncing");
  await f.tick(0);
  const limited = await f.sync();
  assert.equal(limited.sync.last_error, "AGENT_SYNC_RATE_LIMITED");
  assert.equal(limited.sync.retry_after, Date.now() + 90_000);
  assert.equal(f.calls.length, 1);
  f.respond((url) =>
    url.endsWith(".json") ? new Response(null, { status: 403 }) : undefined,
  );
  await f.tick(90_000);
  assert.equal(f.calls.length, 4);
  assert.equal((await f.list()).sync.retry_after, Date.now() + 6 * hour);
  await f.tick(6 * hour - 1);
  await f.sync();
  assert.equal(f.calls.length, 4);
  f.respond(() => undefined);
  await f.tick(1);
  assert.equal((await f.list()).sync.state, "up_to_date");
});

test("installation availability triggers on demand, timeouts cancel stalled bodies, and close aborts pending requests without rescheduling", async (t) => {
  const f = await fixture(t);
  let canceled = false;
  f.respond(
    () =>
      new Response(
        new ReadableStream({
          cancel() {
            canceled = true;
          },
        }),
      ),
  );
  assertValid(
    "agent-install-options",
    await f.api("/api/v1/agent-install/availability"),
  );
  await f.tick(0);
  assert.equal(f.calls.length, 1);
  await f.tick(15_000);
  assert.ok(canceled);
  assert.equal((await f.list()).sync.last_error, "AGENT_SYNC_FAILED");
  f.respond(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener(
          "abort",
          () => reject(init.signal!.reason),
          { once: true },
        );
      }),
  );
  assert.equal((await f.sync()).sync.state, "syncing");
  const signal = f.calls.at(-1)!.options.signal!;
  assert.equal(signal.aborted, false);
  assert.equal((await f.app.inject("/healthz")).statusCode, 200);
  await f.close();
  assert.ok(signal.aborted);
  await f.tick(24 * hour);
  assert.equal(f.calls.length, 2);
});

test("runtime defaults to automatic discovery only with Agent access outside tests; 0 disallows all egress", async (t) => {
  const config = (env: NodeJS.ProcessEnv) =>
    runtimeConfig({ FLEET_TLS_CERT: "cert", FLEET_TLS_KEY: "key", ...env })
      .config;
  assert.equal(config({}).agentReleaseAutoSync, true);
  assert.equal(
    config({ FLEET_TEST_MODE: "1", FLEET_AGENT_AUTO_SYNC: "1" })
      .agentReleaseAutoSync,
    false,
  );
  assert.equal(
    config({ FLEET_DEVICE_ACCESS: "ssh-only" }).agentReleaseAutoSync,
    false,
  );
  const f = await fixture(t, {
    agentReleaseAutoSync: config({ FLEET_AGENT_AUTO_SYNC: "0" })
      .agentReleaseAutoSync,
  });
  await f.tick(6 * hour);
  await f.api("/api/v1/agent-install/options");
  assert.equal((await f.list()).sync.enabled, false);
  assert.equal((await f.sync()).sync.state, "idle");
  assert.equal(f.calls.length, 0);
});

test("test mode without an injected fetcher never falls back to a live request", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async () =>
    Response.error(),
  );
  const f = await fixture(t, { agentReleaseFetcher: undefined });
  await f.tick(2000);
  assert.equal((await f.list()).sync.enabled, false);
  await f.sync();
  assert.equal(network.mock.callCount(), 0);
});
