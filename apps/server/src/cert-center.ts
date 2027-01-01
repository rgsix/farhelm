import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  accountEmail,
  accountKey,
  day,
  domainList,
  issuanceError,
  issueDnsCertificate,
  parsePem,
  validity,
  visibleStatus,
  type AcmeIssuer,
} from "./cert-center-acme.js";
import {
  booleanFlag,
  certDeployer,
  publicDeployment,
  type Deployment,
  type DeployOptions,
} from "./cert-deploy.js";
import {
  dnsCredentials,
  dnsProvider,
  providerKind,
  type DnsFetch,
  type Provider,
} from "./dns-providers.js";
import { registerHttpsSites, coversDomain } from "./cert-https-sites.js";
import { writeBody } from "./service-policy.js";
import { API_TOKEN_OWNER_ROLE, type User } from "./types.js";
import { hasPermission } from "./permissions.js";
import { fail, integer, keys, object, str, type RateLimiter } from "./util.js";

type Options = DeployOptions & {
  userAuth: (req: FastifyRequest) => User;
  admin: (req: FastifyRequest) => User;
  rate: RateLimiter;
  issuer?: AcmeIssuer;
  dnsFetch?: DnsFetch;
  propagationMs?: number;
};
type RecordInfo = {
  id: string;
  name: string;
  revision: number;
  created_at: number;
  updated_at: number;
};
type DnsRow = RecordInfo & { provider: Provider; credentials_enc: string };
const statuses = [
  "pending",
  "valid",
  "issuing",
  "renewing",
  "expiring",
  "expired",
  "error",
] as const;
type Certificate = RecordInfo & {
  source: "manual" | "acme_dns";
  domains_json: string;
  dns_provider_id: string | null;
  acme_email: string | null;
  acme_account_key_enc: string | null;
  auto_renew: number;
  renew_before_days: number;
  status: (typeof statuses)[number];
  cert_pem: string | null;
  key_enc: string | null;
  subject: string | null;
  issuer: string | null;
  fingerprint: string | null;
  valid_from: number | null;
  expires_at: number | null;
  last_error: string | null;
  last_attempt_at: number | null;
  next_attempt_at: number | null;
  retry_allowed_at: number | null;
};
const base = "/api/v1/cert-center";
const providers = base + "/dns-providers",
  certificates = base + "/certificates",
  path = certificates + "/:id";
const targets = path + "/deployments",
  target = targets + "/:deploymentId";
const deploymentFields = [
  "device_id",
  "root_id",
  "target_dir",
  "cert_filename",
  "key_filename",
  "auto_deploy",
  "reload_kind",
  "reload_target",
  "reload_action",
];
const sourceFields = ["acme_email", "dns_provider_id", "auto_renew"];
function nameOf(value: unknown) {
  const name = str(value, 1, 80).trim();
  if (!name || /[\x00-\x1f\x7f-\x9f]/.test(name)) fail(400, "INVALID_NAME");
  return name;
}
function checkRevision(b: Record<string, any>, row: { revision: number }) {
  if (integer(b.revision, 1, Number.MAX_SAFE_INTEGER) !== row.revision)
    fail(409, "REVISION_CONFLICT");
}
function publicDns({
  id,
  name,
  provider,
  revision,
  created_at,
  updated_at,
}: DnsRow) {
  return {
    id,
    name,
    provider,
    credential_summary:
      provider === "cloudflare"
        ? "API Token ••••"
        : provider === "aliyun"
          ? "AccessKey ••••"
          : "SecretId / SecretKey ••••",
    revision,
    created_at,
    updated_at,
  };
}
function idOf(req: FastifyRequest) {
  return str((req.params as { id: string }).id, 1, 128);
}

