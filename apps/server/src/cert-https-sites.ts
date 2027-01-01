import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { validCertDomain, visibleStatus } from "./cert-center-acme.js";
import {
  booleanFlag,
  certificateDirectory,
  publicDeployment,
  type certDeployer,
  type Deployment,
  type DeployOptions,
} from "./cert-deploy.js";
import { maximumYaml } from "./compose-config.js";
import { writeBody } from "./service-policy.js";
import type { Scope, User } from "./types.js";
import { ApiError, fail, keys, object, str } from "./util.js";

type StatusInfo = Parameters<typeof visibleStatus>[0];
type Options = Pick<DeployOptions, "store" | "stacks" | "fileSession"> & {
  deployer: ReturnType<typeof certDeployer>;
  read(
    req: FastifyRequest,
    fields: string[],
  ): { query: Record<string, any>; scope: Scope };
  writeUser(req: FastifyRequest): User;
  defaultRoot(
    req: FastifyRequest,
    user: User,
    device: string,
  ): Promise<{ id: string; path: string }>;
  checkRevision(body: Record<string, any>, row: { revision: number }): void;
  readyCertificate(id: string): {
    domains: string[];
    fingerprint: string | null;
  };
};
type Gateway = {
  device_id: string;
  root_id: string;
  certs_subdir: string;
  stack_id: string | null;
  bind_address: string;
  http_port: number;
  https_port: number;
  revision: number;
};
type Site = {
  id: string;
  device_id: string;
  cert_id: string;
  domain: string;
  upstream: string;
  enabled: number;
  revision: number;
};
type Change =
  | { operation: "create" | "update" | "delete"; site: Site }
  | { operation: "update" | "sync"; site?: never };
type Delivery = {
  row: Deployment;
  created: boolean;
  write: boolean;
  fingerprint: string | null;
};

const sites = "/api/v1/cert-center/sites",
  gateways = "/api/v1/cert-center/gateways/:deviceId",
  stackName = "farhelm-https-gateway";
const gatewayFields = ["bind_address", "http_port", "https_port"];
const siteFields = ["domain", "cert_id", "upstream", "enabled"];

function domainOf(raw: unknown) {
  if (
    typeof raw !== "string" ||
    raw.includes("*") ||
    !validCertDomain(raw) ||
    isIP(raw)
  )
    fail(400, "INVALID_SITE_DOMAIN");
  return raw;
}
export function coversDomain(domains: string[], domain: string) {
  const wildcard = "*" + domain.slice(domain.indexOf("."));
  return domains.some(
    (name) => name === domain || (name === wildcard && validCertDomain(name)),
  );
}

function port(value: number) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}
function upstreamOf(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 267)
    fail(400, "INVALID_SITE_UPSTREAM");
  const parts =
    /^(?:(https?:\/\/)?([a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\]):)?([0-9]{1,5})$/.exec(
      raw,
    );
  if (!parts || !port(Number(parts[3]))) fail(400, "INVALID_SITE_UPSTREAM");
  let host = parts[2]?.toLowerCase() ?? "localhost";
  if (host.startsWith("[")) {
    if (isIP(host.slice(1, -1)) !== 6) fail(400, "INVALID_SITE_UPSTREAM");
  } else if (
    isIP(host) !== 4 &&
    !validCertDomain(host) &&
    !/^(?!\d+$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)
  ) {
    fail(400, "INVALID_SITE_UPSTREAM");
  }
  if (host === "localhost" || host === "127.0.0.1")
    host = "host.docker.internal";
  return (parts[1] ?? "") + host + ":" + Number(parts[3]);
}

