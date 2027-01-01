import { registerCertCenter } from "./cert-center.js";
import { registerTotp } from "./totp-api.js";
import { registerServerUpgrade } from "./server-upgrade.js";
import {
  AgentScriptIo,
  SshScriptIo,
  emptyPage,
  sliceOutput,
} from "./script-io.js";
import { AcmeTlsResponder, ACME_ALPN } from "./acme-tls.js";
import type { TLSSocket } from "node:tls";
import Fastify, {
  LogController,
  type FastifyRequest,
  type FastifyInstance,
  type FastifyServerOptions,
} from "fastify";
import type { Server as HttpsServer } from "node:https";
import websocket from "@fastify/websocket";
import { WebSocket } from "ws";
import {
  randomUUID,
  randomBytes,
  createPublicKey,
  verify,
  X509Certificate,
} from "node:crypto";
import { createSecureContext } from "node:tls";
import {
  readFileSync,
  mkdirSync,
  openSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
  statfsSync,
  existsSync,
  realpathSync,
  statSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { join, isAbsolute, resolve, extname } from "node:path";
import { ConnectionLimits } from "./connection-limits.js";
import {
  registerDeviceScripts,
  requireScriptIdle,
  ScriptBusyError,
  scriptTimeoutMinutes,
  needsExtendedTimeout,
  SCRIPT_OUTPUT_LIMIT,
  type DeviceScript,
} from "./device-scripts.js";
import { deviceSudo } from "./device-sudo.js";
import { DeviceForwarding } from "./device-forwarding.js";
import { Store } from "./store.js";
import { auditContext, auditText } from "./audit-context.js";
import { deployment } from "./deployment.js";
import { WebListener, isWebRequest, type WebBinding } from "./web-listener.js";
import { localAdminServer } from "./local-admin.js";
import { deviceListPage, deviceOptions } from "./device-list.js";
import { registerProcessControl, validateOutcome } from "./process-control.js";
import {
  SocketSession,
  socketQuery,
  socketViews,
  projectSockets,
} from "./network-sockets.js";
import {
  registerDiagnostics,
  DiagnosticSession,
} from "./network-diagnostics.js";
import { HeartbeatCheckpoints } from "./heartbeat-checkpoints.js";
import { PlatformMonitor } from "./platform-monitor.js";
import { registerAlertApi } from "./alert-api.js";
import { ServiceMonitor } from "./service-monitor.js";
import { AlertStore } from "./alert-store.js";
import { AlertSources } from "./alert-sources.js";
import { timeline, trimNetwork } from "./network-timeline.js";
import { NetworkDetails } from "./network-details.js";
import { ProcessSession, processQuery } from "./processes.js";
import { ServiceSession, serviceUnit } from "./service-session.js";
import { validateServiceOutcome } from "./service-control.js";
import { FileSession } from "./file-session.js";
import { registerFiles } from "./files.js";
import { validateFileOutcome } from "./file-transfers.js";
import { Credentials } from "./credentials.js";
import { registerAppTemplates } from "./app-templates.js";
import { registerDockerStacks } from "./docker-stacks.js";
import { registerDocker, validateDockerOutcome } from "./docker.js";
import { HostConfigSession, registerHostConfig } from "./host-config.js";
import { DockerSession } from "./docker-session.js";
import { registerServices } from "./services.js";
import { SshNetwork } from "./ssh-network.js";
import { SshProcesses } from "./ssh-processes.js";
import { MetricsSession, unavailable } from "./host-metrics.js";
import { ResourceSession } from "./resource-details.js";
import { MetricHistory, hostRecord, historyQuery } from "./metric-history.js";
import { SshMetrics } from "./ssh-metrics.js";
import { historyPage, taskSummary } from "./history.js";
import { watchTlsContext } from "../../../lib/tls-context.mjs";
import { registerAccessControl } from "./access-control.js";
import { ApiTokens } from "./api-tokens.js";
import {
  hasPermission,
  canReadOtherHistory,
  type Permission,
} from "./permissions.js";
import { registerTerminals, terminalBackend } from "./terminal.js";
import { TerminalCreationCooldownError } from "./terminal-activity.js";
import { registerConnectionAuthorizations } from "./connection-authorizations.js";
import { registerAccessAuthorizations } from "./access-authorizations-api.js";
import { SSH_MENU_PAGE_SIZE } from "./ssh-menu.js";
import { createSshGateway, type SshLogin } from "./ssh.js";
import { createSshForwarding, type ForwardRoute } from "./ssh-forwarding.js";
import { AgentForwardPacer } from "./agent-forward.js";
import { TcpMappings } from "./tcp-mappings.js";
import { registerNetworkRoutes } from "./network-routes.js";
import { registerNetworkProbes } from "./network-probes.js";
import { registerAgentNetwork } from "./agent-network.js";
import { registerDeviceDisks } from "./device-disks.js";
import { registerHealth } from "./health.js";
import { registerTerminalPrivilege } from "./terminal-privilege.js";
import {
  registerDeviceConnections,
  sshRouteAvailable,
} from "./device-connections.js";
import { registerAgentReleases, legacyArtifacts } from "./agent-releases.js";
import { registerAgentReleaseSync } from "./agent-release-sync.js";
import { registerAgentInstall } from "./agent-install.js";
import { registerSettings } from "./settings.js";
import { certificateMatches, managedCertificate } from "./certificate-files.js";
import { agentCASync, registerAgentCASync } from "./agent-ca.js";
import { CertificateManager, registerCertificates } from "./certificates.js";
import { registerAgentUpgrades, type UpgradeInfo } from "./agent-upgrades.js";
import {
  ApiError,
  fail,
  hash,
  token,
  canonical,
  object,
  keys,
  str,
  integer,
  version,
  base64,
  digest,
  passwordHash,
  passwordVerifyAsync,
  RateLimiter,
  RetryLater,
} from "./util.js";
import {
  TERMINAL,
  type ServerConfig,
  type User,
  type Task,
  type TaskEvent,
} from "./types.js";
interface Connection {
  webIngress?: boolean;
  socket: WebSocket;
  deviceId: string;
  tokenHash: string;
  expiresAt: number;
  lastHeartbeat: number;
  reportedVersion?: string;
  checkpointAt?: number;
  ready: boolean;
  terminal: boolean;
  tcpForward: boolean;
  scriptLines?: boolean;
  extendedScriptTimeout: boolean;
  configurableTerminalDuration: boolean;
  terminalResumeId?: string;
  terminalResumeReady: boolean;
  sudo: boolean;
  sudoNopasswd: boolean;
  sudoCommands: boolean;
  terminalPolicy: boolean;
  terminalConfig: boolean;
  terminalConfigReported: boolean;
  health: boolean;
  disk: boolean;
  files?: FileSession;
  docker?: DockerSession;
  hostConfig?: HostConfigSession;
  dockerCompose?: boolean;
  services?: ServiceSession;
  diagnostics?: DiagnosticSession;
  netSockets?: SocketSession;
  netDetails?: NetworkDetails;
  processes?: ProcessSession;
  metrics?: MetricsSession;
  resources?: ResourceSession;
  mounts?: boolean;
  address: boolean;
  trust: boolean;
  network: boolean;
  networkProbes: boolean;
  route: boolean;
  upgrade?: UpgradeInfo;
  healthSession: string;
  forwardPacer: AgentForwardPacer;
}
const MAX_OBJECT = 1048576;
const MAX_FRAME = 65536;
const PUBKEY_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const readPem = (x: string | Buffer) =>
  Buffer.isBuffer(x)
    ? x
    : x.includes("-----BEGIN ")
      ? Buffer.from(x)
      : readFileSync(x);
function terminalReady(c: Connection | undefined) {
  return !!c?.terminal && (!c.terminalResumeId || c.terminalResumeReady);
}

export async function buildServer(config: ServerConfig) {
  let { deviceAccess, webEnabled, webProtocol, agentEnabled, localAdmin, tls } =
    deployment(config);
  if (localAdmin && !config.ssh)
    throw new Error("SSH-only mode requires an SSH listener");
  if (tls && (!config.tlsCert || !config.tlsKey))
    throw new Error("Explicit TLS certificate and key are required for HTTPS");
  config = {
    ...config,
    ...(!tls
      ? {
          tlsCert: undefined,
          tlsKey: undefined,
          acme: undefined,
          certificateTest: undefined,
        }
      : {}),
    ...(!webEnabled && !config.separateListeners
      ? { webDist: undefined, consoleOrigin: undefined }
      : {}),
    ...(!agentEnabled ? { agentInstall: undefined } : {}),
  };
  const store = new Store(config.dataDir);
  const apiTokens = new ApiTokens(store);
  const connectionLimits = new ConnectionLimits(store);
  const deviceForwarding = new DeviceForwarding(store);
  const db = store.db;
  const rate = new RateLimiter();
  const connections = new Map<string, Connection>();
  const checkpoints = new HeartbeatCheckpoints(store);
  const waitingDevices = db.prepare(
    "SELECT DISTINCT device_id FROM tasks WHERE status IN ('QUEUED','SENT','ACCEPTED','RUNNING','UNKNOWN') AND status<>'UNKNOWN'",
  );
  function persistLastBeat(id: string) {
    // A failed checkpoint remains pending for the next pass. Never interrupt disconnect cleanup.
    try {
      checkpoints.flush(Date.now(), id);
    } catch {}
  }
  const dropAcks: string[] = [];
  const deviceTtl = integer(config.deviceTokenTtlMs ?? 300000, 1000, 3600000);
  const sessionTtl = integer(config.sessionTtlMs ?? 28800000, 1000, 86400000);
  const heartbeatTimeout = integer(
    config.heartbeatTimeoutMs ?? 15000,
    1000,
    600000,
  );
  const dummyPassword = passwordHash(randomBytes(32).toString("hex"));
  const artifactRoot = join(config.dataDir, "objects");
  mkdirSync(artifactRoot, { recursive: true, mode: 0o700 });
  // Refuse to silently present an index whose acknowledged objects were lost/corrupted.
  for (const item of db
    .prepare("SELECT * FROM artifacts")
    .iterate() as Iterable<any>) {
    const path = join(artifactRoot, item.relative_path);
    const bytes = existsSync(path) ? readFileSync(path) : undefined;
    if (!bytes || bytes.length !== item.size || hash(bytes) !== item.sha256) {
      store.close();
      throw new Error(
        "ARTIFACT_RECONCILIATION_FAILED: " + item.task_id + "/" + item.sha256,
      );
    }
  }
  if (
    config.adminUsername !== undefined ||
    config.adminPassword !== undefined
  ) {
    if (!config.adminUsername || !config.adminPassword)
      throw new Error("Both explicit admin username and password are required");
    // Bootstrap is only for a fresh database. Renaming or disabling an account
    // must never recreate it from a stale deployment environment on restart.
    if (!(db.prepare("SELECT COUNT(*) AS n FROM users").get() as any).n)
      store.seedUser({
        username: config.adminUsername,
        password: config.adminPassword,
        role: "admin",
        deviceScope: "*",
      });
  }
  if (config.acme?.testDirectoryUrl && !config.testMode)
    throw new Error(
      "Custom ACME directories are restricted to isolated test mode",
    );
  if (config.acme && config.agentInstall?.caCert)
    throw new Error(
      "ACME mode requires Agents to use public trust roots; remove the private Agent CA setting",
    );
  if (config.certificateTest && !config.testMode)
    throw new Error("Certificate test options require isolated test mode");
  const acmeTls = tls && config.acme ? new AcmeTlsResponder() : undefined;
  const managed = !tls ? undefined : managedCertificate(config.dataDir);
  const identity = (cert: string | Buffer, key: string | Buffer) => ({
    certificate: new X509Certificate(cert),
    context: createSecureContext({ cert, key, minVersion: "TLSv1.2" }),
  });
  const bootstrapIdentity = !tls
    ? undefined
    : identity(readPem(config.tlsCert!), readPem(config.tlsKey!));
  let activeIdentity = managed
    ? identity(managed.cert, managed.key)
    : undefined;
  const retired = !tls
    ? undefined
    : managedCertificate(config.dataDir, "retired.json");
  let retiredIdentity = retired
    ? identity(retired.cert, retired.key)
    : undefined;
  let activeDomain = managed?.domain;
  const options = {
    bodyLimit: MAX_FRAME,
    requestTimeout: 30000,
    connectionTimeout: 30000,
    keepAliveTimeout: 10000,
    logger: config.logger
      ? {
          redact: [
            "req.headers.authorization",
            "req.body.password",
            "req.body.code",
            "req.body.challenge_token",
            "req.body.secret",
            "req.body.env",
            "req.body.compose_yaml",
            "req.body.current_password",
            "req.body.new_password",
            "req.body.input.text",
            "req.body.private_key",
            "req.body.key_pem",
            "req.body.cert_pem",
            "req.body.credentials",
            "req.body.ssh_password",
            "req.body.passphrase",
            "req.body.sudo_password",
            "req.body.sudo_auto_password",
            "req.body.enrollment_token",
            "res.headers.set-cookie",
          ],
        }
      : false,
    logController: new LogController({ disableRequestLogging: true }),
  } satisfies FastifyServerOptions;
  let tlsOptions: import("node:https").ServerOptions | undefined = tls
    ? {
        key: managed?.key ?? readPem(config.tlsKey!),
        cert: managed?.cert ?? readPem(config.tlsCert!),
        minVersion: "TLSv1.2",
        ...(acmeTls ? { ALPNCallback: acmeTls.callback() } : {}),
        SNICallback: function (this: TLSSocket, name, callback) {
          const selected =
            activeIdentity &&
            [activeIdentity, retiredIdentity, bootstrapIdentity].find(
              (item) => item && certificateMatches(item.certificate, name),
            );
          callback(null, acmeTls?.sniContext(this) ?? selected?.context);
        },
      }
    : undefined;
  const privateAdmin =
    localAdmin || (config.separateListeners && !agentEnabled);
  const app: FastifyInstance = privateAdmin
    ? Fastify({
        ...options,
        serverFactory: (handler) => localAdminServer(handler, config.dataDir),
      })
    : !tls
      ? Fastify(options)
      : Fastify({ ...options, https: tlsOptions! });
  const monitor = new PlatformMonitor(app, store.activity, store.dataDir);
  const web = config.separateListeners
    ? new WebListener(app.server, () => {
        if (!tlsOptions) throw Error("HTTPS certificate is not available");
        return tlsOptions;
      })
    : undefined;
  const tlsTargets = {
    setSecureContext(options: import("node:tls").SecureContextOptions) {
      tlsOptions = { ...tlsOptions, ...options };
      if ("setSecureContext" in app.server)
        (app.server as HttpsServer).setSecureContext(options);
      web?.setSecureContext(options);
    },
  };
  app.addHook("onRequest", (req, _reply, done) => {
    const route = req.routeOptions.url ?? "unknown";
    auditContext.run(
      {
        source: /^\/(?:api\/)?agent(?:\/|$)/.test(route) ? "agent" : "http",
        remote_address: auditText(req.ip, 128),
        request_id: auditText(req.id, 128),
        method: auditText(req.method, 16),
        route: auditText(route, 256),
        user_agent: auditText(req.headers["user-agent"], 512),
      },
      done,
    );
  });
  if (acmeTls)
    app.server.prependListener("secureConnection", (socket: TLSSocket) => {
      // ACME proves possession in the handshake; it never serves application data.
      if (socket.alpnProtocol === ACME_ALPN) socket.end();
    });
  // Run after websocket bookkeeping so rejected upgrades also close their sockets.
  // HTTP management never accepts Agent traffic. Legacy HTTPS access remains
  // until online Agents have migrated to the independent TLS listener.
  app.addHook("preValidation", async (req) => {
    const route = req.routeOptions.url ?? "";
    const agentRoute = /^\/(?:api\/)?agent(?:\/|$)/.test(route);
    if (web) {
      if (isWebRequest(req.raw)) {
        if (!webEnabled) fail(403, "WEB_ACCESS_DISABLED");
        if (
          agentRoute &&
          (req.protocol !== "https" ||
            config.deploymentControl?.legacyAgentEntryEnabled() === false)
        )
          fail(403, "AGENT_HTTPS_REQUIRED");
      } else if (agentEnabled && !agentRoute && route !== "/healthz") {
        fail(404, "AGENT_ENDPOINT_ONLY");
      }
    }
    if (
      config.deploymentControl?.busy() ||
      (config.deploymentControl?.terminalsBlocked() &&
        (route === "/api/v1/commands" ||
          route.endsWith("/scripts/:scriptId/run")))
    )
      fail(503, "DEPLOYMENT_APPLYING");
    if (
      !agentEnabled &&
      (/^\/(?:api\/)?agent(?:\/|$)/.test(route) ||
        /^\/api\/v1\/(?:enrollment-tokens|agent-[^/]+)(?:\/|$)/.test(route) ||
        route === "/api/v1/commands" ||
        route.endsWith("/agent-sync") ||
        (route === "/api/v1/settings" && req.method === "PUT"))
    )
      fail(403, "AGENT_ACCESS_DISABLED");
  });
  let tlsWatcher: ReturnType<typeof watchTlsContext> | undefined;
  app.addHook("onListen", async () => {
    if (
      tls &&
      !config.acme &&
      !managed &&
      typeof config.tlsCert === "string" &&
      !config.tlsCert.includes("-----BEGIN ") &&
      typeof config.tlsKey === "string" &&
      !config.tlsKey.includes("-----BEGIN ")
    ) {
      tlsWatcher = watchTlsContext(tlsTargets, {
        certPath: config.tlsCert,
        keyPath: config.tlsKey,
        log: (message) => app.log.warn(message),
      });
    }
  });
  app.addHook("onClose", async () => {
    tlsWatcher?.close();
    await web?.close();
  });
  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof ApiError && err.statusCode === 403) {
      try {
        const u = db
          .prepare(
            "SELECT u.id FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.enabled=1",
          )
          .get(
            typeof req.headers.authorization === "string" &&
              /^Bearer [A-Za-z0-9_-]{43}$/.test(req.headers.authorization)
              ? hash(req.headers.authorization.slice(7))
              : "",
            Date.now(),
          ) as any;
        const p = req.params as any;
        const resourceId =
          p?.id ?? p?.task_id ?? (req.body as any)?.device_id ?? null;
        let deviceId: string | null = null;
        let taskId: string | null = null;
        if (typeof resourceId === "string") {
          const t = db
            .prepare("SELECT id,device_id FROM tasks WHERE id=?")
            .get(resourceId) as any;
          if (t) {
            deviceId = t.device_id;
            taskId = t.id;
          } else if (
            db.prepare("SELECT id FROM devices WHERE id=?").get(resourceId)
          )
            deviceId = resourceId;
        }
        store.audit(
          "authorization.denied",
          apiTokens.actor(req) ?? u?.id ?? null,
          deviceId,
          taskId,
          {
            reason: err.code,
            method: req.method,
            route: req.routeOptions.url ?? "unknown",
          },
        );
      } catch {
        return reply.code(503).send({ v: 1, error: "AUDIT_STORAGE_FAILURE" });
      }
    }
    if (
      err instanceof TerminalCreationCooldownError ||
      err instanceof RetryLater
    )
      reply.header("Retry-After", String(err.retryAfterSeconds));
    if (err instanceof ApiError)
      return reply.code(err.statusCode).send({
        v: 1,
        error: err.code,
        ...(err instanceof ScriptBusyError
          ? { active_run: err.activeRun }
          : {}),
      });
    if (err.statusCode && err.statusCode < 500)
      return reply
        .code(err.statusCode)
        .send({ v: 1, error: err.code ?? "INVALID_REQUEST" });
    app.log.error(
      { err: { name: err.name, code: err.code } },
      "Request failed",
    );
    return reply.code(500).send({ v: 1, error: "INTERNAL_ERROR" });
  });
  app.addHook("onSend", async (req, reply, payload) => {
    reply
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer");
    if (
      (req.protocol === "https" || (!web && tls)) &&
      !reply.hasHeader("strict-transport-security")
    )
      reply.header(
        "strict-transport-security",
        web && (webProtocol === "http" || !isWebRequest(req.raw))
          ? "max-age=0"
          : "max-age=31536000",
      );
    return payload;
  });
  app.addHook("onRequest", async (req) => {
    const fileData =
      /^\/api\/(?:agent\/files\/|v1\/devices\/[^/]+\/files\/transfers\/[^/]+\/chunks\/)/.test(
        req.url,
      );
    if (fileData) rate.check("file-data:" + req.ip, 4096);
    else rate.check("http:" + req.ip, 1000);
    rate.check("global", 10000);
    if (req.url.length > 4096) fail(414, "URL_TOO_LONG");
  });
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer", bodyLimit: MAX_OBJECT },
    (_req, body, done) => done(null, body),
  );
  // Persist the shutdown reason before the WebSocket plugin closes clients.
  // Socket close handlers would otherwise attribute it to the browser.
  app.addHook("preClose", async () => terminals.close());
  await app.register(websocket, {
    options: { maxPayload: MAX_FRAME, perMessageDeflate: false },
  });
  function bearer(req: FastifyRequest) {
    const authorization = req.headers.authorization;
    if (
      typeof authorization !== "string" ||
      !/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization)
    )
      fail(401, "AUTH_REQUIRED");
    return hash(authorization.slice(7));
  }
  function sessionUser(req: FastifyRequest): User {
    const tokenUser = apiTokens.user(req);
    if (tokenUser) return tokenUser;
    const row = db
      .prepare(
        "SELECT u.* FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.enabled=1",
      )
      .get(bearer(req), Date.now());
    if (!row) fail(401, "SESSION_INVALID");
    return store.user(row);
  }
  function userAuth(req: FastifyRequest): User {
    const user = sessionUser(req);
    if (user.must_change_password) fail(403, "PASSWORD_CHANGE_REQUIRED");
    return user;
  }
  function deviceAuth(req: FastifyRequest): {
    id: string;
    expires_at: number;
    token_hash: string;
  } {
    const th = bearer(req);
    const row = db
      .prepare(
        "SELECT d.id,t.expires_at FROM device_tokens t JOIN devices d ON d.id=t.device_id WHERE t.token_hash=? AND t.expires_at>? AND d.revoked_at IS NULL AND (d.connection_kind='agent' OR d.agent_pending_public_key IS NOT NULL) AND t.scope=?",
      )
      .get(th, Date.now(), "agent-control-output") as any;
    if (!row) fail(401, "DEVICE_AUTH_INVALID");
    return { ...row, token_hash: th };
  }
  function inScope(user: User, deviceId: string) {
    return (
      user.role === "admin" ||
      user.device_scope === "*" ||
      user.device_scope.includes(deviceId)
    );
  }
  function requireScope(user: User, deviceId: string) {
    if (!inScope(user, deviceId)) fail(403, "DEVICE_SCOPE_DENIED");
  }
  function admin(req: FastifyRequest): User {
    const user = userAuth(req);
    if (user.role !== "admin") fail(403, "ADMIN_REQUIRED");
    return user;
  }
  if (config.deploymentControl) {
    const control = config.deploymentControl;
    app.get("/api/v1/settings/deployment", async (req) => {
      admin(req);
      return control.snapshot();
    });
    app.put("/api/v1/settings/deployment", async (req, reply) => {
      const result = control.prepare(req.body, admin(req).id);
      if (tls && result.settings.web_protocol === "http")
        reply.header("strict-transport-security", "max-age=0");
      reply.raw.once("finish", () => control.apply());
      return result;
    });
    app.post("/api/v1/settings/deployment/confirm", async (req) =>
      control.confirm(req.body, admin(req).id),
    );
  }
  function operator(req: FastifyRequest): User {
    const user = userAuth(req);
    if (!hasPermission(user, "tasks.execute")) fail(403, "EXEC_ROLE_REQUIRED");
    return user;
  }
  function permitted(req: FastifyRequest, permission: Permission): User {
    const user = userAuth(req);
    if (!hasPermission(user, permission)) fail(403, "PERMISSION_DENIED");
    return user;
  }
  function availableStorage() {
    if (
      Number(statfsSync(config.dataDir).bavail) *
        Number(statfsSync(config.dataDir).bsize) <
      64 * 1024 * 1024
    )
      fail(507, "AUDIT_STORAGE_LOW");
  }
  apiTokens.register(app, {
    userAuth,
    availableStorage,
    rate,
    changed: () => {
      terminals.tick();
      forwarding.tick();
      tcpMappings.tick();
    },
  });
  function syncDir(path: string) {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  function requireDevice(id: string) {
    const row = db.prepare("SELECT * FROM devices WHERE id=?").get(id) as any;
    if (!row) fail(404, "DEVICE_NOT_FOUND");
    return row;
  }
  const validConnection = db.prepare(
    "SELECT 1 FROM device_tokens t JOIN devices d ON d.id=t.device_id WHERE t.token_hash=? AND t.expires_at>? AND d.revoked_at IS NULL",
  );
  function live(c: Connection) {
    const row = validConnection.get(c.tokenHash, Date.now());
    return (
      !!row &&
      connections.get(c.deviceId) === c &&
      c.socket.readyState === WebSocket.OPEN
    );
  }
  function send(c: Connection, type: string, body: unknown) {
    if (!live(c)) return false;
    const msg = JSON.stringify({ v: 1, type, body });
    if (
      Buffer.byteLength(msg) > MAX_FRAME ||
      c.socket.bufferedAmount > 262144
    ) {
      store.activity.backpressure++;
      c.socket.close(1013, "Bounded send queue exceeded");
      return false;
    }
    c.socket.send(msg);
    store.activity.agent_frames_out++;
    store.activity.agent_bytes_out += Buffer.byteLength(msg);
    return true;
  }
  const dispatchUnconfirmed = "TASK_DISPATCH_UNCONFIRMED";
  function finishUndeliveredTask(
    row: {
      id: string;
      actor_id: string;
      device_id: string;
      script_id: string | null;
      dispatch_state: string;
    },
    reason: string,
  ) {
    const attempted = row.dispatch_state === "attempted";
    const result = {
      status: attempted ? "UNKNOWN" : "EXPIRED",
      reason: attempted ? dispatchUnconfirmed : reason,
      exit_code: null,
      started_at: null,
      finished_at: Date.now(),
      audit_complete: !attempted,
      cleanup: attempted ? "unconfirmed" : "not_started",
      stdout: null,
      stderr: null,
    };
    store.transaction(() => {
      db.prepare(
        "UPDATE tasks SET status=?,result_json=?,updated_at=?,dispatch_state=? WHERE id=?",
      ).run(
        result.status,
        canonical(result),
        result.finished_at,
        attempted ? "expired_unconfirmed" : "pending",
        row.id,
      );
      store.audit(
        row.script_id ? "script.finished" : "task.dispatch_expired",
        row.actor_id,
        row.device_id,
        row.id,
        { payload: result },
      );
    });
  }
  function dispatch(id: string, all = false) {
    const c = connections.get(id);
    if (!c?.ready || !live(c) || !networkRoutes.allowed(id)) return;
    const rows = db
      .prepare(
        `SELECT t.*,s.script_id,s.revision AS script_revision FROM tasks t LEFT JOIN device_script_tasks s ON s.task_id=t.id
         WHERE t.device_id=? AND (s.backend IS NULL OR s.backend='agent') AND t.status NOT IN ('SUCCEEDED','FAILED','TIMED_OUT','CANCELLED','EXPIRED','UNKNOWN')
         ORDER BY t.created_at,t.id`,
      )
      .all(id) as any[];
    for (const row of rows) {
      // Online process assignments have their own connection-bound deadline.
      if (JSON.parse(row.task_json).action !== "exec") continue;
      const task = JSON.parse(row.task_json) as Task;
      const timeoutSupported =
        c.extendedScriptTimeout || !needsExtendedTimeout(task.timeout_ms);
      if (row.status === "QUEUED" && row.script_id) {
        try {
          scriptActor(row.actor_id, {
            id: row.script_id,
            revision: row.script_revision,
            device_id: id,
          });
          if (!timeoutSupported) fail(409, "SCRIPT_AGENT_TIMEOUT_UNSUPPORTED");
          if (task.interactive && !c.scriptLines)
            fail(409, "SCRIPT_AGENT_UPDATE_REQUIRED");
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          finishUndeliveredTask(row, error.code);
          continue;
        }
      }
      const waiting = row.status === "QUEUED" || row.status === "SENT";
      const assign =
        (all || row.status === "QUEUED" || row.status === "SENT") &&
        (!task.interactive || c.scriptLines) &&
        timeoutSupported;
      let withinDeadline = Date.now() < task.expires_at;
      if (withinDeadline && assign && row.dispatch_state === "pending") {
        // Persist possible delivery before handing an assignment to the socket.
        db.prepare(
          "UPDATE tasks SET dispatch_state='attempted' WHERE id=?",
        ).run(row.id);
        withinDeadline = Date.now() < task.expires_at;
      }
      if (!withinDeadline) {
        if (waiting) finishUndeliveredTask(row, "TTL_EXPIRED_BEFORE_START");
      } else if (assign) {
        if (send(c, "task.assign", task) && row.status === "QUEUED")
          db.prepare(
            "UPDATE tasks SET status='SENT',updated_at=? WHERE id=? AND status='QUEUED'",
          ).run(Date.now(), row.id);
      }
      if (row.cancel_requested) send(c, "task.cancel", { task_id: row.id });
    }
  }
  const caSync = agentCASync(store, (id) => {
    const c = connections.get(id);
    return c?.ready && live(c)
      ? { supported: c.trust, send: (type, body) => send(c, type, body) }
      : undefined;
  });
  const certificates = !tls
    ? undefined
    : new CertificateManager({
        store,
        config: config.acme,
        tlsAlpn: acmeTls,
        tlsPort: () => {
          const address =
            web && !agentEnabled ? web.address() : app.server.address();
          return address && typeof address !== "string" ? address.port : null;
        },
        privateAvailable: !!config.webDist,
        privateLeafLifetimeMs: config.certificateTest?.privateLeafLifetimeMs,
        agentsReady: agentEnabled ? caSync.allReady : () => true,
        initial: managed,
        retired,
        fallback: () => readPem(config.tlsCert!),
        warn: (message) => app.log.warn(message),
        activate: (bundle) => {
          const next = identity(bundle.cert, bundle.key);
          tlsTargets.setSecureContext({
            cert: bundle.cert,
            key: bundle.key,
            minVersion: "TLSv1.2",
          });
          if (activeDomain && activeDomain !== bundle.domain)
            retiredIdentity = activeIdentity;
          activeIdentity = next;
          activeDomain = bundle.domain;
          tlsWatcher?.close();
          tlsWatcher = undefined;
        },
      });
  if (certificates) {
    registerCertificates(app, certificates, admin);
    registerAgentCASync(app, certificates, caSync, admin);
  }
  const settings = registerSettings(app, {
    store,
    admin,
    initialServerUrl: config.agentInstall?.publicUrl,
    agentPort: config.separateListeners ? config.agentPublicPort : undefined,
    networkManaged: (id) => !!networkRoutes.current(id).policy,
    agent: (id) => {
      const c = connections.get(id);
      return c?.ready && live(c)
        ? { supported: c.address, send: (type, body) => send(c, type, body) }
        : undefined;
    },
  });
  const legacyArtifact = legacyArtifacts(config.agentInstall?.distDir);
  const releases = registerAgentReleases(app, {
    store,
    admin,
    distDir: config.agentInstall?.distDir,
    artifact: legacyArtifact,
  });
  const releaseSync = registerAgentReleaseSync(app, {
    admin,
    rate,
    releases,
    // Existing tests also construct production-shaped configurations. No test
    // process may fall back to the public network for package discovery.
    fetcher:
      agentEnabled && config.agentReleaseAutoSync === true
        ? (config.agentReleaseFetcher ??
          (config.testMode || process.env.NODE_TEST_CONTEXT
            ? undefined
            : fetch))
        : undefined,
  });
  app.addHook("preClose", async () => releaseSync.close());
  const installations = registerAgentInstall(app, {
    releases,
    checkReleases: releaseSync.onDemand,
    artifact: legacyArtifact,
    store,
    config,
    admin,
    rate,
    serverUrl: () => settings.current().platform_server_url,
    ca: (url, fallback) => certificates?.agentCA(url, fallback) ?? fallback,
    online: (id) => !!connections.get(id)?.ready && live(connections.get(id)!),
  });
  const upgrades = registerAgentUpgrades(app, {
    store,
    admin,
    deviceAuth,
    releases,
    agent: (id) => {
      const c = connections.get(id);
      return c?.ready && live(c)
        ? { info: c.upgrade, send: (type, body) => send(c, type, body) }
        : undefined;
    },
  });
  const networkRoutes = registerNetworkRoutes(app, {
    agentEnabled,
    platformUrl: () => settings.current().platform_server_url,
    store,
    admin,
    reader: (req) => permitted(req, "devices.read"),
    requireScope,
    requireDevice,
    agent(id) {
      const c = connections.get(id);
      return c?.ready &&
        live(c) &&
        Date.now() - c.lastHeartbeat <= heartbeatTimeout
        ? {
            supported: c.route,
            connectionId: c.healthSession,
            send: (type, body) => send(c, type, body),
          }
        : undefined;
    },
  });
  const terminalPrivilege = registerTerminalPrivilege(app, {
    store,
    rate,
    admin,
    requireDevice,
    availableStorage,
    agent(id) {
      const c = connections.get(id);
      return c?.ready &&
        live(c) &&
        Date.now() - c.lastHeartbeat <= heartbeatTimeout
        ? {
            supported: c.terminalConfig,
            reported: c.terminalConfigReported,
            send: (type, body) => send(c, type, body),
          }
        : undefined;
    },
  });
  const secrets = new Credentials(
    store.dataDir,
    !!db
      .prepare(
        "SELECT 1 FROM device_connections UNION ALL SELECT 1 FROM docker_registries UNION ALL SELECT 1 FROM docker_stack_revisions WHERE env_enc IS NOT NULL UNION ALL SELECT 1 FROM user_totp UNION ALL SELECT 1 FROM dns_providers UNION ALL SELECT 1 FROM managed_certificates LIMIT 1",
      )
      .get(),
  );
  const deviceConnections = registerDeviceConnections(app, {
    secrets,
    routes: networkRoutes,
    store,
    admin,
    requireDevice,
    availableStorage,
    rate,
  });
  const sshMetrics = new SshMetrics();
  const metricHistory = new MetricHistory(store.dataDir);
  const alerts = new AlertStore(store);
  const upgradeOrMove = (id: string) =>
    !!upgrades.active(id) ||
    !!db
      .prepare(
        "SELECT 1 FROM agent_address_sync WHERE device_id=? AND status IN ('checking','pending') AND updated_at>?",
      )
      .get(id, Date.now() - 120000);
  const sources = new AlertSources(
    alerts,
    (id) => {
      const c = connections.get(id);
      if (
        !c?.ready ||
        c.socket.readyState !== WebSocket.OPEN ||
        Date.now() - c.lastHeartbeat > heartbeatTimeout ||
        c.expiresAt <= Date.now()
      )
        return;
      return {
        session: c.healthSession,
        metrics: !!c.metrics && networkRoutes.allowed(id),
        at: c.metrics?.view(Date.now()).checked_at ?? undefined,
        services: !!c.services?.watch,
        mounts: !!c.mounts,
        interfaces: !!c.resources,
        health: c.health,
        probes: c.networkProbes,
        stats: !!c.netDetails,
      };
    },
    upgradeOrMove,
  );
  registerAlertApi(app, sources, {
    rate,
    storage: availableStorage,
    access(req) {
      apiTokens.revalidate(req);
      return permitted(req, "alerts.read");
    },
  });
  const disks = registerDeviceDisks(app, {
    store,
    observed: (...args) => alerts.guard(() => sources.mounts(...args)),
    history: metricHistory,
    rate,
    reader: (req) => permitted(req, "devices.read"),
    admin,
    requireScope,
    requireDevice,
    agent(id) {
      const c = connections.get(id);
      return c?.ready &&
        c.disk &&
        live(c) &&
        Date.now() - c.lastHeartbeat <= heartbeatTimeout &&
        networkRoutes.allowed(id)
        ? {
            connectionId: c.healthSession,
            mounts: c.mounts,
            send: (type, body) => send(c, type, body),
          }
        : undefined;
    },
    ssh(id) {
      if (deviceConnections.canSsh(id))
        return deviceConnections.readSnapshot(id, "disk");
      const c = connections.get(id);
      fail(
        409,
        c?.ready && !c.disk ? "DISK_AGENT_UPDATE_REQUIRED" : "DEVICE_OFFLINE",
      );
    },
  });
  const networkProbes = registerNetworkProbes(app, {
    store,
    changed: (id) => sources.changed(id, ["probes", "partial"]),
    userAuth: (req) => permitted(req, "devices.read"),
    operator: (req) => permitted(req, "network.manage"),
    requireScope,
    requireDevice,
    availableStorage,
    rate,
    agent(id) {
      const c = connections.get(id);
      if (
        !c?.ready ||
        !live(c) ||
        Date.now() - c.lastHeartbeat > heartbeatTimeout
      )
        return undefined;
      return {
        supported: c.networkProbes,
        connectionId: c.healthSession,
        send: (type, body) => send(c, type, body),
      };
    },
  });
  const network = registerAgentNetwork(app, {
    store,
    userAuth: (req) => permitted(req, "devices.read"),
    requireScope,
    requireDevice(id) {
      const row = requireDevice(id),
        c = connections.get(id);
      return c?.ready ? { ...row, last_seen: c.lastHeartbeat } : row;
    },
    online: (id) => {
      const c = connections.get(id);
      return (
        !!c?.ready &&
        live(c) &&
        Date.now() - c.lastHeartbeat <= heartbeatTimeout
      );
    },
    supported: (id) => !!connections.get(id)?.network,
  });
  const health = registerHealth(app, {
    store,
    changed: (id) => sources.changed(id, ["health"]),
    userAuth: (req) => permitted(req, "devices.read"),
    operator: (req) => permitted(req, "health.manage"),
    requireScope,
    requireDevice,
    availableStorage,
    rate,
    agent(id) {
      const c = connections.get(id);
      if (
        !c?.ready ||
        !live(c) ||
        Date.now() - c.lastHeartbeat > heartbeatTimeout
      )
        return undefined;
      return {
        supported: c.health,
        connectionId: c.healthSession,
        send: (type, body) => send(c, type, body),
      };
    },
  });
  const serviceMonitor = new ServiceMonitor(
    alerts,
    (id) => {
      const c = connections.get(id);
      return c?.ready &&
        c.services?.watch &&
        live(c) &&
        networkRoutes.allowed(id) &&
        Date.now() - c.lastHeartbeat <= heartbeatTimeout
        ? c.services
        : undefined;
    },
    (id) =>
      new Map(
        health
          .snapshot(id)
          .checks.flatMap((c) =>
            c.enabled && c.probe.kind === "systemd"
              ? [[c.probe.unit, c.id] as const]
              : [],
          ),
      ),
  );
  const connectionAuthorizations = registerConnectionAuthorizations(app, {
    store,
    admin,
    reader: (req) => permitted(req, "terminal.connect"),
    requireScope,
    requireDevice,
  });
  connectionLimits.register(app, admin, availableStorage);
  function credentialUser(tokenHash: string) {
    const row = db
      .prepare(
        "SELECT u.* FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.enabled=1",
      )
      .get(tokenHash, Date.now());
    return row ? store.user(row) : apiTokens.resolve(tokenHash);
  }
  const terminals = registerTerminals(app, {
    limits: connectionLimits,
    authorization: connectionAuthorizations,
    credentialUser,
    connections: deviceConnections,
    route: (id, backend) => networkRoutes.snapshot(id)[backend],
    store,
    operator: (req) => permitted(req, "terminal.connect"),
    userAuth,
    requireScope,
    inScope,
    availableStorage,
    requireConnect: () => {
      if (config.deploymentControl?.terminalsBlocked())
        fail(503, "DEPLOYMENT_APPLYING");
    },
    requireAvailable: (id) => {
      if (upgrades.active(id)) fail(409, "AGENT_UPGRADE_IN_PROGRESS");
    },
    rate,
    get consoleOrigin() {
      return config.consoleOrigin;
    },
    // Each ingress validates its own scheme; HTTP management uses WS, Agent uses WSS.
    consoleProtocol: web ? undefined : tls ? "https" : "http",
    agent(id) {
      const c = connections.get(id);
      if (
        !c?.ready ||
        !live(c) ||
        Date.now() - c.lastHeartbeat > heartbeatTimeout
      )
        return undefined;
      return {
        terminal: terminalReady(c) && networkRoutes.allowed(id),
        resumeId: c.terminalResumeId,
        configurableDuration: c.configurableTerminalDuration,
        sudo: c.sudo,
        sudoNopasswd: c.sudoNopasswd,
        sudoCommands: c.sudoCommands,
        policy: c.terminalPolicy,
        sudoEnabled:
          terminalPrivilege.effective(id) ??
          (c.terminalConfig ? false : undefined),
        send: (type, body) => send(c, type, body),
      };
    },
  });
  function challengeProof(body: Record<string, any>, purpose: string) {
    version(body);
    keys(
      body,
      purpose === "enroll"
        ? ["v", "challenge_id", "signature", "name"]
        : ["v", "challenge_id", "signature"],
    );
    const id = str(body.challenge_id, 1, 128);
    const signature = base64(body.signature, 64);
    const row = db
      .prepare("SELECT * FROM challenges WHERE id=?")
      .get(id) as any;
    if (
      !row ||
      row.purpose !== purpose ||
      row.used ||
      row.failures >= 5 ||
      row.expires_at <= Date.now()
    )
      fail(401, "CHALLENGE_INVALID");
    const pub = createPublicKey({
      key: Buffer.concat([
        PUBKEY_PREFIX,
        Buffer.from(row.public_key, "base64"),
      ]),
      format: "der",
      type: "spki",
    });
    if (
      !verify(
        null,
        Buffer.from(row.signing_payload, "base64"),
        pub,
        Buffer.from(signature, "base64"),
      )
    ) {
      db.prepare("UPDATE challenges SET failures=failures+1 WHERE id=?").run(
        id,
      );
      fail(401, "PROOF_INVALID");
    }
    return row;
  }
  registerAccessAuthorizations(app, {
    store,
    admin,
    authorization: connectionAuthorizations,
    changed: accessChanged,
    availableStorage,
  });
  function accessChanged() {
    terminals.tick();
    forwarding.tick();
    tcpMappings.permissionsChanged();
  }
  registerAccessControl(app, {
    store,
    admin,
    passwordAuth: sessionUser,
    availableStorage,
    rate,
    changed: accessChanged,
  });
  app.get("/api/v1/settings/platform-status", async (req, reply) => {
    const viewer = admin(req);
    if (viewer.api_token_id) fail(403, "INTERACTIVE_LOGIN_REQUIRED");
    rate.check("platform-status:" + viewer.id, 30);
    const q = object(req.query);
    keys(q, ["minutes"]);
    if (
      q.minutes !== undefined &&
      !["1", "5", "60", "1440"].includes(q.minutes)
    )
      fail(400, "INVALID_WINDOW");
    const minutes = Number(q.minutes ?? 60);
    const stats = await monitor.read(minutes);
    admin(req);
    reply.header("Cache-Control", "no-store");
    const now = Date.now();
    let online = 0;
    for (const c of connections.values())
      if (
        c.ready &&
        c.socket.readyState === WebSocket.OPEN &&
        c.expiresAt > now &&
        now - c.lastHeartbeat <= heartbeatTimeout
      )
        online++;
    const devices = db
      .prepare(
        "SELECT COUNT(*) total,COUNT(*) FILTER(WHERE connection_kind='ssh') ssh FROM devices WHERE revoked_at IS NULL",
      )
      .get();
    const tasks = db
      .prepare(
        "SELECT COUNT(*) FILTER(WHERE status='QUEUED') queued,COUNT(*) FILTER(WHERE status='UNKNOWN') unknown FROM tasks WHERE status IN ('QUEUED','SENT','ACCEPTED','RUNNING','UNKNOWN')",
      )
      .get();
    const incidents = db
      .prepare("SELECT COUNT(*) active FROM alerts WHERE closed_at IS NULL")
      .get();
    return {
      v: 1,
      ...stats,
      devices: { ...devices, online, connections: connections.size },
      tasks,
      terminals: terminals.activeCount(),
      history: metricHistory.status,
      alerts: {
        ...incidents,
        rules: alerts.rules.length,
        degraded: alerts.degraded,
      },
    };
  });
  app.get("/healthz", async () => ({
    v: 1,
    ok: true,
    server_instance: store.instance,
  }));
  async function passwordUser(username: string, password: string, ip: string) {
    str(username, 1, 128);
    str(password, 1, 1024);
    rate.check("login-ip:" + ip, 20);
    rate.check("login-user:" + hash(username), 10);
    // Only requests eligible for password verification consume shared capacity.
    rate.check("login-global", 100);
    const row = db
      .prepare("SELECT * FROM users WHERE username=?")
      .get(username) as any;
    const valid = await passwordVerifyAsync(
      password,
      row?.password_hash ?? dummyPassword,
    );
    // A reset/disable/rename may complete while scrypt runs; never authenticate a stale identity.
    const fresh = row
      ? (db.prepare("SELECT * FROM users WHERE id=?").get(row.id) as any)
      : undefined;
    if (
      !row ||
      !valid ||
      !fresh?.enabled ||
      fresh.username !== username ||
      fresh.auth_revision !== row.auth_revision ||
      fresh.password_hash !== row.password_hash
    ) {
      store.audit("user.login_failed", null, null, null, {
        username_hash: hash(username),
      });
      fail(401, "INVALID_CREDENTIALS");
    }
    return {
      user: store.user(fresh),
      authRevision: fresh.auth_revision as number,
    };
  }
  function issueSession(user: User, method?: string) {
    const accessToken = token();
    db.prepare(
      "INSERT INTO user_sessions(token_hash,user_id,expires_at) VALUES(?,?,?)",
    ).run(hash(accessToken), user.id, Date.now() + sessionTtl);
    store.audit("user.login", user.id, null, null, method ? { method } : {});
    return accessToken;
  }
  function loginSession(user: User) {
    return store.transaction(() => issueSession(user));
  }
  const totp = registerTotp(app, {
    store,
    secrets,
    rate,
    userAuth,
    bearer,
    availableStorage,
    changed: accessChanged,
    issueSession,
  });
  registerServerUpgrade(app, {
    store,
    admin,
    rate,
    availableStorage,
    confirmTotp: totp.confirmTotp,
    webUpgradeEnabled: config.webUpgradeEnabled,
    releaseFetcher: config.releaseFetcher,
  });
  app.post("/api/v1/login", async (req) => {
    const b = object(req.body);
    keys(b, ["username", "password"]);
    const { user, authRevision } = await passwordUser(
      b.username,
      b.password,
      req.ip,
    );
    if (user.totp_enabled) return totp.begin(user, authRevision);
    return { access_token: loginSession(user), user };
  });
  app.post("/api/v1/logout", async (req) => {
    const user = sessionUser(req),
      sessionHash = bearer(req),
      b = object(req.body);
    keys(b, ["v"]);
    version(b);
    store.transaction(() => {
      db.prepare("DELETE FROM user_sessions WHERE token_hash=?").run(
        sessionHash,
      );
      store.audit("user.logout", user.id, null, null);
    });
    terminals.revokeUserSession(sessionHash);
    return { v: 1, ok: true };
  });
  function sshUser(login: SshLogin) {
    const row = db
      .prepare(
        "SELECT u.* FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.user_id=? AND s.expires_at>? AND u.enabled=1",
      )
      .get(login.sessionHash, login.user.id, Date.now());
    if (!row) fail(401, "SESSION_INVALID");
    const user = store.user(row);
    if (user.must_change_password) fail(403, "PASSWORD_CHANGE_REQUIRED");
    if (!hasPermission(user, "terminal.connect"))
      fail(403, "EXEC_ROLE_REQUIRED");
    if (
      login.deviceId &&
      (requireDevice(login.deviceId).revoked_at ||
        !inScope(user, login.deviceId))
    )
      fail(403, "SSH_TARGET_DENIED");
    return user;
  }
  function forwardingRoute(user: User, id: string): ForwardRoute {
    if (requireDevice(id).revoked_at || !inScope(user, id))
      fail(403, "SSH_TARGET_DENIED");
    if (config.deploymentControl?.terminalsBlocked())
      fail(503, "DEPLOYMENT_APPLYING");
    deviceForwarding.requireAllowed(id);
    if (upgrades.active(id)) fail(409, "AGENT_UPGRADE_IN_PROGRESS");
    const c = connections.get(id);
    const agent =
      deviceConnections.kind(id) === "agent" &&
      c?.ready &&
      c.tcpForward &&
      live(c) &&
      Date.now() - c.lastHeartbeat <= heartbeatTimeout &&
      networkRoutes.allowed(id);
    const backend = agent ? "agent" : "ssh";
    connectionAuthorizations.requireDefault(user, id, backend);
    if (agent)
      return {
        backend,
        revision: String(networkRoutes.current(id).revision),
        agent: {
          id: c.healthSession,
          pacer: c.forwardPacer,
          send: (type, body) => send(c, type, body),
        },
      };
    if (!deviceConnections.canSsh(id))
      fail(
        409,
        c?.ready ? "FORWARD_NOT_SUPPORTED_UPDATE_AGENT" : "DEVICE_OFFLINE",
      );
    return { backend, revision: deviceConnections.forwardRevision(id) };
  }
  const forwarding = createSshForwarding({
    store,
    authorize(login) {
      if ("mapping" in login) {
        const { mapping, user } = tcpMappings.authorize(
          login.mapping.id,
          login.mapping.revision,
          login.mapping.source,
        );
        if (mapping.device_id !== login.deviceId || user.id !== login.user.id)
          fail(403, "MAPPING_IDENTITY_CHANGED");
        return forwardingRoute(user, mapping.device_id);
      }
      return forwardingRoute(sshUser(login), login.deviceId!);
    },
    openSsh: (id, host, port, signal) =>
      deviceConnections.forward(id, host, port, signal),
  });
  const tcpMappings = new TcpMappings({
    store,
    admin,
    availableStorage,
    permission(mapping) {
      if (config.deploymentControl?.terminalsBlocked())
        fail(503, "DEPLOYMENT_APPLYING");
      const row = db
        .prepare("SELECT * FROM users WHERE id=? AND enabled=1")
        .get(mapping.owner_id);
      if (!row) fail(403, "MAPPING_OWNER_DISABLED");
      const user = store.user(row);
      if (user.role !== "admin" || user.must_change_password)
        fail(403, "MAPPING_OWNER_DENIED");
      if (requireDevice(mapping.device_id).revoked_at)
        fail(403, "DEVICE_REVOKED");
      deviceForwarding.requireAllowed(mapping.device_id);
      connectionAuthorizations.requireDefault(
        user,
        mapping.device_id,
        deviceConnections.kind(mapping.device_id),
      );
      return user;
    },
    forward: (login, host, port, socket, signal) =>
      forwarding.open(login, host, port, () => socket, signal),
  });
  tcpMappings.register(app);
  deviceForwarding.register(app, admin, availableStorage, () => {
    forwarding.tick();
    tcpMappings.permissionsChanged();
  });
  let ssh: ReturnType<typeof createSshGateway> | undefined;
  const prepareSsh = () =>
    config.ssh
      ? createSshGateway(config.dataDir, config.ssh, {
          terminals,
          forwarding,
          limits: () => connectionLimits.current(),
          reserve(login) {
            try {
              connectionLimits.acquire(
                "ssh:" + login.sessionHash,
                login.user.id,
              );
            } catch (error) {
              store.audit("authorization.denied", login.user.id, null, null, {
                reason: "USER_CONNECTION_LIMIT",
                method: "SSH",
                route: "ssh",
              });
              throw error;
            }
          },
          async authenticate(username, password, target, ip) {
            if (config.deploymentControl?.terminalsBlocked())
              fail(503, "DEPLOYMENT_APPLYING");
            const { user } = await passwordUser(username, password, ip);
            if (user.totp_enabled) {
              store.audit("authorization.denied", user.id, null, null, {
                reason: "MFA_REQUIRED",
                method: "SSH",
                route: "ssh",
              });
              fail(403, "MFA_REQUIRED");
            }
            if (user.must_change_password) {
              store.audit("authorization.denied", user.id, null, null, {
                reason: "PASSWORD_CHANGE_REQUIRED",
                method: "SSH",
                route: "ssh",
              });
              fail(403, "PASSWORD_CHANGE_REQUIRED");
            }
            if (!hasPermission(user, "terminal.connect")) {
              store.audit("authorization.denied", user.id, null, null, {
                reason: "SSH_TARGET_DENIED",
                method: "SSH",
                route: "ssh",
              });
              fail(403, "SSH_TARGET_DENIED");
            }
            if (target === undefined)
              return { user, sessionHash: hash(loginSession(user)) };
            str(target, 1, 128);
            // Prefer stable device IDs; a name is accepted only if globally unique.
            const exact = db
              .prepare("SELECT id,revoked_at FROM devices WHERE id=?")
              .get(target) as any;
            const matches = exact
              ? [exact]
              : (db
                  .prepare(
                    "SELECT id,revoked_at FROM devices WHERE name=? LIMIT 2",
                  )
                  .all(target) as any[]);
            const device = matches.length === 1 ? matches[0] : undefined;
            if (
              !device ||
              device.revoked_at ||
              !inScope(user, device.id) ||
              !hasPermission(user, "terminal.connect")
            ) {
              store.audit(
                "authorization.denied",
                user.id,
                device?.id ?? null,
                null,
                { reason: "SSH_TARGET_DENIED", method: "SSH", route: "ssh" },
              );
              fail(403, "SSH_TARGET_DENIED");
            }
            return {
              user,
              deviceId: device.id,
              sessionHash: hash(loginSession(user)),
            };
          },
          currentUser: sshUser,
          devices(login, page) {
            rate.check("ssh-menu:" + login.sessionHash, 120);
            const user = sshUser(login);
            integer(page, 0, 1000000);
            const rows = db
              .prepare(
                "SELECT id,name,connection_kind FROM devices WHERE revoked_at IS NULL AND (? OR id IN (SELECT value FROM json_each(?))) ORDER BY name,id LIMIT ? OFFSET ?",
              )
              .all(
                Number(user.role === "admin" || user.device_scope === "*"),
                JSON.stringify(
                  user.device_scope === "*" ? [] : user.device_scope,
                ),
                SSH_MENU_PAGE_SIZE + 1,
                page * SSH_MENU_PAGE_SIZE,
              ) as { id: string; name: string; connection_kind: string }[];
            return {
              hasMore: rows.length > SSH_MENU_PAGE_SIZE,
              devices: rows.slice(0, SSH_MENU_PAGE_SIZE).map((device) => {
                const backend = terminals.backend(device.id);
                const c = connections.get(device.id);
                const online =
                  c?.ready &&
                  live(c) &&
                  Date.now() - c.lastHeartbeat <= heartbeatTimeout;
                return {
                  ...device,
                  status:
                    backend === "ssh"
                      ? device.connection_kind === "agent"
                        ? "ssh_fallback"
                        : "ssh"
                      : backend === "agent"
                        ? "online"
                        : online
                          ? "unsupported"
                          : "offline",
                };
              }),
            };
          },
          release(sessionHash) {
            connectionLimits.release("ssh:" + sessionHash);
            db.prepare("DELETE FROM user_sessions WHERE token_hash=?").run(
              sessionHash,
            );
          },
        })
      : undefined;
  app.get("/api/v1/ssh", async (req) => {
    userAuth(req);
    return {
      v: 1,
      ...(ssh?.info() ?? {
        enabled: false,
        host: null,
        port: null,
        fingerprint: null,
      }),
    };
  });
  app.get("/api/v1/me", async (req) => ({
    v: 1,
    ...sessionUser(req),
    runtime: {
      device_access: deviceAccess,
      web_enabled: webEnabled,
      web_protocol: web ? webProtocol : tls ? "https" : "http",
    },
  }));
  app.post("/api/v1/enrollment-tokens", async (req) => {
    const user = admin(req);
    const b = object(req.body);
    version(b);
    keys(b, ["v", "name", "ttl_seconds"]);
    const name = b.name === undefined ? null : str(b.name, 1, 128);
    const expires =
      Date.now() + 1000 * integer(b.ttl_seconds ?? 3600, 60, 86400);
    const enrollmentToken = token();
    store.transaction(() => {
      db.prepare(
        "INSERT INTO enrollment_tokens(token_hash,expires_at,created_by,name) VALUES(?,?,?,?)",
      ).run(hash(enrollmentToken), expires, user.id, name);
      store.audit("enrollment.created", user.id, null, null, {
        expires_at: expires,
        name,
      });
    });
    return { v: 1, enrollment_token: enrollmentToken, expires_at: expires };
  });
  app.post("/api/agent/challenge", async (req) => {
    // Split authentication bursts into half-minute cohorts. Renewals occur
    // roughly 270 s after issuance. Keep the independent minute limits below.
    if ((req.body as { purpose?: unknown } | null)?.purpose === "auth")
      rate.check("auth-burst:" + req.ip, 60, 30000, 530);
    rate.check("challenge-global", 1000);
    rate.check("challenge-ip:" + req.ip, 120);
    const b = object(req.body);
    version(b);
    keys(b, ["v", "purpose", "public_key", "enrollment_token", "device_id"]);
    if (b.purpose !== "enroll" && b.purpose !== "auth")
      fail(400, "INVALID_PURPOSE");
    const publicKey = base64(b.public_key, 32);
    rate.check("challenge-key:" + hash(publicKey), 20);
    let deviceId: string | null = null;
    let enrollmentHash: string | null = null;
    if (b.purpose === "enroll") {
      if (b.device_id !== undefined) fail(400, "ENROLL_DEVICE_NOT_ALLOWED");
      enrollmentHash = hash(str(b.enrollment_token, 43, 43));
      const e = db
        .prepare(
          "SELECT * FROM enrollment_tokens WHERE token_hash=? AND expires_at>?",
        )
        .get(enrollmentHash, Date.now()) as any;
      if (!e) fail(401, "ENROLLMENT_INVALID");
      if (e.redeemed_device_id) {
        const d = requireDevice(e.redeemed_device_id);
        if (
          ![d.public_key, d.agent_pending_public_key].includes(publicKey) ||
          d.revoked_at !== null
        )
          fail(401, "ENROLLMENT_INVALID");
      }
    } else {
      if (b.enrollment_token !== undefined)
        fail(400, "AUTH_ENROLLMENT_NOT_ALLOWED");
      const d = db
        .prepare(
          "SELECT * FROM devices WHERE (public_key=? OR agent_pending_public_key=?) AND revoked_at IS NULL",
        )
        .get(publicKey, publicKey) as any;
      if (
        !d ||
        (b.device_id !== undefined && str(b.device_id, 1, 128) !== d.id)
      )
        fail(401, "DEVICE_AUTH_INVALID");
      deviceId = b.device_id === undefined ? null : d.id;
    }
    const id = randomUUID(),
      expires = Date.now() + 60000;
    const payload = [
      "fleet-v1",
      store.instance,
      b.purpose,
      id,
      randomBytes(32).toString("base64"),
      publicKey,
      deviceId ?? "",
      enrollmentHash ?? "",
      String(expires),
      "",
    ].join("\n");
    const encoded = Buffer.from(payload).toString("base64");
    db.prepare(
      "INSERT INTO challenges(id,purpose,public_key,device_id,enrollment_hash,signing_payload,expires_at) VALUES(?,?,?,?,?,?,?)",
    ).run(id, b.purpose, publicKey, deviceId, enrollmentHash, encoded, expires);
    return {
      v: 1,
      challenge_id: id,
      signing_payload: encoded,
      expires_at: expires,
    };
  });
  app.post("/api/agent/enroll", async (req) => {
    rate.check("proof-ip:" + req.ip, 120);
    const b = object(req.body);
    const c = challengeProof(b, "enroll");
    const name = str(b.name, 1, 128);
    return store.transaction(() => {
      const e = db
        .prepare(
          "SELECT * FROM enrollment_tokens WHERE token_hash=? AND expires_at>?",
        )
        .get(c.enrollment_hash, Date.now()) as any;
      if (!e) fail(401, "ENROLLMENT_INVALID");
      let device = installations.enrollTarget(e, c.public_key);
      if (!e.target_device_id) {
        if (
          db
            .prepare("SELECT 1 FROM devices WHERE agent_pending_public_key=?")
            .get(c.public_key)
        )
          fail(409, "AGENT_IDENTITY_ALREADY_BOUND");
        device = db
          .prepare("SELECT * FROM devices WHERE public_key=?")
          .get(c.public_key) as any;
      }
      if (
        e.redeemed_device_id &&
        (!device || e.redeemed_device_id !== device.id)
      )
        fail(401, "ENROLLMENT_REDEEMED");
      if (device?.revoked_at !== null && device) fail(401, "DEVICE_REVOKED");
      if (!device) {
        const id = randomUUID();
        db.prepare(
          "INSERT INTO devices(id,public_key,name,created_at) VALUES(?,?,?,?)",
        ).run(id, c.public_key, name, Date.now());
        device = { id };
      }
      installations.enrolled(e, device.id);
      db.prepare(
        "UPDATE enrollment_tokens SET redeemed_device_id=? WHERE token_hash=?",
      ).run(device.id, c.enrollment_hash);
      db.prepare("UPDATE challenges SET used=1 WHERE id=? AND used=0").run(
        c.id,
      );
      store.audit("device.enrolled", e.created_by, device.id, null, {
        recovered: !!e.redeemed_device_id,
      });
      return { v: 1, device_id: device.id };
    });
  });
  app.post("/api/agent/auth", async (req) => {
    rate.check("proof-ip:" + req.ip, 120);
    const c = challengeProof(object(req.body), "auth");
    return store.transaction(() => {
      const d = db
        .prepare(
          "SELECT * FROM devices WHERE (public_key=? OR agent_pending_public_key=?) AND revoked_at IS NULL",
        )
        .get(c.public_key, c.public_key) as any;
      if (!d || (c.device_id !== null && c.device_id !== d.id))
        fail(401, "DEVICE_AUTH_INVALID");
      db.prepare("UPDATE challenges SET used=1 WHERE id=? AND used=0").run(
        c.id,
      );
      const accessToken = token(),
        expires = Date.now() + deviceTtl;
      db.prepare(
        "INSERT INTO device_tokens(token_hash,device_id,scope,expires_at) VALUES(?,?,?,?)",
      ).run(hash(accessToken), d.id, "agent-control-output", expires);
      return {
        v: 1,
        device_id: d.id,
        access_token: accessToken,
        expires_at: expires,
      };
    });
  });
  function deviceViews(user: User, deviceId?: string, pageIds?: string[]) {
    // Apply visibility before loading related data; credentials never enter this projection.
    const rows = db
      .prepare(
        `SELECT d.id,d.name,d.connection_kind,d.last_seen,d.revoked_at,d.agent_version,
      c.config_json AS connection_config,c.revision AS connection_revision,c.last_checked_at,c.last_error,n.snapshot AS network_snapshot,
      disk.snapshot_json AS disk_snapshot,disk.checked_at AS disk_checked_at,disk.last_error AS disk_error,COALESCE(disk.interval_minutes/60.0,disk.interval_hours) AS disk_interval_hours,disk.risk_json AS disk_risk
      FROM devices d LEFT JOIN device_connections c ON c.device_id=d.id
      LEFT JOIN agent_network n ON n.device_id=d.id
      LEFT JOIN device_disks disk ON disk.device_id=d.id
      WHERE (? OR d.id IN (SELECT value FROM json_each(?))) ${deviceId === undefined ? "" : "AND d.id=?"} ${pageIds === undefined ? "" : "AND d.id IN (SELECT value FROM json_each(?))"} ORDER BY d.created_at,d.id`,
      )
      .all(
        Number(user.role === "admin" || user.device_scope === "*"),
        JSON.stringify(user.device_scope === "*" ? [] : user.device_scope),
        ...(deviceId === undefined ? [] : [deviceId]),
        ...(pageIds === undefined ? [] : [JSON.stringify(pageIds)]),
      ) as any[];
    const ids = rows.map((row) => row.id as string),
      encoded = JSON.stringify(ids);
    const groups = new Map<string, { id: string; name: string }[]>();
    for (const row of db
      .prepare(
        `SELECT m.device_id,g.id,g.name FROM device_group_members m
      JOIN device_groups g ON g.id=m.group_id WHERE m.device_id IN (SELECT value FROM json_each(?)) ORDER BY g.name,g.id`,
      )
      .all(encoded) as any[]) {
      const values = groups.get(row.device_id) ?? [];
      values.push({ id: row.id, name: row.name });
      groups.set(row.device_id, values);
    }
    const now = Date.now();
    const validTokens = new Set(
      (
        db
          .prepare(
            `SELECT t.token_hash FROM device_tokens t JOIN devices d ON d.id=t.device_id
      WHERE t.expires_at>? AND d.revoked_at IS NULL AND d.id IN (SELECT value FROM json_each(?))`,
          )
          .all(now, encoded) as any[]
      ).map((row) => row.token_hash),
    );
    const online = new Map<string, Connection>();
    for (const id of ids) {
      const c = connections.get(id);
      if (
        c?.ready &&
        c.socket.readyState === WebSocket.OPEN &&
        validTokens.has(c.tokenHash) &&
        now - c.lastHeartbeat <= heartbeatTimeout
      )
        online.set(id, c);
    }
    const routes = networkRoutes.snapshots(rows, (id) => {
      const c = online.get(id);
      return c
        ? {
            supported: c.route,
            connectionId: c.healthSession,
            send: (type, body) => send(c, type, body),
          }
        : undefined;
    });
    const summaries = health.summaries(ids, (id) => {
      const c = online.get(id);
      return c
        ? {
            supported: c.health,
            connectionId: c.healthSession,
            send: (type, body) => send(c, type, body),
          }
        : undefined;
    });
    const devices = rows.map((d) => {
      const route = routes.get(d.id)!;
      const agent = online.get(d.id);
      const host =
        d.revoked_at !== null || !hasPermission(user, "metrics.read")
          ? undefined
          : d.connection_kind === "ssh"
            ? sshMetrics.view(
                d.id,
                d.connection_revision + "/" + route.revision,
                now,
              )
            : !agent
              ? unavailable("agent", "offline")
              : !agent.metrics
                ? unavailable("agent", "unsupported")
                : !route.agent_applied
                  ? unavailable("agent", "waiting")
                  : agent.metrics.view(now);
      const hasSsh = !!(
        d.connection_config && JSON.parse(d.connection_config).host
      );
      const backend = d.revoked_at
        ? null
        : terminalBackend(
            d.connection_kind,
            terminalReady(agent) && route.agent_applied,
            hasSsh && sshRouteAvailable(route.policy),
          );
      return {
        id: d.id,
        name: d.name,
        ...(host ? { host, metric_storage: metricHistory.state } : {}),
        ...(host && d.disk_risk ? { mount_risk: JSON.parse(d.disk_risk) } : {}),
        disk_usage: d.disk_snapshot
          ? {
              ...JSON.parse(d.disk_snapshot),
              checked_at: d.disk_checked_at,
              stale:
                !!d.disk_error ||
                now - d.disk_checked_at >= d.disk_interval_hours * 3600000,
            }
          : null,
        device_groups: groups.get(d.id) ?? [],
        control_online: online.has(d.id),
        private_data_reachable: route.agent?.connected
          ? route.agent.channel === "vpn"
          : null,
        network_route: route,
        business_healthy: summaries.get(d.id)?.healthy ?? null,
        health_configuration:
          d.connection_kind === "ssh"
            ? undefined
            : summaries.get(d.id)?.configuration,
        last_seen: online.get(d.id)?.lastHeartbeat ?? d.last_seen,
        revoked_at: d.revoked_at,
        agent_version: d.agent_version,
        ip_addresses:
          d.connection_kind === "agent" && d.network_snapshot
            ? JSON.parse(d.network_snapshot).addresses.map(
                (a: any) => a.address,
              )
            : [],
        connection_kind: d.connection_kind,
        ssh_configured: hasSsh,
        terminal_backend: backend,
        terminal_available: !!backend,
        ...(hasSsh
          ? {
              ssh_checked_at: d.last_checked_at ?? null,
              ssh_status: !d.last_checked_at
                ? "unknown"
                : d.last_error
                  ? "failed"
                  : "connected",
            }
          : {}),
      };
    });
    return devices;
  }
  app.get("/api/v1/device-options", async (req) =>
    deviceOptions(db, permitted(req, "devices.read"), req.query),
  );
  app.get("/api/v1/devices", async (req) => {
    const user = permitted(req, "devices.read");
    const result = deviceListPage(db, user, req.query);
    return {
      v: 1,
      devices: deviceViews(user, undefined, result?.ids),
      ...(result ? { page: result.page } : {}),
    };
  });
  app.get("/api/v1/devices/:id", async (req) => {
    const user = permitted(req, "devices.read");
    const id = str((req.params as any).id, 1, 128);
    requireScope(user, id);
    const device = deviceViews(user, id)[0];
    if (!device) fail(404, "DEVICE_NOT_FOUND");
    return device;
  });
  function fileSession(id: string) {
    const c = connections.get(id);
    if (
      !c?.ready ||
      !live(c) ||
      Date.now() - c.lastHeartbeat > heartbeatTimeout ||
      !networkRoutes.allowed(id)
    )
      fail(409, "AGENT_OFFLINE");
    if (!c.files) fail(409, "FILE_AGENT_UPDATE_REQUIRED");
    return c.files;
  }
  function fileAccount(req: FastifyRequest) {
    apiTokens.revalidate(req);
    const user = permitted(req, "files.read");
    if (!hasPermission(user, "devices.read")) fail(403, "PERMISSION_DENIED");
    const id = str((req.params as any).id, 1, 128);
    requireScope(user, id);
    const device = requireDevice(id);
    if (device.revoked_at !== null) fail(409, "DEVICE_REVOKED");
    if (device.connection_kind === "ssh") fail(409, "FILE_AGENT_REQUIRED");
    return { id, user, owner: user.api_token_id ?? bearer(req) };
  }
  const fileControl = registerFiles(app, {
    account: fileAccount,
    store,
    rate,
    availableStorage,
    secure: (req) => req.protocol === "https" || Boolean(!web && tls),
    device: (req) => deviceAuth(req).id,
    session: fileSession,
    upgrading: (id) => !!upgrades.active(id),
    access(req) {
      const actor = fileAccount(req);
      return { ...actor, session: fileSession(actor.id) };
    },
  });
  function dockerAllowed(
    user: User,
    permission: "docker.read" | "docker.manage",
  ) {
    return (
      hasPermission(user, "devices.read") &&
      hasPermission(user, permission) &&
      (!user.api_token_id || hasPermission(user, "docker.read"))
    );
  }
  function dockerAccount(
    req: FastifyRequest,
    permission: "docker.read" | "docker.manage",
  ) {
    apiTokens.revalidate(req);
    const user = userAuth(req);
    if (!dockerAllowed(user, permission)) fail(403, "PERMISSION_DENIED");
    return user;
  }
  function dockerAccess(
    req: FastifyRequest,
    permission: "docker.read" | "docker.manage",
  ) {
    const user = dockerAccount(req, permission);
    const id = str((req.params as any).id, 1, 128);
    requireScope(user, id);
    const device = requireDevice(id);
    if (device.revoked_at !== null) fail(409, "DEVICE_REVOKED");
    if (device.connection_kind === "ssh") fail(409, "DOCKER_AGENT_REQUIRED");
    return { id, user };
  }
  function liveAgentConnection(id: string) {
    const c = connections.get(id);
    if (
      !c?.ready ||
      !live(c) ||
      Date.now() - c.lastHeartbeat > heartbeatTimeout ||
      !networkRoutes.allowed(id)
    )
      fail(409, "AGENT_OFFLINE");
    return c;
  }
  // Request-scoped token state is gone after onSend. Resolve the original
  // credential again before retries and before releasing a Compose bundle.
  const dockerAuthorization = {
    sessionHash: (req: FastifyRequest) =>
      apiTokens.credentialHash(req) ?? bearer(req),
    authorized(sessionHash: string, actor: string, device: string) {
      const user = credentialUser(sessionHash);
      if (
        !user ||
        user.id !== actor ||
        user.must_change_password ||
        !dockerAllowed(user, "docker.manage") ||
        !inScope(user, device)
      )
        return false;
      const target = requireDevice(device);
      return target.revoked_at === null && target.connection_kind === "agent";
    },
  };
  const dockerControl = registerDocker(app, {
    ...dockerAuthorization,
    store,
    rate,
    availableStorage,
    access: dockerAccess,
    session(id, manage, kind) {
      const c = liveAgentConnection(id);
      if (kind === "daemon_config") {
        if (!c.docker?.config) fail(409, "DOCKER_CONFIG_AGENT_UPDATE_REQUIRED");
        return c.docker;
      }
      if (!c.docker || !(manage ? c.docker.manage : c.docker.read))
        fail(409, "DOCKER_AGENT_UPDATE_REQUIRED");
      if (manage && upgrades.active(id)) fail(409, "DOCKER_BUSY");
      return c.docker;
    },
  });
  registerAppTemplates(app, {
    store,
    rate,
    availableStorage,
    account: dockerAccount,
  });
  const stacks = registerDockerStacks(app, {
    store,
    rate,
    secrets,
    availableStorage,
    access: dockerAccess,
    account: dockerAccount,
    requireScope,
    deviceAuth,
    ...dockerAuthorization,
    session(id) {
      const c = liveAgentConnection(id);
      if (!c.dockerCompose) fail(409, "DOCKER_COMPOSE_AGENT_UPDATE_REQUIRED");
      if (upgrades.active(id)) fail(409, "DOCKER_BUSY");
      return c;
    },
    send: (id, task) => send(liveAgentConnection(id), "task.assign", task),
  });
  const serviceControl = registerServices(app, {
    sshRead: (id, q) => deviceConnections.readSnapshot(id, q),
    upgrading: (id) => !!upgrades.active(id),
    store,
    health,
    rate,
    availableStorage,
    access(req) {
      apiTokens.revalidate(req);
      const user = permitted(req, "services.read");
      if (!hasPermission(user, "devices.read")) fail(403, "PERMISSION_DENIED");
      const id = str((req.params as any).id, 1, 128);
      requireScope(user, id);
      const device = requireDevice(id);
      if (device.revoked_at !== null) fail(409, "DEVICE_REVOKED");
      let sshKey: string | undefined;
      if (device.connection_kind === "ssh") {
        const revision = db
          .prepare("SELECT revision FROM device_connections WHERE device_id=?")
          .get(id)?.revision;
        if (revision == null) fail(409, "SSH_NOT_CONFIGURED");
        sshKey = id + "/" + revision + "/" + networkRoutes.current(id).revision;
      }
      return { id, user, owner: user.api_token_id ?? bearer(req), sshKey };
    },
    session(id) {
      const c = connections.get(id);
      if (
        !c?.ready ||
        !live(c) ||
        Date.now() - c.lastHeartbeat > heartbeatTimeout ||
        !networkRoutes.allowed(id)
      )
        fail(409, "AGENT_OFFLINE");
      if (!c.services) fail(409, "SERVICE_AGENT_UPDATE_REQUIRED");
      return c.services;
    },
  });
  const certCenter = registerCertCenter(app, {
    userAuth,
    store,
    rate,
    admin,
    secrets,
    availableStorage,
    fileSession,
    fileControl,
    dockerControl,
    stacks,
    serviceControl,
    upgrading: (id) => !!upgrades.active(id),
    issuer: config.certCenterAcmeIssuer,
    dnsFetch: config.dnsFetch,
    propagationMs: config.certCenterPropagationMs,
  });
  const networkPath = "/api/v1/devices/:id/network";
  function networkAccess(
    req: FastifyRequest,
    permission: Permission = "network.inspect",
  ) {
    const user = permitted(req, permission);
    if (!hasPermission(user, "devices.read")) fail(403, "PERMISSION_DENIED");
    const id = str((req.params as any).id, 1, 128);
    requireScope(user, id);
    const device = requireDevice(id);
    if (device.revoked_at !== null) fail(409, "DEVICE_REVOKED");
    const current = connections.get(id);
    const c =
      current?.ready && live(current) && networkRoutes.allowed(id)
        ? current
        : undefined;
    return { id, user, c, ssh: device.connection_kind === "ssh" };
  }
  for (const path of ["/overview", "/routes", "/interfaces/:index"]) {
    app.get(networkPath + path, async (req, reply) => {
      const { id, user, c, ssh } = networkAccess(req);
      keys(object(req.query), []);
      rate.check("network-links:" + user.id, 180);
      reply.header("Cache-Control", "no-store");
      const latest = c?.netDetails?.latest;
      const status = ssh
        ? "on_demand"
        : !c
          ? "offline"
          : !c.netDetails
            ? "unsupported"
            : !latest
              ? "waiting"
              : Date.now() - latest.checked_at > 45000
                ? "stale"
                : "current";
      const index = (req.params as any).index;
      if (index !== undefined && !/^[1-9]\d{0,9}$/.test(index))
        fail(400, "INVALID_INTERFACE");
      return {
        v: 1,
        device_id: id,
        status,
        details: !latest
          ? null
          : index
            ? {
                ...latest,
                links: latest.links.filter((l) => l.index === Number(index)),
                routes: latest.routes.filter((r) => r.index === Number(index)),
              }
            : latest,
      };
    });
  }
  app.get(networkPath + "/history", async (req) => {
    const { id, user } = networkAccess(req);
    rate.check("metric-history:" + user.id, 180);
    const result = await metricHistory.read(
      historyQuery(id, "network", req.query),
    );
    apiTokens.revalidate(req);
    networkAccess(req);
    return { ...result, storage: metricHistory.state };
  });
  const sshNetwork = new SshNetwork();
  function sshNetworkKey(id: string) {
    const revision = db
      .prepare("SELECT revision FROM device_connections WHERE device_id=?")
      .get(id)?.revision;
    if (revision == null) fail(409, "SSH_NOT_CONFIGURED");
    return id + "/" + revision + "/" + networkRoutes.current(id).revision;
  }
  app.post(networkPath + "/collect", async (req, reply) => {
    const { user, id, ssh } = networkAccess(req);
    if (!ssh) fail(409, "SSH_ONLY");
    const b = object(req.body);
    version(b);
    keys(b, ["v"]);
    keys(object(req.query), []);
    rate.check("network-collect:" + id, 12);
    const key = sshNetworkKey(id);
    store.audit("device.network_requested", user.id, id, null, {
      view: "collect",
    });
    const snapshot = await sshNetwork
      .collect(key, () => deviceConnections.readSnapshot(id, "network"))
      .catch((e) => {
        if (e instanceof ApiError) throw e;
        const code = e instanceof Error ? e.message : "";
        fail(
          409,
          [
            "SSH_HOST_KEY_MISMATCH",
            "SSH_AUTH_FAILED",
            "SSH_CONNECT_FAILED",
            "NETWORK_COLLECTION_TIMEOUT",
            "NETWORK_OUTPUT_LIMIT",
          ].includes(code)
            ? code
            : "NETWORK_READ_FAILED",
        );
      });
    apiTokens.revalidate(req);
    const after = networkAccess(req);
    if (!after.ssh || key !== sshNetworkKey(id))
      fail(409, "DEVICE_CONNECTION_CHANGED");
    reply.header("Cache-Control", "no-store");
    return {
      device_id: id,
      ...projectSockets(
        snapshot,
        after.user,
        socketQuery(after.user, "connections/summary", {}),
      ),
    };
  });
  for (const view of socketViews)
    for (const suffix of view === "listeners" ? ["", "/:ref"] : [""]) {
      app.get(networkPath + "/" + view + suffix, async (req, reply) => {
        const { id, user, c, ssh } = networkAccess(req);
        const q = socketQuery(user, view, req.query, (req.params as any).ref);
        rate.check("network-sockets:" + user.id, 150);
        reply.header("Cache-Control", "no-store");
        if (ssh) {
          if (view === "connections/peers")
            fail(409, "NETWORK_PEERS_UNAVAILABLE");
          return {
            device_id: id,
            ...projectSockets(
              sshNetwork.read(sshNetworkKey(id), q.snapshot),
              user,
              q,
            ),
          };
        }
        if (!c) fail(409, "AGENT_OFFLINE");
        if (!c.netSockets) fail(409, "NETWORK_AGENT_UPDATE_REQUIRED");
        const peers = view === "connections/peers";
        if (!q.snapshot)
          store.audit("device.network_requested", user.id, id, null, { view });
        const snapshot = await c.netSockets.read(peers, q.snapshot);
        apiTokens.revalidate(req);
        const after = networkAccess(req);
        if (after.c !== c) fail(409, "DEVICE_CONNECTION_CHANGED");
        return { device_id: id, ...projectSockets(snapshot, after.user, q) };
      });
    }
  registerDiagnostics(app, {
    store,
    rate,
    access(req) {
      apiTokens.revalidate(req);
      const { id, user, c, ssh } = networkAccess(req, "network.diagnose");
      return {
        id,
        user,
        session: ssh ? undefined : c?.diagnostics,
        online: !!c,
      };
    },
    probe: networkProbes.config,
    health: health.snapshot,
    storage: availableStorage,
  });
  app.get(networkPath + "/timeline", async (req, reply) => {
    const { id, user } = networkAccess(req, "devices.read");
    if (user.api_token_id) fail(403, "PERMISSION_DENIED");
    rate.check("network-timeline:" + user.id, 60);
    reply.header("Cache-Control", "no-store");
    return timeline(store, user, id, req.query);
  });
  const sshProcesses = new SshProcesses();
  function processAccess(req: FastifyRequest) {
    const user = permitted(req, "processes.read");
    if (!hasPermission(user, "devices.read")) fail(403, "PERMISSION_DENIED");
    const id = str((req.params as any).id, 1, 128);
    requireScope(user, id);
    const device = requireDevice(id);
    if (device.revoked_at !== null) fail(409, "DEVICE_REVOKED");
    return { id, user, device };
  }
  function processReader(req: FastifyRequest) {
    const { id, user, device } = processAccess(req);
    if (device.connection_kind === "ssh") {
      const revision = db
        .prepare("SELECT revision FROM device_connections WHERE device_id=?")
        .get(id)?.revision;
      if (revision == null) fail(409, "SSH_NOT_CONFIGURED");
      return {
        id,
        user,
        key: id + "/" + revision + "/" + networkRoutes.current(id).revision,
      };
    }
    const c = connections.get(id);
    if (!c?.ready || !live(c) || !networkRoutes.allowed(id))
      fail(409, "AGENT_OFFLINE");
    if (!c.processes) fail(409, "PROCESS_AGENT_UPDATE_REQUIRED");
    return { id, user, c, session: c.processes };
  }
  const processControl = registerProcessControl(app, {
    store,
    rate,
    availableStorage,
    authorize(req) {
      apiTokens.revalidate(req);
      const { id, user, device } = processAccess(req);
      if (device.connection_kind !== "agent") fail(403, "PERMISSION_DENIED");
      return { id, user, owner: user.api_token_id ?? bearer(req) };
    },
    online(id) {
      const c = connections.get(id);
      if (
        !c?.ready ||
        !live(c) ||
        Date.now() - c.lastHeartbeat > heartbeatTimeout ||
        !networkRoutes.allowed(id)
      )
        fail(409, "AGENT_OFFLINE");
      if (!c.processes?.control || upgrades.active(id))
        fail(409, "PROCESS_CONTROL_UNAVAILABLE");
      return {
        session: c.processes,
        send: (type, body) => send(c, type, body),
      };
    },
  });
  app.get(
    "/api/v1/devices/:id/services/:unit/processes",
    async (req, reply) => {
      permitted(req, "services.read");
      const ctx = processReader(req),
        unit = serviceUnit((req.params as any).unit);
      rate.check("processes:" + ctx.user.id, 150);
      const query = object(req.query);
      keys(query, ["limit", "offset", "snapshot"]);
      const q = processQuery({ ...query, service: unit });
      store.audit("device.processes_requested", ctx.user.id, ctx.id, null, {
        source: "viewer",
      });
      const page = ctx.session
        ? await ctx.session.read(q, (type, body) => send(ctx.c, type, body))
        : sshProcesses.read(ctx.key, q);
      apiTokens.revalidate(req);
      permitted(req, "services.read");
      const after = processReader(req);
      if (after.c !== ctx.c || after.key !== ctx.key)
        fail(409, "DEVICE_CONNECTION_CHANGED");
      reply.header("cache-control", "no-store");
      return {
        v: 1,
        device_id: ctx.id,
        source: ctx.session ? "agent" : "ssh",
        ...page,
        items: page.items.filter((r) => r.service === unit),
      };
    },
  );
  const processPath = "/api/v1/devices/:id/processes";
  for (const suffix of ["", "/summary", "/:ref", "/:ref/relations"]) {
    app.get(processPath + suffix, async (req, reply) => {
      const ctx = processReader(req);
      const { id, user } = ctx;
      rate.check("processes:" + user.id, 150);
      const q = processQuery(req.query, (req.params as any).ref);
      if (q.operable && !hasPermission(user, "processes.terminate"))
        fail(403, "PERMISSION_DENIED");
      if (suffix === "/summary") {
        q.limit = 20;
        q.offset = 0;
      }
      ctx.session?.auditRead(user.api_token_id ?? user.id, () =>
        store.audit("device.processes_requested", user.id, id, null, {
          source: "viewer",
        }),
      );
      const page = ctx.session
        ? await ctx.session.read(q, (type, body) => send(ctx.c, type, body))
        : sshProcesses.read(ctx.key, q);
      apiTokens.revalidate(req);
      const current = processReader(req);
      if (ctx.c !== current.c || ctx.key !== current.key)
        fail(409, "DEVICE_CONNECTION_CHANGED");
      if (q.operable && !hasPermission(current.user, "processes.terminate"))
        fail(403, "PERMISSION_DENIED");
      reply.header("cache-control", "no-store");
      return {
        v: 1,
        device_id: id,
        source: ctx.session ? "agent" : "ssh",
        ...page,
        ...(suffix === "/summary" ? { items: [], total: 0 } : {}),
      };
    });
  }
  app.post(processPath + "/collect", async (req, reply) => {
    const ctx = processReader(req);
    const { id, user } = ctx;
    const input = object(req.body);
    keys(input, ["v"]);
    version(input);
    if (!ctx.key) fail(409, "SSH_DEVICE_REQUIRED");
    rate.check("host-ssh:" + user.id, 30);
    rate.check("host-ssh-global", 120);
    store.audit("device.processes_requested", user.id, id, null, {
      source: "viewer",
    });
    try {
      await sshProcesses.collect(ctx.key, () =>
        deviceConnections.readSnapshot(id, "processes"),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      const reason = [
        "PROCESS_BUSY",
        "SSH_HOST_KEY_MISMATCH",
        "SSH_AUTH_FAILED",
        "SSH_CONNECT_FAILED",
        "DEVICE_CONNECTION_CHANGED",
        "METRICS_COLLECTION_TIMEOUT",
        "METRICS_OUTPUT_LIMIT",
      ].includes(message)
        ? message
        : "PROCESS_READ_FAILED";
      store.audit("device.processes_failed", user.id, id, null, { reason });
      fail(reason === "PROCESS_BUSY" ? 429 : 409, reason);
    }
    store.audit("device.processes_collected", user.id, id, null, {
      backend: "ssh",
    });
    apiTokens.revalidate(req);
    if (processReader(req).key !== ctx.key)
      fail(409, "DEVICE_CONNECTION_CHANGED");
    reply.header("cache-control", "no-store");
    return {
      v: 1,
      device_id: id,
      source: "ssh",
      ...sshProcesses.read(ctx.key, processQuery({})),
    };
  });
  function hostReader(req: FastifyRequest) {
    const user = permitted(req, "metrics.read");
    if (!hasPermission(user, "devices.read")) fail(403, "PERMISSION_DENIED");
    const id = str((req.params as any).id, 1, 128);
    requireScope(user, id);
    const device = requireDevice(id);
    if (device.revoked_at !== null) fail(409, "DEVICE_REVOKED");
    return { user, id, device };
  }
  registerHostConfig(app, {
    store,
    rate,
    access: hostReader,
    revalidate: (req) => apiTokens.revalidate(req),
    session: (id) => liveAgentConnection(id).hostConfig,
  });
  app.get("/api/v1/devices/:id/disk/mounts", async (req) => {
    const { id, user } = hostReader(req);
    keys(object(req.query), []);
    rate.check("metric-history:" + user.id, 180);
    const catalog = await metricHistory.catalog(id, "mounts").catch(() => []);
    apiTokens.revalidate(req);
    hostReader(req);
    const view = disks.mounts(id);
    const current = new Set(view.items.map((item: { id: string }) => item.id));
    return {
      v: 1,
      device_id: id,
      ...view,
      removed: catalog.filter((item) => !current.has(item.id)),
      storage: metricHistory.state,
    };
  });
  for (const kind of ["disks", "interfaces"] as const) {
    app.get("/api/v1/devices/:id/metrics/" + kind, async (req) => {
      const { id, user } = hostReader(req);
      keys(object(req.query), []);
      rate.check("metric-history:" + user.id, 180);
      const catalog = await metricHistory.catalog(id, kind).catch(() => []);
      apiTokens.revalidate(req);
      const currentUser = hostReader(req).user;
      const host = deviceViews(currentUser, id)[0]!.host!;
      const { source, checked_at } = host;
      let status = host.status,
        details;
      if (status === "current") {
        const session = connections.get(id)?.resources;
        details = session?.view(kind, checked_at);
        if (!details) status = session ? "waiting" : "unsupported";
      } else if (status === "snapshot") {
        const revision = db
          .prepare("SELECT revision FROM device_connections WHERE device_id=?")
          .get(id)?.revision;
        details = sshMetrics.details(
          id,
          revision + "/" + networkRoutes.current(id).revision,
          checked_at,
        )?.[kind];
        if (!details) status = "unsupported";
      }
      const items = details?.items ?? [],
        ids = new Set(items.map((r) => r.id));
      return {
        v: 1,
        device_id: id,
        checked_at,
        source,
        status,
        items,
        truncated: details?.truncated ?? false,
        removed: catalog.filter((r) => !ids.has(r.id)),
        storage: metricHistory.state,
      };
    });
  }
  for (const [path, kind, summary] of [
    ["metrics/history", "host", false],
    ["metrics/summary", "host", true],
    ["metrics/interfaces/history", "interfaces", false],
    ["metrics/interfaces/traffic", "interfaces", true],
    ["metrics/disks/history", "disks", false],
    ["disk/mounts/history", "mounts", false],
  ] as const) {
    app.get("/api/v1/devices/:id/" + path, async (req) => {
      const { user, id } = hostReader(req);
      rate.check("metric-history:" + user.id, 180);
      const q = historyQuery(id, kind, req.query, summary);
      const result = await metricHistory.read(q);
      apiTokens.revalidate(req);
      hostReader(req);
      return { ...result, storage: metricHistory.state };
    });
  }
  for (const field of ["system", "metrics"] as const) {
    app.get("/api/v1/devices/:id/" + field, async (req) => {
      const { user, id } = hostReader(req);
      const host = deviceViews(user, id)[0]!.host!;
      const { source, status, checked_at } = host;
      return {
        v: 1,
        device_id: id,
        source,
        status,
        checked_at,
        [field]: host[field],
      };
    });
  }
  app.post("/api/v1/devices/:id/metrics/collect", async (req) => {
    const { user, id, device } = hostReader(req);
    const body = object(req.body);
    keys(body, ["v"]);
    version(body);
    if (device.connection_kind !== "ssh") fail(409, "SSH_DEVICE_REQUIRED");
    rate.check("host-ssh:" + user.id, 30);
    rate.check("host-ssh-global", 120);
    const revision = db
      .prepare("SELECT revision FROM device_connections WHERE device_id=?")
      .get(id)?.revision;
    if (revision == null) fail(409, "SSH_NOT_CONFIGURED");
    const key = revision + "/" + networkRoutes.current(id).revision;
    store.audit("device.metrics_requested", user.id, id, null, {
      source: "viewer",
    });
    try {
      await sshMetrics.collect(id, key, () =>
        deviceConnections.readSnapshot(id, "metrics"),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const reason = [
        "METRICS_BUSY",
        "METRICS_COLLECTION_TIMEOUT",
        "METRICS_OUTPUT_LIMIT",
        "SSH_CONNECT_FAILED",
        "SSH_AUTH_FAILED",
        "SSH_HOST_KEY_MISMATCH",
        "SSH_NETWORK_ENDPOINT_REQUIRED",
        "DEVICE_CONNECTION_CHANGED",
      ].includes(message)
        ? message
        : "METRICS_COLLECTION_FAILED";
      store.audit("device.metrics_failed", user.id, id, null, { reason });
      fail(reason === "METRICS_BUSY" ? 429 : 409, reason);
    }
    // Record the outcome of the SSH operation even if this reader lost access
    // during collection. Authorization is checked again before returning data.
    store.audit("device.metrics_collected", user.id, id, null, {
      backend: "ssh",
    });
    apiTokens.revalidate(req);
    const current = hostReader(req);
    const host = deviceViews(current.user, id)[0]?.host;
    if (host?.source !== "ssh" || host.status !== "snapshot")
      fail(409, "DEVICE_CONNECTION_CHANGED");
    return { v: 1, device_id: id, host };
  });
  app.post("/api/v1/devices/:id/revoke", async (req) => {
    const user = admin(req);
    const b = object(req.body);
    version(b);
    keys(b, ["v"]);
    const id = str((req.params as any).id, 1, 128);
    requireDevice(id);
    store.transaction(() => {
      db.prepare(
        "UPDATE devices SET revoked_at=COALESCE(revoked_at,?) WHERE id=?",
      ).run(Date.now(), id);
      db.prepare("DELETE FROM device_tokens WHERE device_id=?").run(id);
      store.audit("device.revoked", user.id, id, null);
    });
    terminals.revoke(id);
    forwarding.tick();
    tcpMappings.permissionsChanged();
    connections.get(id)?.socket.close(4003, "Device revoked");
    checkpoints.discard(id);
    connections.delete(id);
    return { v: 1, ok: true };
  });
  const agentScriptIo = new AgentScriptIo();
  const authorizeScriptRun = registerDeviceScripts(app, {
    store,
    reader: (req) => permitted(req, "devices.read"),
    requireScope,
    requireDevice,
    availableStorage,
    async io(taskId, deviceId, backend, user, query) {
      const row = store.task(taskId);
      rate.check("script-io:" + row.actor_id, 600);
      if (query.input) {
        rate.check("script-line:" + row.actor_id, 60);
        if (row.cancel_requested) fail(409, "SCRIPT_INPUT_CLOSED");
        availableStorage();
        store.audit("script.input_requested", row.actor_id, deviceId, taskId, {
          seq: query.input.seq,
        });
      }
      let page = emptyPage();
      if (row.status === "RUNNING") {
        if (backend === "ssh") {
          const run = sshScriptRuns.get(taskId);
          if (
            query.input &&
            run?.allowRoot &&
            !deviceSudo(db, user, deviceId).allowed
          )
            fail(403, "SUDO_PERMISSION_REQUIRED");
          if (run?.io) page = run.io.query(query);
        } else {
          const agent = connections.get(deviceId);
          if (
            !agent?.ready ||
            !agent.scriptLines ||
            !networkRoutes.allowed(deviceId)
          )
            fail(503, "SCRIPT_IO_UNAVAILABLE");
          page = await agentScriptIo.query(deviceId, taskId, query, (body) =>
            send(agent, "script.io", body),
          );
        }
      } else if (row.result_json) {
        const result = JSON.parse(row.result_json);
        for (const name of ["stdout", "stderr"] as const) {
          const artifact =
            result[name] &&
            db
              .prepare(
                "SELECT relative_path FROM artifacts WHERE task_id=? AND sha256=?",
              )
              .get(taskId, result[name].sha256);
          if (artifact)
            page[name] = sliceOutput(
              readFileSync(join(artifactRoot, String(artifact.relative_path))),
              query[name === "stdout" ? "stdout_offset" : "stderr_offset"],
            );
        }
      }
      if (query.input && !page.accepted) fail(409, "SCRIPT_LINE_NOT_ACCEPTED");
      return { v: 1, status: row.status, ...page };
    },
    submit(req, user, script) {
      return submitCommand(
        req,
        user,
        {
          v: 1,
          device_id: script.device_id,
          argv: ["/bin/sh", "-c", script.script],
          cwd: "/tmp",
          timeout_ms: scriptTimeoutMinutes(script) * 60_000,
          max_output_bytes: SCRIPT_OUTPUT_LIMIT,
          ttl_seconds: 60,
        },
        script,
      );
    },
  });
  const sshScriptRuns = new Map<
    string,
    {
      controller: AbortController;
      done: Promise<void>;
      io?: SshScriptIo;
      allowRoot: boolean;
    }
  >();
  const sshScriptResults = new Map<
    string,
    { write(): void; retrying: boolean }
  >();
  function persistSshScriptResult(
    id: string,
    result: { write(): void; retrying: boolean },
  ) {
    try {
      result.write();
      sshScriptResults.delete(id);
    } catch (error) {
      if (!result.retrying) {
        app.log.error(
          { taskId: id, error: String(error) },
          "Will retry persisting SSH script result",
        );
        result.retrying = true;
      }
    }
  }
  function scriptActor(
    actorId: string,
    script: Pick<DeviceScript, "id" | "revision" | "device_id">,
  ) {
    const row = db
      .prepare(
        "SELECT * FROM users WHERE id=? AND enabled=1 AND must_change_password=0",
      )
      .get(actorId);
    if (!row) fail(403, "SCRIPT_ACCESS_DENIED");
    const user = store.user(row);
    authorizeScriptRun(user, script);
    return user;
  }
  type SshScriptOutcome = {
    status: "SUCCEEDED" | "FAILED" | "CANCELLED" | "UNKNOWN";
    reason: string | null;
    code: number | null;
    started: number | null;
    stdout?: Buffer;
    stderr?: Buffer;
  };
  function finishScript(
    taskId: string,
    outcome: SshScriptOutcome,
    finishedAt: number,
  ) {
    const { status, reason, code, started } = outcome;
    const row = store.task(taskId);
    if (row.status !== "RUNNING") return;
    store.transaction(() => {
      const output = (data: Buffer = Buffer.alloc(0)) => {
        if (code === null && data.length === 0) return null;
        const sha256 = hash(data);
        if (
          !db
            .prepare("SELECT 1 FROM artifacts WHERE task_id=? AND sha256=?")
            .get(taskId, sha256)
        )
          saveArtifact(taskId, sha256, data);
        return { sha256, size: data.length };
      };
      const result = {
        status,
        reason,
        exit_code: code,
        started_at: started,
        finished_at: finishedAt,
        audit_complete: status !== "UNKNOWN",
        cleanup:
          started !== null || status === "UNKNOWN"
            ? "unconfirmed"
            : "not_started",
        stdout: output(outcome.stdout),
        stderr: output(outcome.stderr),
      };
      db.prepare(
        "UPDATE tasks SET status=?,result_json=?,updated_at=? WHERE id=?",
      ).run(status, canonical(result), result.finished_at, taskId);
      store.audit("script.finished", row.actor_id, row.device_id, taskId, {
        payload: result,
      });
    });
  }
  // A process restart cannot establish whether the remote shell already ran.
  for (const row of db
    .prepare(
      `SELECT t.id,(SELECT max(a.at) FROM audit a WHERE a.task_id=t.id AND a.action='script.started') AS started_at
       FROM tasks t JOIN device_script_tasks s ON s.task_id=t.id WHERE s.backend='ssh' AND t.status='RUNNING'`,
    )
    .all())
    finishScript(
      String(row.id),
      {
        status: "UNKNOWN",
        reason: "SSH_SERVER_RESTARTED",
        code: null,
        started: row.started_at === null ? null : Number(row.started_at),
      },
      Date.now(),
    );
  function launchSsh(task: Task, script: DeviceScript, allowRoot: boolean) {
    const controller = new AbortController();
    const io = script.interactive ? new SshScriptIo() : undefined;
    const context = auditContext.getStore() ?? { source: "system" as const };
    let started: number | null = null;
    const execute = async (): Promise<SshScriptOutcome> => {
      try {
        const result = await deviceConnections.runScript(
          task.device_id,
          script.script,
          task.timeout_ms,
          controller.signal,
          allowRoot,
          () => {
            const user = scriptActor(task.actor_id, script);
            if (
              deviceConnections.kind(task.device_id) !== "ssh" ||
              (allowRoot && !deviceSudo(db, user, task.device_id).allowed)
            )
              fail(403, "SCRIPT_ACCESS_DENIED");
            availableStorage();
            store.audit(
              "script.started",
              task.actor_id,
              task.device_id,
              task.task_id,
              { backend: "ssh" },
            );
            started = Date.now();
          },
          io,
        );
        return {
          status: result.code === 0 ? "SUCCEEDED" : "FAILED",
          reason: result.code === 0 ? null : "NONZERO_EXIT",
          code: result.code,
          started,
          stdout: result.stdout,
          stderr: result.stderr,
        };
      } catch (error) {
        return {
          status:
            started !== null
              ? "UNKNOWN"
              : controller.signal.aborted
                ? "CANCELLED"
                : "FAILED",
          reason: error instanceof Error ? error.message : "SSH_SCRIPT_FAILED",
          code: null,
          started,
          stdout: io?.captured("stdout"),
          stderr: io?.captured("stderr"),
        };
      }
    };
    const done = execute()
      .then((outcome) => {
        const finishedAt = Date.now();
        const result = {
          write: () =>
            auditContext.run(context, () =>
              finishScript(task.task_id, outcome, finishedAt),
            ),
          retrying: false,
        };
        sshScriptResults.set(task.task_id, result);
        persistSshScriptResult(task.task_id, result);
      })
      .finally(() => sshScriptRuns.delete(task.task_id));
    sshScriptRuns.set(task.task_id, { controller, done, io, allowRoot });
  }
  app.post("/api/v1/commands", async (req) =>
    submitCommand(req, operator(req), object(req.body)),
  );
  function submitCommand(
    req: FastifyRequest,
    user: User,
    b: Record<string, any>,
    script?: DeviceScript,
  ) {
    rate.check("commands:" + user.id, 60);
    version(b);
    keys(b, [
      "v",
      "device_id",
      "argv",
      "cwd",
      "timeout_ms",
      "max_output_bytes",
      "ttl_seconds",
    ]);
    const deviceId = str(b.device_id, 1, 128);
    requireScope(user, deviceId);
    const d = requireDevice(deviceId);
    if (d.revoked_at !== null) fail(409, "DEVICE_REVOKED");
    if (!script && d.connection_kind !== "agent")
      fail(409, "AGENT_REQUIRED_FOR_TASKS");
    if (!Array.isArray(b.argv) || b.argv.length < 1 || b.argv.length > 128)
      fail(400, "INVALID_ARGV");
    const argv = b.argv.map((x) => {
      const value = str(x, 1, 8192);
      if (Buffer.byteLength(value) > 8192) fail(400, "ARGUMENT_TOO_LARGE");
      return value;
    });
    if (argv.reduce((n, x) => n + Buffer.byteLength(x), 0) > 32768)
      fail(400, "ARGV_TOO_LARGE");
    if (argv[0]!.includes("/") && !isAbsolute(argv[0]!))
      fail(400, "RELATIVE_EXECUTABLE_DENIED");
    const cwd = str(b.cwd, 1, 4096);
    if (!isAbsolute(cwd)) fail(400, "ABSOLUTE_CWD_REQUIRED");
    const timeout = script
        ? integer(b.timeout_ms, 0, Number.MAX_SAFE_INTEGER)
        : integer(b.timeout_ms, 100, 3600000),
      maxOutput = integer(b.max_output_bytes, 0, MAX_OBJECT),
      ttl = integer(b.ttl_seconds, 1, 86400);
    const key = str(req.headers["idempotency-key"], 1, 128);
    const requestHash = hash(
      canonical({
        ...(script ? { script_id: script.id, revision: script.revision } : {}),
        device_id: deviceId,
        argv,
        cwd,
        timeout_ms: timeout,
        max_output_bytes: maxOutput,
        ttl_seconds: ttl,
      }),
    );
    const sshScript = script && d.connection_kind === "ssh";
    // BEGIN IMMEDIATE serializes the idempotency check, per-button lock and task insert.
    const submission = store.transaction(() => {
      const existing = db
        .prepare("SELECT * FROM idempotency WHERE actor_id=? AND key=?")
        .get(user.id, key) as any;
      if (existing) {
        if (existing.request_hash !== requestHash)
          fail(409, "IDEMPOTENCY_CONFLICT");
        return { id: existing.task_id as string };
      }
      if (script) requireScriptIdle(store, deviceId, script.id);
      const allowRoot = !!sshScript && deviceSudo(db, user, deviceId).allowed;
      if (
        sshScript &&
        connectionAuthorizations.defaultNeedsSudo(user, deviceId, "ssh") &&
        !allowRoot
      )
        fail(403, "SUDO_PERMISSION_REQUIRED");
      if (sshScript && !deviceConnections.canSsh(deviceId))
        fail(409, "SSH_NOT_CONFIGURED");
      if (script && !sshScript) {
        if (!agentEnabled) fail(409, "AGENT_ACCESS_DISABLED");
        const agent = connections.get(deviceId);
        if (
          !agent?.ready ||
          !live(agent) ||
          Date.now() - agent.lastHeartbeat > heartbeatTimeout ||
          !networkRoutes.allowed(deviceId)
        )
          fail(409, "DEVICE_OFFLINE");
        if (!agent.extendedScriptTimeout && needsExtendedTimeout(timeout))
          fail(409, "SCRIPT_AGENT_TIMEOUT_UNSUPPORTED");
        if (script.interactive && !agent.scriptLines)
          fail(409, "SCRIPT_AGENT_UPDATE_REQUIRED");
      }
      if (sshScript && sshScriptRuns.size + sshScriptResults.size >= 32)
        fail(429, "SCRIPT_SSH_LIMIT");
      if (upgrades.active(deviceId)) fail(409, "AGENT_UPGRADE_IN_PROGRESS");
      availableStorage();
      const pending = (
        db
          .prepare(
            "SELECT count(*) AS n FROM tasks WHERE device_id=? AND status NOT IN ('SUCCEEDED','FAILED','TIMED_OUT','CANCELLED','EXPIRED','UNKNOWN')",
          )
          .get(deviceId) as any
      ).n;
      if (pending >= 100) fail(429, "DEVICE_QUEUE_FULL");
      const now = Date.now();
      const immutable = {
        task_id: randomUUID(),
        device_id: deviceId,
        actor_id: user.id,
        action: "exec" as const,
        ...(script?.interactive ? { interactive: true as const } : {}),
        argv,
        cwd,
        created_at: now,
        expires_at: now + ttl * 1000,
        timeout_ms: timeout,
        max_output_bytes: maxOutput,
      };
      const task: Task = {
        ...immutable,
        payload_hash: hash(canonical(immutable)),
      };
      if (
        Buffer.byteLength(
          JSON.stringify({ v: 1, type: "task.assign", body: task }),
        ) > MAX_FRAME
      )
        fail(400, "TASK_FRAME_TOO_LARGE");
      db.prepare(
        "INSERT INTO tasks(id,device_id,actor_id,task_json,payload_hash,status,created_at,updated_at,dispatch_state) VALUES(?,?,?,?,?,?,?,?,'pending')",
      ).run(
        task.task_id,
        deviceId,
        user.id,
        canonical(task),
        task.payload_hash,
        sshScript ? "RUNNING" : "QUEUED",
        now,
        now,
      );
      db.prepare(
        "INSERT INTO idempotency(actor_id,key,request_hash,task_id) VALUES(?,?,?,?)",
      ).run(user.id, key, requestHash, task.task_id);
      if (script)
        db.prepare(
          "INSERT INTO device_script_tasks(task_id,script_id,revision,name,backend) VALUES(?,?,?,?,?)",
        ).run(
          task.task_id,
          script.id,
          script.revision,
          script.name,
          d.connection_kind,
        );
      if (script)
        store.audit("script.submitted", user.id, deviceId, task.task_id, {
          script_id: script.id,
          name: script.name,
          revision: script.revision,
          backend: d.connection_kind,
          payload_hash: task.payload_hash,
        });
      else
        store.audit("task.created", user.id, deviceId, task.task_id, {
          action: "AGENT_EXEC",
          argv,
          cwd,
          role: user.role,
          authorized: true,
          payload_hash: task.payload_hash,
        });
      return { id: task.task_id, task, allowRoot };
    });
    if (submission.task) {
      if (sshScript) launchSsh(submission.task, script, submission.allowRoot);
      else dispatch(deviceId);
    }
    return {
      v: 1,
      task_id: submission.id,
      status: store.task(submission.id).status,
    };
  }
  app.get("/api/v1/tasks", async (req) => {
    const user = permitted(req, "tasks.read");
    const { rows, page } = historyPage(db, user, "tasks", req.query);
    return { v: 1, tasks: rows.map((r) => store.taskView(r)), page };
  });
  app.get("/api/v1/tasks/summary", async (req) => {
    const user = permitted(req, "tasks.read");
    keys(object(req.query), []);
    return taskSummary(db, user);
  });
  app.get("/api/v1/tasks/:id", async (req) => {
    const user = permitted(req, "tasks.read");
    const row = store.task(str((req.params as any).id, 1, 128));
    requireScope(user, row.device_id);
    if (row.actor_id !== user.id && !canReadOtherHistory(user, "tasks"))
      fail(403, "PERMISSION_DENIED");
    return { v: 1, ...store.taskView(row) };
  });
  app.post("/api/v1/tasks/:id/cancel", async (req) => {
    const user = operator(req);
    const b = object(req.body);
    version(b);
    keys(b, ["v"]);
    const row = store.task(str((req.params as any).id, 1, 128));
    requireScope(user, row.device_id);
    if (user.role !== "admin" && row.actor_id !== user.id)
      fail(403, "TASK_OWNER_REQUIRED");
    if (
      ["docker.container", "docker.compose"].includes(
        JSON.parse(row.task_json).action,
      )
    )
      fail(409, "DOCKER_TASK_NOT_CANCELLABLE");
    if (JSON.parse(row.task_json).action === "process.signal")
      fail(409, "PROCESS_TASK_NOT_CANCELLABLE");
    if (JSON.parse(row.task_json).action !== "exec")
      fail(409, "SERVICE_TASK_NOT_CANCELLABLE");
    if (!TERMINAL.has(row.status))
      store.transaction(() => {
        db.prepare(
          "UPDATE tasks SET cancel_requested=1,updated_at=? WHERE id=?",
        ).run(Date.now(), row.id);
        store.audit("task.cancel_requested", user.id, row.device_id, row.id);
      });
    if (sshScriptRuns.has(row.id))
      sshScriptRuns.get(row.id)!.controller.abort();
    else dispatch(row.device_id);
    return { v: 1, ok: true, status: row.status };
  });
  app.get("/api/v1/audit", async (req) => {
    const user = permitted(req, "audit.read");
    const { rows, page } = historyPage(db, user, "audit", req.query);
    return {
      v: 1,
      audit: rows.map((r) => ({
        id: r.id,
        at: r.at,
        actor_id: r.actor_id,
        actor_username: r.actor_name,
        device_name: r.device_label,
        target_name: r.target_name,
        context: r.request_context ? JSON.parse(r.request_context) : null,
        device_id: r.device_id,
        task_id: r.task_id,
        action: r.action,
        detail: JSON.parse(r.detail_json),
      })),
      page,
    };
  });
  function isSshScriptTask(id: string) {
    return !!db
      .prepare(
        "SELECT 1 FROM device_script_tasks WHERE task_id=? AND backend='ssh'",
      )
      .get(id);
  }
  function saveArtifact(taskId: string, sha: string, data: Buffer) {
    const directory = join(artifactRoot, taskId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    syncDir(artifactRoot);
    const relative = join(taskId, sha),
      finalPath = join(artifactRoot, relative),
      temp = join(directory, ".tmp-" + randomUUID());
    let fd: number | undefined;
    try {
      fd = openSync(temp, "wx", 0o600);
      writeFileSync(fd, data);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temp, finalPath);
      syncDir(directory);
      db.prepare(
        "INSERT INTO artifacts(task_id,sha256,size,relative_path,created_at) VALUES(?,?,?,?,?)",
      ).run(taskId, sha, data.length, relative, Date.now());
    } finally {
      if (fd !== undefined) closeSync(fd);
      try {
        unlinkSync(temp);
      } catch {}
    }
  }
  app.put(
    "/api/agent/tasks/:task_id/artifacts/:sha256",
    {
      bodyLimit: MAX_OBJECT,
      onRequest: async (req) => {
        deviceAuth(req);
      },
    },
    async (req) => {
      const device = deviceAuth(req);
      rate.check("artifact:" + device.id, 240);
      const params = req.params as any;
      const taskId = str(params.task_id, 1, 128),
        sha = digest(params.sha256);
      const row = store.task(taskId);
      if (row.device_id !== device.id || isSshScriptTask(row.id))
        fail(403, "TASK_DEVICE_MISMATCH");
      if (!Buffer.isBuffer(req.body)) fail(415, "BINARY_BODY_REQUIRED");
      const data = req.body;
      if (hash(data) !== sha) fail(422, "ARTIFACT_HASH_MISMATCH");
      const previous = db
        .prepare("SELECT * FROM artifacts WHERE task_id=? AND sha256=?")
        .get(taskId, sha) as any;
      if (previous) {
        if (previous.size !== data.length) fail(409, "ARTIFACT_CONFLICT");
        return { v: 1, sha256: sha, size: data.length };
      }
      if (
        TERMINAL.has(row.status) &&
        row.dispatch_state !== "expired_unconfirmed"
      )
        fail(409, "TASK_TERMINAL");
      if (
        !["exec", "docker.compose"].includes(JSON.parse(row.task_json).action)
      )
        fail(409, "PROCESS_TASK_NO_OUTPUT");
      const task = JSON.parse(row.task_json) as Task;
      const total = db
        .prepare(
          "SELECT COALESCE(SUM(size),0) AS n,COUNT(*) AS count FROM artifacts WHERE task_id=?",
        )
        .get(taskId) as any;
      if (total.count >= 4 || total.n + data.length > task.max_output_bytes)
        fail(413, "TASK_OUTPUT_LIMIT");
      availableStorage();
      saveArtifact(taskId, sha, data);
      return { v: 1, sha256: sha, size: data.length };
    },
  );
  app.get("/api/v1/tasks/:task_id/output/:stream", async (req, reply) => {
    const params = req.params as any;
    const row = store.task(str(params.task_id, 1, 128));
    const user = permitted(req, "tasks.read");
    requireScope(user, row.device_id);
    if (row.actor_id !== user.id && !canReadOtherHistory(user, "tasks"))
      fail(403, "PERMISSION_DENIED");
    const actor = user.id;
    const stream = str(params.stream, 1, 16);
    if (stream !== "stdout" && stream !== "stderr") fail(400, "INVALID_STREAM");
    const result = row.result_json ? JSON.parse(row.result_json) : null;
    const ref = result?.[stream];
    if (!ref?.sha256) fail(404, "OUTPUT_NOT_AVAILABLE");
    const artifact = db
      .prepare("SELECT * FROM artifacts WHERE task_id=? AND sha256=?")
      .get(row.id, ref.sha256) as any;
    if (!artifact) fail(503, "ARTIFACT_UNAVAILABLE");
    const data = readFileSync(join(artifactRoot, artifact.relative_path));
    if (data.length !== artifact.size || hash(data) !== artifact.sha256)
      fail(503, "ARTIFACT_CORRUPT");
    store.audit("output.viewed", actor, row.device_id, row.id, {
      stream,
      sha256: artifact.sha256,
      size: artifact.size,
    });
    return reply
      .header("content-type", "application/octet-stream")
      .header("content-disposition", `attachment; filename="${stream}.bin"`)
      .send(data);
  });
  function validateEvent(input: unknown): TaskEvent {
    const b = object(input);
    keys(b, ["event_id", "task_id", "seq", "kind", "at", "payload"]);
    const eventId = str(b.event_id, 36, 36);
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        eventId,
      )
    )
      fail(400, "INVALID_EVENT_ID");
    const taskId = str(b.task_id, 1, 128),
      seq = integer(b.seq, 1, 3),
      at = integer(b.at, 0, Number.MAX_SAFE_INTEGER);
    if (!["accepted", "started", "finished"].includes(b.kind))
      fail(400, "INVALID_EVENT_KIND");
    const payload = object(b.payload);
    if (b.kind !== "finished") keys(payload, []);
    else if ("file_result" in payload) validateFileOutcome(payload);
    else if ("docker_result" in payload) validateDockerOutcome(payload);
    else if ("service_result" in payload) validateServiceOutcome(payload);
    else if ("outcome" in payload) validateOutcome(payload);
    else {
      keys(payload, [
        "status",
        "exit_code",
        "reason",
        "audit_complete",
        "stdout",
        "stderr",
        "started_at",
        "finished_at",
        "cleanup",
      ]);
      if (!TERMINAL.has(payload.status)) fail(400, "INVALID_RESULT_STATUS");
      if (payload.exit_code !== null)
        integer(payload.exit_code, -2147483648, 2147483647);
      if (payload.reason !== null) str(payload.reason, 0, 4096);
      if (typeof payload.audit_complete !== "boolean")
        fail(400, "INVALID_AUDIT_STATUS");
      if (payload.started_at !== null)
        integer(payload.started_at, 0, Number.MAX_SAFE_INTEGER);
      integer(payload.finished_at, 0, Number.MAX_SAFE_INTEGER);
      if (
        !["process_group", "unconfirmed", "not_started"].includes(
          payload.cleanup,
        )
      )
        fail(400, "INVALID_CLEANUP");
      if (payload.status === "UNKNOWN" && payload.audit_complete)
        fail(400, "UNKNOWN_AUDIT_INCOMPLETE");
      for (const stream of ["stdout", "stderr"]) {
        const ref = payload[stream];
        if (ref === null) {
          if (
            payload.cleanup !== "not_started" &&
            !(payload.status === "UNKNOWN" && payload.audit_complete === false)
          )
            fail(400, "MISSING_RESULT_OUTPUT");
        } else {
          const r = object(ref);
          if (Object.keys(r).length) {
            keys(r, ["sha256", "size"]);
            digest(r.sha256);
            integer(r.size, 0, MAX_OBJECT);
          } else if (payload.cleanup !== "not_started")
            fail(400, "EMPTY_RESULT_OUTPUT");
        }
      }
    }
    return {
      event_id: eventId,
      task_id: taskId,
      seq,
      kind: b.kind,
      at,
      payload,
    };
  }
  function receiveEvent(deviceId: string, input: unknown) {
    const event = validateEvent(input);
    return store.transaction(() => {
      const row = store.task(event.task_id);
      if (row.device_id !== deviceId || isSshScriptTask(row.id))
        fail(403, "TASK_DEVICE_MISMATCH");
      const serialized = canonical(event);
      const existing = db
        .prepare("SELECT * FROM events WHERE event_id=?")
        .get(event.event_id) as any;
      if (existing) {
        if (
          existing.device_id !== deviceId ||
          existing.event_json !== serialized
        )
          fail(409, "EVENT_ID_CONFLICT");
        store.activity.event_replays++;
        return event;
      }
      const awaitingResult = row.dispatch_state === "expired_unconfirmed";
      if (TERMINAL.has(row.status) && !awaitingResult)
        fail(409, "TASK_TERMINAL");
      if (event.seq !== row.last_seq + 1) fail(409, "EVENT_GAP");
      const previousStatus = awaitingResult
        ? (["SENT", "ACCEPTED", "RUNNING"] as const)[row.last_seq]
        : row.status;
      if (
        event.kind === "accepted" &&
        (event.seq !== 1 || !["QUEUED", "SENT"].includes(previousStatus))
      )
        fail(409, "INVALID_TRANSITION");
      if (event.kind === "started" && previousStatus !== "ACCEPTED")
        fail(409, "INVALID_TRANSITION");
      if (
        event.kind === "finished" &&
        !["ACCEPTED", "RUNNING"].includes(previousStatus)
      )
        fail(409, "INVALID_TRANSITION");
      let resultPayload = event.payload;
      const action = JSON.parse(row.task_json).action,
        isSignal = action === "process.signal",
        isFile = typeof action === "string" && action.startsWith("file."),
        isDocker = action === "docker.container",
        isService = action === "service.control";
      if (
        event.kind === "finished" &&
        (isFile !== "file_result" in event.payload ||
          isSignal !== "outcome" in event.payload ||
          isDocker !== "docker_result" in event.payload ||
          isService !== "service_result" in event.payload)
      )
        fail(409, "TASK_RESULT_MISMATCH");
      if (event.kind === "finished" && isFile) {
        if (previousStatus !== "RUNNING") fail(409, "FILE_WITHOUT_START");
        fileControl.completed(row.id, String(event.payload.status));
      } else if (event.kind === "finished" && isDocker) {
        if (previousStatus !== "RUNNING") fail(409, "DOCKER_WITHOUT_START");
      } else if (event.kind === "finished" && isService) {
        if (previousStatus !== "RUNNING") fail(409, "SERVICE_WITHOUT_START");
        serviceControl.completed(row.id, String(event.payload.service_result));
      } else if (event.kind === "finished" && isSignal) {
        if (previousStatus !== "RUNNING") fail(409, "SIGNAL_WITHOUT_START");
        db.prepare("DELETE FROM process_pending WHERE task_id=?").run(row.id);
      } else if (event.kind === "finished") {
        const p = event.payload;
        if (
          action === "docker.compose" &&
          (previousStatus !== "RUNNING" ||
            !["SUCCEEDED", "FAILED", "UNKNOWN"].includes(String(p.status)) ||
            (p.status === "SUCCEEDED" &&
              (p.exit_code !== 0 || p.cleanup !== "process_group")) ||
            (p.status !== "UNKNOWN" && p.cleanup === "unconfirmed") ||
            (p.reason !== null &&
              ![
                "SPAWN_FAILED",
                "COMPOSE_FAILED",
                "COMPOSE_UNCONFIRMED",
              ].includes(String(p.reason))))
        )
          fail(409, "INVALID_COMPOSE_RESULT");
        const task = JSON.parse(row.task_json) as Task;
        // Older Agents may have persisted a result across a wall-clock step.
        // Preserve the original event for identity checks and correct its projection.
        const startedAt = p.started_at as number | null;
        if (startedAt !== null && (p.finished_at as number) < startedAt)
          resultPayload = { ...p, finished_at: startedAt };
        if (previousStatus === "RUNNING" && p.cleanup === "not_started") {
          // The Agent persists the start attempt before spawning the process.
          if (
            p.status !== "FAILED" ||
            p.reason !== "SPAWN_FAILED" ||
            p.exit_code !== null ||
            !p.audit_complete ||
            [p.stdout, p.stderr].some(
              (ref) =>
                !(action === "docker.compose" && ref === null) &&
                (ref as { size?: number } | null)?.size !== 0,
            )
          )
            fail(409, "STARTED_CLEANUP_CONFLICT");
          // Keep the original event for replay and report no process start.
          resultPayload = { ...resultPayload, started_at: null };
        }
        if (previousStatus === "ACCEPTED" && p.started_at !== null)
          fail(409, "START_TIME_WITHOUT_EVENT");
        if (p.status === "SUCCEEDED" && !p.audit_complete)
          fail(409, "SUCCESS_AUDIT_INCOMPLETE");
        if (
          ["TIMED_OUT", "CANCELLED"].includes(p.status as string) &&
          p.cleanup === "unconfirmed"
        )
          fail(409, "CLEANUP_UNCONFIRMED_REQUIRES_UNKNOWN");
        if (p.status === "SUCCEEDED" && previousStatus !== "RUNNING")
          fail(409, "SUCCESS_WITHOUT_START");
        if (p.status === "EXPIRED" && previousStatus === "RUNNING")
          fail(409, "EXPIRED_AFTER_START");
        let bytes = 0;
        for (const stream of ["stdout", "stderr"]) {
          const ref = p[stream] as any;
          if (ref?.sha256) {
            const a = db
              .prepare("SELECT * FROM artifacts WHERE task_id=? AND sha256=?")
              .get(event.task_id, ref.sha256) as any;
            if (
              !a ||
              a.size !== ref.size ||
              !existsSync(join(artifactRoot, a.relative_path))
            )
              fail(409, "ARTIFACT_NOT_DURABLE");
            const bytesOnDisk = readFileSync(
              join(artifactRoot, a.relative_path),
            );
            if (bytesOnDisk.length !== a.size || hash(bytesOnDisk) !== a.sha256)
              fail(409, "ARTIFACT_NOT_DURABLE");
            bytes += ref.size;
          } else if (p.audit_complete && p.cleanup !== "not_started")
            fail(409, "COMPLETE_OUTPUT_REQUIRED");
        }
        if (bytes > task.max_output_bytes) fail(413, "TASK_OUTPUT_LIMIT");
      }
      const finished = event.kind === "finished";
      const status = finished
        ? (event.payload.status as string)
        : awaitingResult
          ? "UNKNOWN"
          : event.kind === "accepted"
            ? "ACCEPTED"
            : "RUNNING";
      db.prepare(
        "INSERT INTO events(event_id,device_id,task_id,seq,kind,event_json,created_at) VALUES(?,?,?,?,?,?,?)",
      ).run(
        event.event_id,
        deviceId,
        event.task_id,
        event.seq,
        event.kind,
        serialized,
        Date.now(),
      );
      db.prepare(
        "UPDATE tasks SET status=?,last_seq=?,result_json=?,updated_at=?,dispatch_state=? WHERE id=?",
      ).run(
        status,
        event.seq,
        finished
          ? canonical(resultPayload)
          : awaitingResult
            ? row.result_json
            : null,
        Date.now(),
        finished ? "attempted" : row.dispatch_state,
        event.task_id,
      );
      if (action === "docker.compose") {
        stacks.project(event.task_id, status);
        if (finished && status === "UNKNOWN" && !awaitingResult)
          store.audit(
            "docker.stack.unconfirmed",
            row.actor_id,
            deviceId,
            event.task_id,
          );
      }
      store.audit("task." + event.kind, row.actor_id, deviceId, event.task_id, {
        event_id: event.event_id,
        seq: event.seq,
        at: event.at,
        payload: resultPayload,
      });
      return event;
    });
  }
  app.get(
    "/agent/address-probe",
    {
      websocket: true,
      preValidation: async (req) => {
        deviceAuth(req);
        if (Object.keys(req.query as object).length)
          fail(400, "WS_QUERY_NOT_ALLOWED");
      },
    },
    (socket) => {
      socket.on("error", () => {});
      socket.send(
        JSON.stringify({
          v: 1,
          type: "agent.address.ready",
          body: { server_instance: store.instance },
        }),
      );
      socket.close(1000, "Probe complete");
    },
  );
  app.get(
    "/agent/ws",
    {
      websocket: true,
      preValidation: async (req) => {
        deviceAuth(req);
        if (Object.keys(req.query as object).length)
          fail(400, "WS_QUERY_NOT_ALLOWED");
      },
    },
    (socket, req) => {
      const auth = deviceAuth(req);
      const resumeHeader = req.headers["x-farhelm-terminal-resume"];
      const c: Connection = {
        webIngress: isWebRequest(req.raw),
        extendedScriptTimeout:
          req.headers["x-farhelm-script-timeout"] === "extended-v1",
        configurableTerminalDuration:
          req.headers["x-farhelm-terminal-duration"] === "configurable-v1",
        files:
          req.headers["x-farhelm-files"] === "v1"
            ? new FileSession(
                (body) => send(c, "agent.files.query", body),
                req.headers["x-farhelm-file-changes"] === "v1",
                req.headers["x-farhelm-file-root"] === "v1",
              )
            : undefined,
        hostConfig:
          req.headers["x-farhelm-host-config"] === "v1"
            ? new HostConfigSession((body) =>
                send(c, "server.host_config.read", body),
              )
            : undefined,
        docker:
          req.headers["x-farhelm-docker-config"] === "v1" ||
          req.headers["x-farhelm-docker-read"] === "v1" ||
          req.headers["x-farhelm-docker-manage"] === "v1"
            ? new DockerSession(
                (type, body) => send(c, type, body),
                req.headers["x-farhelm-docker-read"] === "v1",
                req.headers["x-farhelm-docker-manage"] === "v1",
                req.headers["x-farhelm-docker-config"] === "v1",
              )
            : undefined,
        services:
          req.headers["x-farhelm-services"] === "v1"
            ? new ServiceSession(
                (type, body) => send(c, type, body),
                req.headers["x-farhelm-service-control"] === "v1",
                req.headers["x-farhelm-service-logs"] === "v1",
                req.headers["x-farhelm-service-verify"] === "v1",
                req.headers["x-farhelm-service-watch"] === "v1",
              )
            : undefined,
        diagnostics:
          req.headers["x-farhelm-network-diagnostics"] === "v1"
            ? new DiagnosticSession((body) =>
                send(c, "agent.network.diagnostics.query", body),
              )
            : undefined,
        netSockets:
          req.headers["x-farhelm-network-sockets"] === "v1"
            ? new SocketSession((body) =>
                send(c, "agent.network.sockets.query", body),
              )
            : undefined,
        netDetails:
          req.headers["x-farhelm-network-details"] === "v1"
            ? new NetworkDetails()
            : undefined,
        processes:
          req.headers["x-farhelm-processes"] === "v1"
            ? new ProcessSession(
                req.headers["x-farhelm-process-signal"] === "v1",
              )
            : undefined,
        metrics:
          req.headers["x-farhelm-host-metrics"] === "v1"
            ? new MetricsSession()
            : undefined,
        mounts: req.headers["x-farhelm-mounts"] === "v1",
        resources:
          req.headers["x-farhelm-resource-details"] === "v1" &&
          req.headers["x-farhelm-host-metrics"] === "v1"
            ? new ResourceSession()
            : undefined,
        terminalResumeId:
          typeof resumeHeader === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
            resumeHeader,
          )
            ? resumeHeader
            : undefined,
        terminalResumeReady: false,
        socket,
        deviceId: auth.id,
        tokenHash: auth.token_hash,
        expiresAt: auth.expires_at,
        lastHeartbeat: Date.now(),
        ready: false,
        terminal: false,
        tcpForward: false,
        sudo: false,
        sudoNopasswd: false,
        sudoCommands: false,
        terminalPolicy: false,
        terminalConfig: false,
        terminalConfigReported: false,
        health: false,
        disk: false,
        address: false,
        trust: false,
        network: false,
        networkProbes: false,
        route: false,
        healthSession: randomUUID(),
        forwardPacer: new AgentForwardPacer(),
      };
      const old = connections.get(auth.id);
      if (old) {
        terminals.disconnect(auth.id, "AGENT_CONNECTION_REPLACED");
        forwarding.disconnect(auth.id);
        disks.disconnect(auth.id, old.healthSession);
        if (old.processes) processControl.close(old.processes);
        if (old.services) serviceControl.close(old.services);
        old.files?.close();
        old.hostConfig?.close();
        if (old.docker) dockerControl.close(old.docker);
        old.services?.close();
        old.diagnostics?.close();
        old.netSockets?.close();
        old.processes?.close();
      }
      if (old) persistLastBeat(auth.id);
      connections.set(auth.id, c);
      store.activity.connected++;
      old?.socket.close(4001, "Superseded connection");
      socket.on("error", () => {});
      socket.on("close", () => {
        store.activity.disconnected++;
        if (c.processes) processControl.close(c.processes);
        if (c.services) serviceControl.close(c.services);
        c.files?.close();
        c.hostConfig?.close();
        if (c.docker) dockerControl.close(c.docker);
        c.services?.close();
        c.diagnostics?.close();
        c.netSockets?.close();
        c.processes?.close();
        if (connections.get(auth.id) === c) {
          terminals.disconnect(auth.id);
          forwarding.disconnect(auth.id);
          disks.disconnect(auth.id, c.healthSession);
          alerts.guard(() =>
            sources.disconnected(auth.id, Date.now(), upgradeOrMove(auth.id)),
          );
          persistLastBeat(auth.id);
          connections.delete(auth.id);
        }
      });
      socket.on("message", (data, isBinary) => {
        try {
          if (!live(c)) {
            socket.close(4003, "Authorization expired");
            return;
          }
          if (isBinary) fail(400, "JSON_TEXT_REQUIRED");
          const frame = data.toString(),
            frameBytes = Buffer.byteLength(frame);
          store.activity.agent_frames_in++;
          store.activity.agent_bytes_in += frameBytes;
          const env = object(JSON.parse(frame));
          keys(env, ["v", "type", "body"]);
          version(env);
          const b = object(env.body);
          if (env.type !== "tcp.data" && env.type !== "tcp.ack") {
            const terminal = String(env.type).startsWith("terminal.");
            const tcp = String(env.type).startsWith("tcp.");
            const bucket =
              env.type === "agent.network.sockets.result"
                ? "network-snapshot:"
                : tcp
                  ? "tcp-control:"
                  : terminal
                    ? "terminal-output:"
                    : "ws:";
            rate.check(
              bucket + c.deviceId,
              terminal || tcp || bucket === "network-snapshot:" ? 12000 : 1200,
            );
          }
          if (env.type === "agent.hello" || env.type === "agent.heartbeat") {
            keys(b, [
              "agent_version",
              "capabilities",
              "server_url",
              "runtime",
              "trusted_ca_fingerprints",
            ]);
            if (b.capabilities !== undefined) {
              if (
                !Array.isArray(b.capabilities) ||
                b.capabilities.length > 16 ||
                b.capabilities.some(
                  (x: unknown) => typeof x !== "string" || x.length > 64,
                )
              )
                fail(400, "INVALID_CAPABILITIES");
              if (env.type === "agent.hello")
                c.dockerCompose =
                  b.capabilities.includes("docker_compose") ||
                  req.headers["x-farhelm-docker-compose"] === "v1";
              c.scriptLines = b.capabilities.includes("script.lines.v1");
              c.disk = b.capabilities.includes("disk.usage.v1");
              c.route = b.capabilities.includes("agent.route.v1");
              c.terminal = b.capabilities.includes("terminal.pty.v1");
              c.tcpForward = b.capabilities.includes("tcp.forward.v1");
              c.sudo = b.capabilities.includes("terminal.sudo.v1");
              c.terminalPolicy = b.capabilities.includes("terminal.policy.v1");
              c.sudoCommands = b.capabilities.includes(
                "terminal.sudo.command.v1",
              );
              c.sudoNopasswd = b.capabilities.includes(
                "terminal.sudo.nopasswd.v1",
              );
              c.terminalConfig = b.capabilities.includes("terminal.config.v1");
              c.health = b.capabilities.includes("health.probes.v1");
              c.address = b.capabilities.includes("agent.address.v1");
              c.trust = b.capabilities.includes("agent.trust.v1");
              c.network = b.capabilities.includes("agent.network.v1");
              c.networkProbes = b.capabilities.includes(
                "agent.network.probes.v1",
              );
            }
            const agentVersion = str(b.agent_version, 1, 128);
            if (env.type === "agent.heartbeat" && !c.ready)
              fail(400, "HELLO_REQUIRED");
            if (env.type === "agent.heartbeat") store.activity.heartbeats++;
            const at = Date.now();
            if (
              env.type === "agent.hello" ||
              c.reportedVersion !== agentVersion
            ) {
              c.checkpointAt = checkpoints.open(
                c.deviceId,
                agentVersion,
                at,
                () => {
                  if (env.type === "agent.hello") {
                    c.upgrade = upgrades.remember(
                      c.deviceId,
                      agentVersion,
                      b.runtime,
                      Array.isArray(b.capabilities) &&
                        b.capabilities.includes("agent.upgrade.v1"),
                    );
                    installations.activate(c.deviceId);
                    caSync.remember(
                      c.deviceId,
                      c.trust,
                      b.trusted_ca_fingerprints,
                    );
                  }
                },
              );
              c.reportedVersion = agentVersion;
            } else {
              checkpoints.beat(c.deviceId, at, c.checkpointAt!);
            }
            c.lastHeartbeat = at;
            if (!c.ready) {
              c.ready = true;
              alerts.guard(() =>
                sources.connected(c.deviceId, Date.now(), c.healthSession),
              );
              if (c.address) {
                send(c, "agent.address.ready", {
                  server_instance: store.instance,
                });
                if (!networkRoutes.current(c.deviceId).policy)
                  settings.sync.connected(
                    c.deviceId,
                    b.server_url,
                    settings.current(),
                  );
              }
              if (c.netDetails) send(c, "agent.network.details.start", {});
              if (c.resources) send(c, "agent.resources.start", {});
              if (c.metrics) send(c, "agent.metrics.start", {});
              if (c.networkProbes) networkProbes.deliver(c.deviceId);
              networkRoutes.deliver(c.deviceId);
              caSync.connected(c.deviceId);
              dispatch(c.deviceId, true);
              if (c.health)
                send(c, "health.config", health.snapshot(c.deviceId));
              if (c.terminalResumeId)
                send(c, "agent.terminal.resume.ready", {});
              else terminals.reconcile(c.deviceId, "", []);
            }
          } else if (env.type === "agent.terminal.status") {
            if (!c.ready || !c.terminalConfig) fail(400, "HELLO_REQUIRED");
            terminalPrivilege.receive(c.deviceId, b);
            c.terminalConfigReported = true;
          } else if (env.type === "agent.route.status") {
            networkRoutes.receive(c.deviceId, b);
            dispatch(c.deviceId);
          } else if (String(env.type).startsWith("agent.network.probe.")) {
            if (!c.ready || !c.networkProbes)
              fail(400, "NETWORK_PROBES_HELLO_REQUIRED");
            if (env.type === "agent.network.probe.configured")
              networkProbes.applied(c.deviceId, b);
            else if (env.type === "agent.network.probe.rejected")
              networkProbes.rejected(c.deviceId, b);
            else if (env.type === "agent.network.probe.latest") {
              const latest = networkProbes.latest(c.deviceId, b);
              if (latest)
                alerts.guard(() =>
                  sources.probes(
                    c.deviceId,
                    c.healthSession,
                    latest.status,
                    latest.at,
                    latest.expires,
                  ),
                );
            } else if (env.type === "agent.network.probe.event")
              send(
                c,
                "agent.network.probe.ack",
                networkProbes.event(c.deviceId, b),
              );
            else fail(400, "UNKNOWN_MESSAGE_TYPE");
          } else if (
            env.type === "agent.network" ||
            env.type === "agent.network.event"
          ) {
            if (!c.ready || !c.network) fail(400, "NETWORK_HELLO_REQUIRED");
            if (env.type === "agent.network") network.receive(c.deviceId, b);
            else send(c, "agent.network.ack", network.event(c.deviceId, b));
          } else if (env.type === "agent.upgrade.result") {
            if (!c.ready || !c.upgrade?.supported) fail(400, "HELLO_REQUIRED");
            upgrades.result(c.deviceId, b);
          } else if (env.type === "agent.trust.result") {
            if (!c.ready || !c.trust) fail(400, "HELLO_REQUIRED");
            caSync.result(c.deviceId, b);
          } else if (env.type === "agent.address.result") {
            if (!c.ready || !c.address) fail(400, "HELLO_REQUIRED");
            settings.sync.result(c.deviceId, b);
          } else if (env.type === "agent.reauth") {
            keys(b, ["access_token"]);
            const th = hash(str(b.access_token, 43, 43));
            const renewed = db
              .prepare(
                "SELECT expires_at FROM device_tokens WHERE token_hash=? AND device_id=? AND scope='agent-control-output' AND expires_at>?",
              )
              .get(th, c.deviceId, Date.now()) as any;
            if (!renewed) fail(401, "DEVICE_AUTH_INVALID");
            c.tokenHash = th;
            c.expiresAt = renewed.expires_at;
          } else if (env.type === "script.io.result") {
            if (!c.ready || !c.scriptLines) fail(400, "HELLO_REQUIRED");
            agentScriptIo.receive(c.deviceId, b);
          } else if (env.type === "agent.files.result") {
            if (!c.ready || !c.files) fail(400, "FILES_NOT_NEGOTIATED");
            c.files.receive(b);
          } else if (env.type === "agent.host_config.result") {
            if (!c.ready || !c.hostConfig)
              fail(400, "HOST_CONFIG_NOT_NEGOTIATED");
            c.hostConfig.receive(b);
          } else if (env.type === "agent.docker.result") {
            if (!c.ready || !c.docker || !(c.docker.read || c.docker.config))
              fail(400, "DOCKER_NOT_NEGOTIATED");
            c.docker.receive(b);
          } else if (env.type === "agent.services.result") {
            if (!c.ready || !c.services) fail(400, "SERVICES_NOT_NEGOTIATED");
            c.services.receive(b);
          } else if (
            env.type === "agent.processes.result" ||
            env.type === "agent.processes.prepared"
          ) {
            if (!c.ready || !c.processes) fail(400, "PROCESSES_NOT_NEGOTIATED");
            c.processes.receive(b);
          } else if (env.type === "agent.network.diagnostics.result") {
            if (!c.ready || !c.diagnostics)
              fail(400, "DIAGNOSTICS_NOT_NEGOTIATED");
            c.diagnostics.receive(b);
          } else if (env.type === "agent.network.sockets.result") {
            if (!c.ready || !c.netSockets)
              fail(400, "NETWORK_SOCKETS_NOT_NEGOTIATED");
            c.netSockets.receive(b, frameBytes);
          } else if (env.type === "agent.network.details.sample") {
            if (!c.ready || !c.netDetails)
              fail(400, "NETWORK_DETAILS_NOT_NEGOTIATED");
            if (networkRoutes.allowed(c.deviceId)) {
              const record = c.netDetails.receive(c.deviceId, b);
              if (record) {
                metricHistory.append(record);
                alerts.guard(() => sources.network(record, c.healthSession));
              }
            }
          } else if (env.type === "agent.metrics.sample") {
            if (!c.ready || !c.metrics) fail(400, "METRICS_NOT_NEGOTIATED");
            if (frameBytes > 8192) fail(400, "METRICS_TOO_LARGE");
            const sample = c.metrics.receive(b);
            if (sample && networkRoutes.allowed(c.deviceId)) {
              store.activity.host_samples++;
              c.resources?.expect(sample.seq, sample.at);
              alerts.guard(() =>
                sources.host(
                  c.deviceId,
                  c.healthSession,
                  sample.at,
                  sample.reading,
                ),
              );
              metricHistory.append(
                hostRecord(c.deviceId, sample.reading, sample.at, sample.ms),
              );
            }
          } else if (env.type === "agent.resources.sample") {
            if (!c.ready || !c.resources) fail(400, "RESOURCES_NOT_NEGOTIATED");
            if (frameBytes > 49152) fail(400, "RESOURCES_TOO_LARGE");
            if (networkRoutes.allowed(c.deviceId)) {
              const rows = c.resources.receive(c.deviceId, b);
              metricHistory.append(...rows);
              alerts.guard(() =>
                rows.forEach((row) => sources.network(row, c.healthSession)),
              );
            }
          } else if (env.type === "agent.disk.result") {
            if (!c.ready || !c.disk) fail(400, "HELLO_REQUIRED");
            disks.receive(c.deviceId, c.healthSession, b);
          } else if (env.type === "health.result") {
            if (!c.ready || !c.health) fail(400, "HEALTH_HELLO_REQUIRED");
            const observation = health.receive(c.deviceId, b);
            if (observation)
              alerts.guard(() => sources.health(c.deviceId, observation));
          } else if (String(env.type).startsWith("tcp.")) {
            if (!c.ready || !c.tcpForward) fail(400, "FORWARD_HELLO_REQUIRED");
            // Known channels share the Agent pacer. Bound unsolicited traffic
            // separately so bulk database transfers cannot exhaust the control budget.
            if (!forwarding.receive(c.deviceId, c.healthSession, env.type, b))
              rate.check("tcp-stale:" + c.deviceId, 12000);
          } else if (env.type === "terminal.resume.list") {
            if (
              !c.ready ||
              !c.terminalResumeId ||
              c.terminalResumeReady ||
              (c.terminalConfig && !c.terminalConfigReported)
            )
              fail(400, "TERMINAL_RESUME_NOT_NEGOTIATED");
            keys(b, ["session_ids"]);
            if (
              !Array.isArray(b.session_ids) ||
              b.session_ids.length > 128 ||
              new Set(b.session_ids).size !== b.session_ids.length ||
              b.session_ids.some(
                (id: unknown) =>
                  typeof id !== "string" ||
                  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
                    id,
                  ),
              )
            )
              fail(400, "INVALID_TERMINAL_RESUME_LIST");
            c.terminalResumeReady = true;
            terminals.reconcile(c.deviceId, c.terminalResumeId, b.session_ids);
          } else if (String(env.type).startsWith("terminal.")) {
            if (!c.ready) fail(400, "HELLO_REQUIRED");
            terminals.receive(c.deviceId, env.type, b);
          } else if (env.type === "task.event") {
            if (!c.ready) fail(400, "HELLO_REQUIRED");
            const start = performance.now();
            const event = receiveEvent(c.deviceId, b);
            store.activity.events++;
            store.activity.event_ms += performance.now() - start;
            const drop = dropAcks.findIndex(
              (x) => x === "*" || x === event.kind,
            );
            if (drop >= 0) dropAcks.splice(drop, 1);
            else
              send(c, "event.ack", {
                event_id: event.event_id,
                task_id: event.task_id,
                seq: event.seq,
              });
          } else fail(400, "UNKNOWN_MESSAGE_TYPE");
        } catch (e) {
          const err =
            e instanceof ApiError ? e : new ApiError(400, "INVALID_FRAME");
          send(c, "error", { code: err.code });
          if (
            [401, 403, 429].includes(err.statusCode) ||
            err.code === "INVALID_FRAME" ||
            err.code === "UNSUPPORTED_VERSION"
          )
            socket.close(4002, err.code);
        }
      });
    },
  );
  if (config.webDist) {
    const root = realpathSync(resolve(config.webDist));
    const serve = async (req: FastifyRequest, reply: any) => {
      const pathname = new URL(req.url, "https://localhost").pathname;
      if (
        pathname === "/api" ||
        pathname === "/agent" ||
        pathname.startsWith("/api/") ||
        pathname.startsWith("/agent/")
      )
        fail(404, "NOT_FOUND");
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        fail(400, "INVALID_PATH");
      }
      if (
        decoded.includes("\\") ||
        decoded.includes("\0") ||
        decoded.split("/").some((part) => part.startsWith(".") && part !== "")
      )
        fail(404, "NOT_FOUND");
      let path = resolve(root, "." + decoded);
      if (!path.startsWith(root + "/") && path !== root) fail(404, "NOT_FOUND");
      if (!existsSync(path) || statSync(path).isDirectory()) {
        if (extname(path)) fail(404, "NOT_FOUND");
        path = join(root, "index.html");
      }
      const actual = realpathSync(path);
      if (!actual.startsWith(root + "/")) fail(404, "NOT_FOUND");
      const mime: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".ico": "image/x-icon",
        ".woff2": "font/woff2",
        ".json": "application/json",
      };
      reply.header(
        "content-security-policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
      );
      return reply
        .type(mime[extname(actual)] ?? "application/octet-stream")
        .send(await readFile(actual));
    };
    app.get("/", serve);
    app.get("/*", serve);
  }
  let ticks = 0;
  const timer = setInterval(() => {
    try {
      const now = Date.now();
      ++ticks;
      alerts.guard(() => serviceMonitor.tick(now));
      if (ticks % 5 === 1) alerts.guard(() => sources.tick(now));
      if (ticks % 60 === 1) alerts.guard(() => alerts.trim(now));
      sshNetwork.expire();
      if (ticks % 60 === 1) trimNetwork(store, now);
      processControl.tick(now);
      serviceControl.tick(now);
      dockerControl.tick(now);
      stacks.tick(now);
      fileControl.tick(now);
      certCenter.tick(now);
      for (const c of connections.values()) {
        c.services?.expire();
        c.netSockets?.expire();
      }
      for (const [id, result] of sshScriptResults)
        persistSshScriptResult(id, result);
      terminals.tick();
      forwarding.tick();
      tcpMappings.tick();
      settings.sync.flush();
      caSync.flush();
      terminalPrivilege.flush();
      upgrades.tick();
      for (const c of connections.values()) {
        if (!live(c) || now - c.lastHeartbeat > heartbeatTimeout) {
          terminals.disconnect(
            c.deviceId,
            now - c.lastHeartbeat > heartbeatTimeout
              ? "AGENT_HEARTBEAT_TIMEOUT"
              : "AGENT_AUTH_OR_TRANSPORT_EXPIRED",
          );
          forwarding.disconnect(c.deviceId);
          c.socket.close(4003, "Authorization or heartbeat expired");
          if (connections.get(c.deviceId) === c) {
            persistLastBeat(c.deviceId);
            connections.delete(c.deviceId);
          }
        }
      }
      if (ticks % 5 === 0 && connections.size)
        for (const row of waitingDevices.all()) dispatch(String(row.device_id));
      // Advance only after commit. The next beat may arrive after the due tick.
      for (const id of checkpoints.flush(now)) {
        const connection = connections.get(id);
        if (connection?.ready) connection.checkpointAt = now + 28000;
      }
      db.prepare("DELETE FROM challenges WHERE expires_at<?").run(now - 60000);
      db.prepare("DELETE FROM device_tokens WHERE expires_at<?").run(now);
      db.prepare("DELETE FROM user_sessions WHERE expires_at<?").run(now);
      if (ticks % 60 === 0) totp.expire(now);
    } catch {
      terminals.close();
      forwarding.close();
      tcpMappings.stopAll("STORAGE_UNAVAILABLE");
      for (const c of connections.values())
        c.socket.close(1011, "Storage unavailable");
    }
  }, 1000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    for (const run of sshScriptRuns.values()) run.controller.abort();
    await Promise.all([...sshScriptRuns.values()].map((run) => run.done));
    for (const [id, result] of sshScriptResults)
      persistSshScriptResult(id, result);
    await disks.close();
    await metricHistory.close();
    terminals.close();
    forwarding.close();
    await tcpMappings.close();
    await ssh?.close();
    await deviceConnections.close();
    for (const c of connections.values()) c.socket.terminate();
    connections.clear();
    await certCenter.close();
    try {
      checkpoints.flush(Infinity);
    } finally {
      store.close();
    }
  });
  const testHooks = config.testMode
    ? {
        dropNextAck(kind: "accepted" | "started" | "finished" | "*" = "*") {
          dropAcks.push(kind);
        },
        disconnectDevice(id: string) {
          connections.get(id)?.socket.terminate();
        },
        replayTask(id: string) {
          const row = store.task(id),
            c = connections.get(row.device_id);
          if (c) send(c, "task.assign", JSON.parse(row.task_json));
        },
        receiveEvent,
        scanCertificates: () => certCenter.scan(Date.now()),
        drainCertificates: certCenter.drain,
        connections: () => connections.size,
      }
    : undefined;
  await app.ready();
  try {
    ssh = prepareSsh();
    await ssh?.listen();
  } catch (error) {
    await app.close();
    throw error;
  }
  releaseSync.start();
  return {
    app,
    store,
    testHooks,
    ssh,
    webReady: (protocol: string) =>
      !!web && (protocol !== "https" || !!tlsOptions),
    async configureWeb(binding: WebBinding, origin?: string | null) {
      if (!web) throw Error("Separate web listener is unavailable");
      await web.configure(binding);
      webEnabled = binding.enabled;
      webProtocol = binding.protocol;
      config.consoleOrigin = origin ?? undefined;
    },
    legacyAgentConnections: () =>
      [...connections.values()].filter((c) => c.webIngress && live(c)).length,
    close: () => app.close(),
  };
}