export function registerCertCenter(app: FastifyInstance, d: Options) {
  const {
    store,
    store: { db },
    secrets,
  } = d;
  const controller = new AbortController(),
    signal = controller.signal;
  const deployer = certDeployer(d, signal);
  const issuer = d.issuer ?? issueDnsCertificate;
  function provider(id: string) {
    const row = db.prepare("SELECT * FROM dns_providers WHERE id=?").get(id) as
      DnsRow | undefined;
    if (!row) fail(404, "DNS_PROVIDER_NOT_FOUND");
    return row;
  }
  // NULL represents global access. An empty JSON array grants no devices.
  const visibleCertificate = `($scope IS NULL OR id IN (
    SELECT cert_id FROM cert_deployments WHERE device_id IN (SELECT value FROM json_each($scope))
    UNION
    SELECT cert_id FROM https_proxy_sites WHERE device_id IN (SELECT value FROM json_each($scope))
  ))`;
  function certificate(id: string, scope: string | null = null) {
    const c = db
      .prepare(
        `SELECT * FROM managed_certificates WHERE id=? AND ${visibleCertificate}`,
      )
      .get({ $scope: scope }, id) as Certificate | undefined;
    if (!c) fail(404, "CERT_NOT_FOUND");
    return c;
  }
  function deployments(id: string, scope: string | null = null) {
    return db
      .prepare(
        `SELECT * FROM cert_deployments WHERE cert_id=?
         AND ($scope IS NULL OR device_id IN (SELECT value FROM json_each($scope)))
         ORDER BY created_at,id`,
      )
      .all({ $scope: scope }, id) as Deployment[];
  }
  function deployment(req: FastifyRequest) {
    const id = str(
      (req.params as { deploymentId: string }).deploymentId,
      1,
      128,
    );
    const row = db
      .prepare("SELECT * FROM cert_deployments WHERE cert_id=? AND id=?")
      .get(idOf(req), id) as Deployment | undefined;
    if (!row) fail(404, "CERT_DEPLOYMENT_NOT_FOUND");
    return row;
  }
  function summary(c: Certificate, rows: Deployment[]) {
    const states = rows.map((r) => r.last_status);
    const deployment_status =
      ["deploying", "failed", "partial", "idle", "succeeded"].find((s) =>
        states.some((x) => x === s),
      ) ?? "idle";
    return {
      id: c.id,
      name: c.name,
      source: c.source,
      domains: JSON.parse(c.domains_json) as string[],
      dns_provider_id: c.dns_provider_id,
      acme_email: c.acme_email,
      auto_renew: !!c.auto_renew,
      renew_before_days: c.renew_before_days,
      status: visibleStatus(c),
      subject: c.subject,
      issuer: c.issuer,
      fingerprint: c.fingerprint,
      valid_from: c.valid_from,
      expires_at: c.expires_at,
      days_remaining:
        c.expires_at === null
          ? null
          : Math.ceil((c.expires_at - Date.now()) / day),
      last_error: c.last_error,
      last_attempt_at: c.last_attempt_at,
      next_attempt_at: c.next_attempt_at,
      retry_allowed_at: c.retry_allowed_at,
      deployment_count: rows.length,
      deployment_status,
      revision: c.revision,
      created_at: c.created_at,
      updated_at: c.updated_at,
    };
  }
  function detail(id: string, scope: string | null = null) {
    const c = certificate(id, scope);
    const rows = deployments(id, scope);
    return {
      v: 1,
      certificate: {
        ...summary(c, rows),
        cert_pem: c.cert_pem,
        deployments: rows.map(publicDeployment),
      },
    };
  }
  function idle(c: Certificate) {
    if (
      c.status === "issuing" ||
      c.status === "renewing" ||
      db
        .prepare(
          "SELECT 1 FROM cert_deployments WHERE cert_id=? AND last_status='deploying'",
        )
        .get(c.id)
    )
      fail(409, "CERT_BUSY");
  }
  function savePem(
    id: string,
    pem: ReturnType<typeof parsePem>,
    days: number,
    renew: boolean,
  ) {
    const next = renew
      ? Math.max(Date.now() + day / 2, pem.expires_at - days * day)
      : null;
    db.prepare(
      "UPDATE managed_certificates SET cert_pem=?,key_enc=?,subject=?,issuer=?,fingerprint=?,valid_from=?,expires_at=?,status=?,last_error=NULL,next_attempt_at=?,retry_allowed_at=NULL WHERE id=?",
    ).run(
      pem.cert_pem,
      secrets.seal("managed-cert:" + id, { pem: pem.key_pem }),
      pem.subject,
      pem.issuer,
      pem.fingerprint,
      pem.valid_from,
      pem.expires_at,
      validity(pem.expires_at, days),
      next,
      id,
    );
  }

  // Jobs start only after their requesting transaction commits. The queue
  // captures IDs, not Fastify requests, credentials or plaintext PEMs.
  let pending = Promise.resolve();
  function schedule(job: () => Promise<void>) {
    pending = pending.then(job).catch(() => {
      app.log.error("Certificate center job could not persist its outcome");
    });
  }
  function enqueue(rows: Deployment[], actor?: string) {
    for (const row of rows) {
      const actorId = actor ?? row.actor_id;
      deployer.begin(row, actorId);
      schedule(async () => {
        const current = db
          .prepare("SELECT * FROM cert_deployments WHERE id=?")
          .get(row.id) as Deployment | undefined;
        if (
          current?.last_status === "deploying" &&
          current.revision === row.revision + 1
        )
          await deployer.run(current, actorId);
      });
    }
  }
  function autoDeploy(id: string) {
    enqueue(deployments(id).filter((r) => r.auto_deploy));
  }
  function start(c: Certificate, actor: string | null) {
    idle(c);
    if (c.source !== "acme_dns") fail(409, "CERT_NOT_ACME");
    const now = Date.now();
    if (c.retry_allowed_at && now < c.retry_allowed_at)
      fail(409, "CERT_RETRY_LATER");
    const status = c.cert_pem ? "renewing" : "issuing";
    db.prepare(
      "UPDATE managed_certificates SET status=?,last_attempt_at=?,next_attempt_at=NULL,last_error=NULL,updated_at=?,revision=revision+1 WHERE id=?",
    ).run(status, now, now, c.id);
    store.audit("cert_center.certificate_issued", actor, null, null, {
      cert_id: c.id,
      status,
    });
    const id = c.id,
      revision = c.revision + 1;
    const previousDelay =
      c.last_attempt_at && c.retry_allowed_at
        ? c.retry_allowed_at - c.last_attempt_at
        : 0;
    schedule(() => issue(id, revision, actor, previousDelay));
  }
  async function issue(
    id: string,
    revision: number,
    actor: string | null,
    previousDelay: number,
  ) {
    const c = db
      .prepare(
        "SELECT * FROM managed_certificates WHERE id=? AND revision=? AND status IN ('issuing','renewing')",
      )
      .get(id, revision) as Certificate | undefined;
    if (!c) return;
    try {
      signal.throwIfAborted();
      d.availableStorage();
      const source = provider(c.dns_provider_id!);
      const domains = domainList(JSON.parse(c.domains_json));
      const result = await issuer({
        accountKey: secrets.open("acme-account:" + id, c.acme_account_key_enc!)
          .pem!,
        domains,
        email: c.acme_email!,
        signal,
        propagationMs: d.propagationMs ?? 15_000,
        dns: dnsProvider(
          {
            provider: source.provider,
            credentials: secrets.open(
              "dns-provider:" + source.id,
              source.credentials_enc,
            ),
          },
          d.dnsFetch,
        ),
      });
      signal.throwIfAborted();
      const pem = parsePem(result.cert_pem, result.key_pem);
      if (
        pem.expires_at <= Date.now() ||
        pem.valid_from > Date.now() ||
        pem.dnsNames.length !== domains.length ||
        !domains.every((n) => pem.dnsNames.includes(n))
      )
        fail(502, "ACME_CERT_INVALID");
      store.transaction(() => {
        savePem(id, pem, c.renew_before_days, !!c.auto_renew);
        db.prepare(
          "UPDATE managed_certificates SET revision=revision+1,updated_at=? WHERE id=?",
        ).run(Date.now(), id);
        store.audit("cert_center.certificate_issued", actor, null, null, {
          cert_id: id,
          status: "succeeded",
        });
        autoDeploy(id);
      });
    } catch (error) {
      const code = signal.aborted ? "ACME_INTERRUPTED" : issuanceError(error),
        now = Date.now();
      const retry =
        now +
        (code === "ACME_RATE_LIMITED"
          ? day
          : Math.min(day, Math.max(15 * 60_000, previousDelay * 2)));
      store.transaction(() => {
        db.prepare(
          "UPDATE managed_certificates SET status='error',last_error=?,next_attempt_at=?,retry_allowed_at=?,revision=revision+1,updated_at=? WHERE id=?",
        ).run(code, c.auto_renew ? retry : null, retry, now, id);
        store.audit("cert_center.certificate_issued", actor, null, null, {
          cert_id: id,
          status: "error",
        });
      });
    }
  }

  function saveProvider(req: FastifyRequest, actor: string, old?: DnsRow) {
    const b = writeBody(req, [
      "name",
      "provider",
      "credentials",
      ...(old ? ["revision", "keep_credentials"] : []),
    ]);
    if (old) checkRevision(b, old);
    const name = nameOf(b.name === undefined ? old?.name : b.name);
    const kind = providerKind(
      b.provider === undefined ? old?.provider : b.provider,
    );
    const keep = booleanFlag(
      b.keep_credentials,
      !!old && b.credentials === undefined,
    );
    if (keep && (!old || old.provider !== kind || b.credentials !== undefined))
      fail(400, "INVALID_DNS_CREDENTIALS");
    const id = old?.id ?? randomUUID(),
      now = Date.now();
    if (
      db
        .prepare("SELECT 1 FROM dns_providers WHERE name=? AND id<>?")
        .get(name, id)
    )
      fail(409, "DNS_PROVIDER_NAME_EXISTS");
    const enc = keep
      ? old!.credentials_enc
      : secrets.seal("dns-provider:" + id, dnsCredentials(kind, b.credentials));
    if (old) {
      if (
        db
          .prepare(
            "SELECT 1 FROM managed_certificates WHERE dns_provider_id=? AND status IN ('issuing','renewing')",
          )
          .get(id)
      )
        fail(409, "CERT_BUSY");
      db.prepare(
        "UPDATE dns_providers SET name=?,provider=?,credentials_enc=?,revision=revision+1,updated_at=? WHERE id=?",
      ).run(name, kind, enc, now, id);
    } else
      db.prepare(
        "INSERT INTO dns_providers(id,name,provider,credentials_enc,created_at,updated_at) VALUES(?,?,?,?,?,?)",
      ).run(id, name, kind, enc, now, now);
    store.audit("cert_center.dns_provider_changed", actor, null, null, {
      provider_id: id,
      operation: old ? "update" : "create",
    });
    return { v: 1, provider: publicDns(provider(id)) };
  }
  function saveCertificate(
    req: FastifyRequest,
    actor: string,
    old?: Certificate,
  ) {
    const source = old?.source ?? object(req.body).source;
    if (source !== "manual" && source !== "acme_dns")
      fail(400, "INVALID_CERT_SOURCE");
    const manual = source === "manual";
    const b = writeBody(req, [
      "name",
      "renew_before_days",
      old ? "revision" : "source",
      ...(manual
        ? ["cert_pem", "key_pem"]
        : [...sourceFields, ...(old ? [] : ["domains", "issue_now"])]),
    ]);
    if (old) {
      checkRevision(b, old);
      idle(old);
    }
    const id = old?.id ?? randomUUID(),
      now = Date.now();
    const name = nameOf(b.name === undefined ? old?.name : b.name);
    const days = integer(
      b.renew_before_days === undefined
        ? (old?.renew_before_days ?? 30)
        : b.renew_before_days,
      7,
      60,
    );
    const pem =
      manual && (!old || b.cert_pem !== undefined || b.key_pem !== undefined)
        ? parsePem(b.cert_pem, b.key_pem)
        : null;
    const domains =
      pem?.domains ??
      (old ? JSON.parse(old.domains_json) : domainList(b.domains));
    if (
      old &&
      pem &&
      db
        .prepare("SELECT domain FROM https_proxy_sites WHERE cert_id=?")
        .all(id)
        .some((s) => !coversDomain(pem.domains, String(s.domain)))
    )
      fail(400, "CERT_DOMAIN_MISMATCH");
    const dns = manual
      ? null
      : provider(
          str(
            b.dns_provider_id === undefined
              ? old?.dns_provider_id
              : b.dns_provider_id,
            1,
            128,
          ),
        ).id;
    const email = manual
      ? null
      : accountEmail(
          b.acme_email === undefined ? old?.acme_email : b.acme_email,
        );
    const renew =
      !manual && booleanFlag(b.auto_renew, old ? !!old.auto_renew : true);
    if (old) {
      const next = renew
        ? old.status === "error"
          ? old.retry_allowed_at
          : old.expires_at === null
            ? null
            : old.renew_before_days === days && old.next_attempt_at !== null
              ? old.next_attempt_at
              : old.expires_at - days * day
        : null;
      db.prepare(
        "UPDATE managed_certificates SET name=?,domains_json=?,dns_provider_id=?,acme_email=?,auto_renew=?,renew_before_days=?,next_attempt_at=?,revision=revision+1,updated_at=? WHERE id=?",
      ).run(
        name,
        JSON.stringify(domains),
        dns,
        email,
        Number(renew),
        days,
        next,
        now,
        id,
      );
    } else {
      const account = manual
        ? null
        : secrets.seal("acme-account:" + id, { pem: accountKey() });
      db.prepare(
        "INSERT INTO managed_certificates(id,name,source,domains_json,dns_provider_id,acme_email,acme_account_key_enc,auto_renew,renew_before_days,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)",
      ).run(
        id,
        name,
        source,
        JSON.stringify(domains),
        dns,
        email,
        account,
        Number(renew),
        days,
        now,
        now,
      );
    }
    store.audit("cert_center.certificate_changed", actor, null, null, {
      cert_id: id,
      operation: old ? "update" : "create",
    });
    if (pem) {
      savePem(id, pem, days, false);
      if (old) autoDeploy(id);
    }
    if (!old && !manual && booleanFlag(b.issue_now, true))
      start(certificate(id), actor);
    return detail(id);
  }
  function saveTarget(
    req: FastifyRequest,
    user: User,
    b: Record<string, any>,
    old?: Deployment,
  ) {
    const c = certificate(idOf(req));
    if (old) checkRevision(b, old);
    return {
      v: 1,
      deployment: publicDeployment(deployer.save(c.id, user, b, old)),
    };
  }
  function defaultRoot(req: FastifyRequest, user: User, device: string) {
    return deployer.defaultRoot(user, device, () => {
      if (d.admin(req).id !== user.id) fail(403, "PERMISSION_DENIED");
    });
  }
  function read(req: FastifyRequest, fields: string[] = []) {
    const user = d.userAuth(req);
    if (user.api_token_id) {
      if (user[API_TOKEN_OWNER_ROLE] !== "admin") fail(403, "ADMIN_REQUIRED");
      if (!hasPermission(user, "devices.read")) fail(403, "PERMISSION_DENIED");
    } else if (user.role !== "admin") fail(403, "ADMIN_REQUIRED");
    d.rate.check("cert-read:" + user.id, 180);
    const query = object(req.query);
    keys(query, fields);
    return { query, scope: user.device_scope };
  }
  function writeUser(req: FastifyRequest) {
    const user = d.admin(req);
    if (user.api_token_id) fail(403, "INTERACTIVE_LOGIN_REQUIRED");
    d.rate.check("cert-write:" + user.id, 60);
    keys(object(req.query), []);
    d.availableStorage();
    return user;
  }
  function write(req: FastifyRequest, run: (user: User) => unknown) {
    const user = writeUser(req);
    return store.transaction(() => run(user));
  }
  registerHttpsSites(app, {
    store,
    stacks: d.stacks,
    fileSession: d.fileSession,
    deployer,
    read,
    writeUser,
    defaultRoot,
    checkRevision,
    readyCertificate(id) {
      const c = certificate(id);
      if (!c.cert_pem || !c.key_enc) fail(409, "CERT_NOT_READY");
      idle(c);
      return {
        domains: JSON.parse(c.domains_json) as string[],
        fingerprint: c.fingerprint,
      };
    },
  });
  app.get(providers, async (req) => {
    const user = d.admin(req);
    d.rate.check("cert-read:" + user.id, 180);
    keys(object(req.query), []);
    const rows = db
      .prepare("SELECT * FROM dns_providers ORDER BY name,id")
      .all() as DnsRow[];
    return { v: 1, items: rows.map(publicDns) };
  });
  app.post(providers, async (req) =>
    write(req, (user) => saveProvider(req, user.id)),
  );
  app.put(providers + "/:id", async (req) =>
    write(req, (user) => saveProvider(req, user.id, provider(idOf(req)))),
  );
  app.delete(providers + "/:id", async (req) =>
    write(req, (user) => {
      const row = provider(idOf(req));
      checkRevision(writeBody(req, ["revision"]), row);
      if (
        db
          .prepare("SELECT 1 FROM managed_certificates WHERE dns_provider_id=?")
          .get(row.id)
      )
        fail(409, "DNS_PROVIDER_IN_USE");
      db.prepare("DELETE FROM dns_providers WHERE id=?").run(row.id);
      store.audit("cert_center.dns_provider_changed", user.id, null, null, {
        provider_id: row.id,
        operation: "delete",
      });
      return { v: 1 };
    }),
  );
  app.get(certificates, async (req) => {
    const { query, scope } = read(req, ["q", "status", "source"]);
    const filter = scope === "*" ? null : JSON.stringify(scope);
    const q = str(query.q ?? "", 0, 256)
      .trim()
      .toLowerCase();
    const status = str(query.status ?? "", 0, 32),
      source = str(query.source ?? "", 0, 32);
    if (status && !statuses.some((x) => x === status))
      fail(400, "INVALID_CERT_STATUS");
    if (source && !["manual", "acme_dns"].includes(source))
      fail(400, "INVALID_CERT_SOURCE");
    const rows = db
      .prepare(
        `SELECT id,name,source,domains_json,dns_provider_id,acme_email,auto_renew,renew_before_days,status,
      subject,issuer,fingerprint,valid_from,expires_at,last_error,last_attempt_at,next_attempt_at,retry_allowed_at,
      revision,created_at,updated_at FROM managed_certificates WHERE ${visibleCertificate} ORDER BY updated_at DESC,id`,
      )
      .all({ $scope: filter }) as Certificate[];
    return {
      v: 1,
      items: rows
        .filter(
          (c) =>
            (!status || visibleStatus(c) === status) &&
            (!source || source === c.source) &&
            (!q ||
              c.name.toLowerCase().includes(q) ||
              (JSON.parse(c.domains_json) as string[]).some((n) =>
                n.includes(q),
              )),
        )
        .map((c) => summary(c, deployments(c.id, filter))),
    };
  });
  app.get(path, async (req) => {
    const { scope } = read(req);
    return detail(idOf(req), scope === "*" ? null : JSON.stringify(scope));
  });
  const pemOptions = { bodyLimit: 1024 * 1024 };
  app.post(certificates, pemOptions, async (req) =>
    write(req, (user) => saveCertificate(req, user.id)),
  );
  app.put(path, pemOptions, async (req) =>
    write(req, (user) => saveCertificate(req, user.id, certificate(idOf(req)))),
  );
  app.delete(path, async (req) =>
    write(req, (user) => {
      const c = certificate(idOf(req));
      checkRevision(writeBody(req, ["revision"]), c);
      if (
        db.prepare("SELECT 1 FROM https_proxy_sites WHERE cert_id=?").get(c.id)
      )
        fail(409, "CERT_SITE_IN_USE");
      idle(c);
      db.prepare("DELETE FROM managed_certificates WHERE id=?").run(c.id);
      store.audit("cert_center.certificate_changed", user.id, null, null, {
        cert_id: c.id,
        operation: "delete",
      });
      return { v: 1 };
    }),
  );
  app.post(path + "/issue", async (req) =>
    write(req, (user) => {
      d.rate.check("cert-issue:" + user.id, 10);
      const c = certificate(idOf(req));
      checkRevision(writeBody(req, ["revision"]), c);
      start(c, user.id);
      return detail(c.id);
    }),
  );
  app.post(targets, async (req) => {
    const user = writeUser(req);
    const b = writeBody(req, deploymentFields);
    if (b.root_id !== undefined)
      return store.transaction(() => saveTarget(req, user, b));
    certificate(idOf(req));
    const root = await defaultRoot(req, user, str(b.device_id, 1, 128));
    return store.transaction(() =>
      saveTarget(req, user, { ...b, root_id: root.id }),
    );
  });
  app.put(target, async (req) =>
    write(req, (user) =>
      saveTarget(
        req,
        user,
        writeBody(req, [...deploymentFields, "revision"]),
        deployment(req),
      ),
    ),
  );
  app.delete(target, async (req) =>
    write(req, (user) => {
      const row = deployment(req);
      checkRevision(writeBody(req, ["revision"]), row);
      if (row.last_status === "deploying") fail(409, "CERT_BUSY");
      db.prepare("DELETE FROM cert_deployments WHERE id=?").run(row.id);
      store.audit(
        "cert_center.deployment_changed",
        user.id,
        row.device_id,
        null,
        { cert_id: row.cert_id, deployment_id: row.id, operation: "delete" },
      );
      return { v: 1 };
    }),
  );
  for (const route of [path, target])
    app.post(route + "/deploy", async (req) =>
      write(req, (user) => {
        d.rate.check("cert-deploy:" + user.id, 20);
        const c = certificate(idOf(req)),
          row = route === target ? deployment(req) : null;
        checkRevision(writeBody(req, ["revision"]), row ?? c);
        idle(c);
        if (!c.cert_pem) fail(409, "CERT_NOT_READY");
        const rows = row ? [row] : deployments(c.id);
        if (!rows.length) fail(409, "CERT_NO_DEPLOYMENTS");
        enqueue(rows, user.id);
        return detail(c.id);
      }),
    );

  // Do not repeat an ambiguous write or restart after a process crash.
  const now = Date.now();
  db.prepare(
    "UPDATE managed_certificates SET status='error',last_error='ACME_INTERRUPTED',retry_allowed_at=?,next_attempt_at=CASE WHEN auto_renew=1 THEN ? END,updated_at=?,revision=revision+1 WHERE status IN ('issuing','renewing')",
  ).run(now + 900000, now + 900000, now);
  db.prepare(
    "UPDATE cert_deployments SET last_status='failed',last_error='CERT_DEPLOY_INTERRUPTED',updated_at=? WHERE last_status='deploying'",
  ).run(now);

  let lastScan = 0;
  function scan(now: number) {
    if (signal.aborted) return;
    lastScan = now;
    const rows = db
      .prepare(
        "SELECT * FROM managed_certificates WHERE source='acme_dns' AND auto_renew=1 AND status NOT IN ('pending','issuing','renewing') AND (expires_at IS NULL OR expires_at-?<=renew_before_days*86400000) AND (next_attempt_at IS NULL OR next_attempt_at<=?) AND (retry_allowed_at IS NULL OR retry_allowed_at<=?) AND NOT EXISTS(SELECT 1 FROM cert_deployments WHERE cert_id=managed_certificates.id AND last_status='deploying') ORDER BY next_attempt_at LIMIT 16",
      )
      .all(now, now, now) as Certificate[];
    for (const row of rows) store.transaction(() => start(row, null));
  }
  async function drain() {
    let active;
    do {
      active = pending;
      await active;
    } while (active !== pending);
  }
  return {
    scan,
    drain,
    tick(now: number) {
      deployer.reconcileReloads();
      if (now - lastScan >= 60_000) scan(now);
    },
    async close() {
      controller.abort();
      await drain();
    },
  };
}