function configure(g: Gateway, input: Record<string, any>) {
  const bind_address =
      input.bind_address === undefined ? g.bind_address : input.bind_address,
    http_port = input.http_port === undefined ? g.http_port : input.http_port,
    https_port =
      input.https_port === undefined ? g.https_port : input.https_port;
  if (
    typeof bind_address !== "string" ||
    !isIP(bind_address) ||
    bind_address.includes("%") ||
    !port(http_port) ||
    !port(https_port) ||
    http_port === https_port ||
    (input.root_id !== undefined && input.root_id !== g.root_id) ||
    (input.certs_subdir !== undefined && input.certs_subdir !== g.certs_subdir)
  )
    fail(400, "INVALID_GATEWAY_CONFIG");
  return { ...g, bind_address, http_port, https_port };
}
function hostDir(g: Gateway, path: string) {
  return path.replace(/\/$/, "") + "/" + g.certs_subdir;
}

function compose(g: Gateway, path: string, enabled: Site[]) {
  // JSON quoting protects YAML scalars. Compose still interprets '$' and
  // splits short volume specs at ':', even inside quoted strings.
  const dir = hostDir(g, path);
  certificateDirectory(path, g.certs_subdir, true);
  const address =
      isIP(g.bind_address) === 6 ? "[" + g.bind_address + "]" : g.bind_address,
    suffix = g.https_port === 443 ? "" : ":" + g.https_port;
  const lines = [
    "services:",
    "  caddy-gateway:",
    "    image: caddy:2-alpine",
    "    restart: unless-stopped",
    // Compose's service hash can omit changes to configs.content. Make
    // "up -d" pick up every new Caddyfile, including an explicit resync.
    "    labels:",
    `      io.farhelm.gateway.revision: "${g.revision + 1}"`,
    '    extra_hosts: ["host.docker.internal:host-gateway"]',
    "    ports:",
    `      - "${address}:${g.http_port}:80"`,
    `      - "${address}:${g.https_port}:443"`,
    "    volumes:",
    "      - " + JSON.stringify(dir + ":/etc/caddy/certs:ro"),
    "    configs:",
    "      - source: caddyfile",
    "        target: /etc/caddy/Caddyfile",
    "configs:",
    "  caddyfile:",
    "    content: |",
  ];
  if (!enabled.length)
    lines.push(
      "      :80 {",
      '        respond "No HTTPS sites configured" 404',
      "      }",
    );
  for (const site of enabled) {
    const domain = domainOf(site.domain),
      cert = "/etc/caddy/certs/" + site.cert_id;
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(site.cert_id))
      fail(400, "INVALID_GATEWAY_CONFIG");
    lines.push(
      `      http://${domain} {`,
      `        redir https://${domain}${suffix}{uri} permanent`,
      "      }",
      `      https://${domain} {`,
      `        tls ${cert}/fullchain.pem ${cert}/privkey.pem`,
      `        reverse_proxy ${upstreamOf(site.upstream)}`,
      "      }",
    );
  }
  const yaml = lines.join("\n") + "\n";
  if (Buffer.byteLength(yaml) > maximumYaml) fail(400, "INVALID_COMPOSE_YAML");
  return yaml;
}

export function registerHttpsSites(app: FastifyInstance, d: Options) {
  const {
    store,
    store: { db },
    deployer,
  } = d;
  const active = new Map<string, string | undefined>();
  const gatewayQuery = `SELECT g.*,r.path root_path,
    (SELECT count(*) FROM https_proxy_sites s WHERE s.device_id=g.device_id) site_count
    FROM https_proxy_gateways g JOIN file_roots r ON r.id=g.root_id`;
  const siteQuery = `SELECT s.*,d.name device_name,c.name cert_name,c.status,c.expires_at,c.renew_before_days,
    p.last_status deployment_status,g.stack_id gateway_stack_id
    FROM https_proxy_sites s JOIN devices d ON d.id=s.device_id
    JOIN managed_certificates c ON c.id=s.cert_id
    JOIN https_proxy_gateways g ON g.device_id=s.device_id
    LEFT JOIN cert_deployments p ON p.id=s.deployment_id`;
  function publicSite(row: Site & StatusInfo) {
    const { status, expires_at, renew_before_days, ...fields } = row;
    return {
      ...fields,
      enabled: !!row.enabled,
      cert_status: visibleStatus(row),
    };
  }
  function publicGateway(row: Gateway & { root_path: string }) {
    return { ...row, certs_host_dir: hostDir(row, row.root_path) };
  }
  function gateway(device: string) {
    const row = db
      .prepare(gatewayQuery + " WHERE g.device_id=?")
      .get(device) as (Gateway & { root_path: string }) | undefined;
    if (!row) fail(404, "GATEWAY_NOT_FOUND");
    return publicGateway(row);
  }
  function site(id: string) {
    const row = db.prepare(siteQuery + " WHERE s.id=?").get(id) as
      (Site & StatusInfo) | undefined;
    if (!row) fail(404, "SITE_NOT_FOUND");
    return row;
  }
  app.get(sites, async (req) => {
    const { query, scope } = d.read(req, ["device_id", "cert_id", "q"]),
      device = str(query.device_id ?? "", 0, 128),
      cert = str(query.cert_id ?? "", 0, 128),
      q = str(query.q ?? "", 0, 256)
        .trim()
        .toLowerCase();
    if (
      scope !== "*" &&
      query.device_id !== undefined &&
      !scope.includes(device)
    )
      fail(403, "DEVICE_SCOPE_DENIED");
    const allowed = { $scope: scope === "*" ? null : JSON.stringify(scope) };
    const rows = db
      .prepare(
        siteQuery +
          ` WHERE (?='' OR s.device_id=?) AND (?='' OR s.cert_id=?)
      AND ($scope IS NULL OR s.device_id IN (SELECT value FROM json_each($scope)))
      ORDER BY s.domain,s.device_id`,
      )
      .all(allowed, device, device, cert, cert);
    const gateways = db
      .prepare(
        gatewayQuery +
          ` WHERE (?='' OR g.device_id=?)
          AND ($scope IS NULL OR g.device_id IN (SELECT value FROM json_each($scope)))
          ORDER BY g.device_id`,
      )
      .all(allowed, device, device);
    return {
      v: 1,
      items: rows
        .filter((r) =>
          [r.domain, r.upstream, r.cert_name, r.device_name].some((x) =>
            String(x).toLowerCase().includes(q),
          ),
        )
        .map((r) => publicSite(r as Site & StatusInfo)),
      gateways: gateways.map((r) =>
        publicGateway(r as Gateway & { root_path: string }),
      ),
    };
  });

  // Reserve each certificate once. The existing deployment state excludes
  // renewal, replacement and manual deployment during the Agent round trips.
  function reserve(g: Gateway, user: User, wanted: Site[], change: Change) {
    const deliveries = new Map<string, Delivery>();
    const certificates = new Map<
      string,
      ReturnType<Options["readyCertificate"]>
    >();
    for (const s of wanted) {
      const cert = certificates.get(s.cert_id) ?? d.readyCertificate(s.cert_id);
      if (!coversDomain(cert.domains, s.domain))
        fail(400, "CERT_DOMAIN_MISMATCH");
      certificates.set(s.cert_id, cert);
    }
    for (const [cert_id, cert] of certificates) {
      const target_dir = g.certs_subdir + "/" + cert_id;
      const old = db
        .prepare(
          `SELECT * FROM cert_deployments WHERE cert_id=? AND device_id=? AND root_id=?
        AND target_dir=? AND cert_filename='fullchain.pem' AND key_filename='privkey.pem'`,
        )
        .get(cert_id, g.device_id, g.root_id, target_dir) as
        Deployment | undefined;
      const row =
        old ??
        deployer.save(cert_id, user, {
          device_id: g.device_id,
          root_id: g.root_id,
          target_dir,
          ...(g.stack_id
            ? { reload_kind: "docker_stack", reload_target: g.stack_id }
            : {}),
        });
      const write =
        change.operation === "sync" ||
        !g.stack_id ||
        (change.operation !== "delete" && change.site?.cert_id === cert_id) ||
        row.last_status !== "succeeded" ||
        row.last_cert_fingerprint !== cert.fingerprint;
      deliveries.set(cert_id, {
        row: write ? deployer.begin(row, user.id) : row,
        created: !old,
        write,
        fingerprint: null,
      });
    }
    return deliveries;
  }

  function bind(delivery: Delivery, user: User, stack: string, task: string) {
    const { row, fingerprint } = delivery;
    if (deployer.get(row.id)?.revision !== row.revision)
      fail(409, "REVISION_CONFLICT");
    if (fingerprint) deployer.finish(row, user.id, fingerprint, task, null);
    if (
      !row.auto_deploy ||
      row.reload_kind !== "docker_stack" ||
      row.reload_target !== stack ||
      (delivery.write && row.actor_id !== user.id)
    ) {
      db.prepare(
        `UPDATE cert_deployments SET auto_deploy=1,reload_kind='docker_stack',reload_target=?,
        reload_action='restart',actor_id=?,updated_at=?,revision=revision+1 WHERE id=?`,
      ).run(stack, user.id, Date.now(), row.id);
      store.audit(
        "cert_center.deployment_changed",
        user.id,
        row.device_id,
        task,
        {
          cert_id: row.cert_id,
          deployment_id: row.id,
          operation: "update",
        },
      );
    }
    // A deleted target is SET NULL. Repair every site sharing it on sync.
    db.prepare(
      `UPDATE https_proxy_sites SET deployment_id=?,revision=revision+1,updated_at=?
      WHERE device_id=? AND cert_id=? AND deployment_id IS NOT ?`,
    ).run(row.id, Date.now(), row.device_id, row.cert_id, row.id);
  }

  function persist(
    g: Gateway,
    change: Change,
    user: User,
    deliveries: Map<string, Delivery>,
    stack: string | null,
    task: string | null,
  ) {
    const now = Date.now();
    if (g.revision === 0)
      db.prepare(
        `INSERT INTO https_proxy_gateways(device_id,stack_id,root_id,certs_subdir,bind_address,http_port,https_port,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
      ).run(
        g.device_id,
        stack,
        g.root_id,
        g.certs_subdir,
        g.bind_address,
        g.http_port,
        g.https_port,
        now,
        now,
      );
    else if (
      !db
        .prepare(
          `UPDATE https_proxy_gateways SET stack_id=?,bind_address=?,http_port=?,https_port=?,
        revision=revision+1,updated_at=? WHERE device_id=? AND revision=?`,
        )
        .run(
          stack,
          g.bind_address,
          g.http_port,
          g.https_port,
          now,
          g.device_id,
          g.revision,
        ).changes
    )
      fail(409, "REVISION_CONFLICT");
    const { operation, site: s } = change;
    if (s) {
      if (operation === "create")
        db.prepare(
          `INSERT INTO https_proxy_sites(id,device_id,cert_id,deployment_id,domain,upstream,enabled,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?)`,
        ).run(
          s.id,
          s.device_id,
          s.cert_id,
          deliveries.get(s.cert_id)!.row.id,
          s.domain,
          s.upstream,
          s.enabled,
          now,
          now,
        );
      else {
        const result =
          operation === "delete"
            ? db
                .prepare(
                  "DELETE FROM https_proxy_sites WHERE id=? AND revision=?",
                )
                .run(s.id, s.revision)
            : db
                .prepare(
                  `UPDATE https_proxy_sites SET cert_id=?,deployment_id=?,domain=?,upstream=?,enabled=?,
              revision=revision+1,updated_at=? WHERE id=? AND revision=?`,
                )
                .run(
                  s.cert_id,
                  deliveries.get(s.cert_id)!.row.id,
                  s.domain,
                  s.upstream,
                  s.enabled,
                  now,
                  s.id,
                  s.revision,
                );
        if (!result.changes) fail(409, "REVISION_CONFLICT");
      }
      store.audit("cert_center.site_changed", user.id, g.device_id, task, {
        site_id: s.id,
        cert_id: s.cert_id,
        device_id: g.device_id,
        domain: s.domain,
        operation,
      });
    } else {
      store.audit("cert_center.gateway_changed", user.id, g.device_id, task, {
        device_id: g.device_id,
        stack_id: stack,
        operation,
      });
    }
    if (stack && task)
      for (const delivery of deliveries.values())
        bind(delivery, user, stack, task);
  }

  async function apply(
    req: FastifyRequest,
    user: User,
    g: Gateway,
    change: Change,
  ) {
    const id = g.device_id;
    if (active.has(id))
      fail(
        409,
        change.operation === "create"
          ? active.get(id) === change.site.domain
            ? "SITE_DOMAIN_EXISTS"
            : "DOCKER_STACK_BUSY"
          : "REVISION_CONFLICT",
      );
    const { root, check } = deployer.checkedRoot(user, id, g.root_id);
    try {
      const session = d.fileSession(id);
      if (!session.changes || (root.path === "/" && !session.systemRoot))
        fail(409, "FILE_AGENT_UPDATE_REQUIRED");
    } catch (error) {
      if (
        change.operation !== "delete" ||
        !(error instanceof ApiError) ||
        error.code !== "AGENT_OFFLINE"
      )
        throw error;
      store.transaction(() =>
        persist(g, change, user, new Map(), g.stack_id, null),
      );
      return { v: 1, task_id: null, gateway_synced: false };
    }
    const deploy = d.stacks.prepareManaged(
      req,
      id,
      stackName,
      g.stack_id,
      check,
    );
    const proposed = change.operation === "delete" ? undefined : change.site;
    const enabled = db
      .prepare(
        "SELECT * FROM https_proxy_sites WHERE device_id=? AND enabled=1 AND id<>?",
      )
      .all(id, change.site?.id ?? "") as Site[];
    if (proposed?.enabled) enabled.push(proposed);
    enabled.sort((a, b) =>
      a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0,
    );
    const yaml = compose(g, root.path, enabled);
    const wanted =
      proposed && !proposed.enabled ? [...enabled, proposed] : enabled;
    const deliveries = store.transaction(() =>
      reserve(g, user, wanted, change),
    );
    active.set(id, proposed?.domain);
    let result,
      filesReady = false;
    try {
      for (const delivery of deliveries.values())
        if (delivery.write)
          delivery.fingerprint = await deployer.writeFiles(
            delivery.row,
            user.id,
          );
      filesReady = true;
      result = deploy(yaml, (stack, task) =>
        persist(g, change, user, deliveries, stack, task),
      );
    } catch (error) {
      // No new site or gateway is visible until submit commits. Files already
      // acknowledged by the Agent may remain and are safe to replace on retry.
      const code =
        error instanceof ApiError
          ? error.code
          : filesReady
            ? "INTERNAL_ERROR"
            : "CERT_WRITE_FAILED";
      store.transaction(() => {
        for (const {
          row,
          created,
          write,
          fingerprint,
        } of deliveries.values()) {
          if (!write || deployer.get(row.id)?.last_status !== "deploying")
            continue;
          deployer.finish(row, user.id, fingerprint, null, code);
          if (created) {
            db.prepare(
              "DELETE FROM cert_deployments WHERE id=? AND revision=?",
            ).run(row.id, row.revision);
            store.audit("cert_center.deployment_changed", user.id, id, null, {
              cert_id: row.cert_id,
              deployment_id: row.id,
              operation: "delete",
            });
          }
        }
      });
      if (error instanceof ApiError) throw error;
      fail(500, code);
    } finally {
      active.delete(id);
    }
    const { task_id, sent } = result;
    if (change.operation === "delete")
      return { v: 1, task_id, gateway_synced: sent };
    const response = { v: 1, gateway: gateway(id), task_id };
    if (!proposed) return response;
    return {
      ...response,
      site: publicSite(site(proposed.id)),
      deployment: publicDeployment(
        deployer.get(deliveries.get(proposed.cert_id)!.row.id),
      ),
    };
  }

  async function saveSite(req: FastifyRequest, user: User, old?: Site) {
    const b = writeBody(req, [
      ...siteFields,
      ...(old ? ["revision"] : ["device_id", "gateway"]),
    ]);
    if (old) d.checkRevision(b, old);
    const device = old?.device_id ?? str(b.device_id, 1, 128);
    const s: Site = {
      id: old?.id ?? randomUUID(),
      device_id: device,
      revision: old?.revision ?? 0,
      domain: domainOf(b.domain === undefined ? old?.domain : b.domain),
      upstream: upstreamOf(
        b.upstream === undefined ? old?.upstream : b.upstream,
      ),
      cert_id: str(b.cert_id === undefined ? old?.cert_id : b.cert_id, 1, 128),
      enabled: Number(booleanFlag(b.enabled, old ? !!old.enabled : true)),
    };
    if (
      db
        .prepare(
          "SELECT 1 FROM https_proxy_sites WHERE device_id=? AND domain=? AND id<>?",
        )
        .get(device, s.domain, s.id)
    )
      fail(409, "SITE_DOMAIN_EXISTS");
    const options = b.gateway === undefined ? {} : object(b.gateway);
    keys(options, ["root_id", "certs_subdir", ...gatewayFields]);
    const existing = db
      .prepare("SELECT * FROM https_proxy_gateways WHERE device_id=?")
      .get(device) as Gateway | undefined;
    let gateway = existing;
    if (!gateway) {
      const root =
        options.root_id === undefined
          ? await d.defaultRoot(req, user, device)
          : deployer.checkedRoot(user, device, str(options.root_id, 36, 36))
              .root;
      const fallback =
        root.path === "/"
          ? "var/lib/farhelm-certs/farhelm-gateway"
          : "farhelm-gateway";
      gateway = {
        device_id: device,
        root_id: root.id,
        stack_id: null,
        certs_subdir: certificateDirectory(
          root.path,
          options.certs_subdir === undefined ? fallback : options.certs_subdir,
          true,
        ),
        bind_address: "0.0.0.0",
        http_port: 80,
        https_port: 443,
        revision: 0,
      };
    }
    const g = configure(gateway, options);
    return apply(req, user, g, {
      operation: old ? "update" : "create",
      site: s,
    });
  }
  const siteId = (req: FastifyRequest) =>
    str((req.params as { id: string }).id, 1, 128);
  app.post(sites, async (req) => saveSite(req, d.writeUser(req)));
  app.put(sites + "/:id", async (req) =>
    saveSite(req, d.writeUser(req), site(siteId(req))),
  );
  app.delete(sites + "/:id", async (req) => {
    const user = d.writeUser(req),
      s = site(siteId(req));
    d.checkRevision(writeBody(req, ["revision"]), s);
    return apply(req, user, configure(gateway(s.device_id), {}), {
      operation: "delete",
      site: s,
    });
  });
  for (const operation of ["update", "sync"] as const) {
    const sync = operation === "sync";
    app.route({
      method: sync ? "POST" : "PUT",
      url: gateways + (sync ? "/sync" : ""),
      handler: async (req) => {
        const user = d.writeUser(req),
          g = gateway(
            str((req.params as { deviceId: string }).deviceId, 1, 128),
          ),
          b = writeBody(
            req,
            sync ? ["revision"] : ["revision", ...gatewayFields],
          );
        d.checkRevision(b, g);
        return apply(req, user, configure(g, b), { operation });
      },
    });
  }
}
