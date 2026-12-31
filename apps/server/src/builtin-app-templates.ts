export const categories = [
  "web",
  "database",
  "storage",
  "monitoring",
  "custom",
] as const;
export type TemplateParam = {
  key: string;
  label: string;
  default_value: string;
  description?: string;
  required?: boolean;
  secret?: boolean;
  generate?: boolean;
};

function param(
  key: string,
  label: string,
  default_value: string,
): TemplateParam {
  return { key, label, default_value, required: true };
}
function password(key: string, label: string): TemplateParam {
  return { ...param(key, label, ""), secret: true, generate: true };
}

// Only catalog constants are assembled here. Compose interpolates the user's
// environment at deployment. A named volume keeps data local to each project.
function builtin(
  slug: string,
  name: string,
  category: Exclude<(typeof categories)[number], "custom">,
  description: string,
  image: string,
  port: number,
  target: number,
  dataPath?: string,
  extra: string[] = [],
  params: TemplateParam[] = [],
) {
  return {
    id: "builtin:" + slug,
    slug,
    name,
    category,
    description,
    version: "1.0.0",
    source: "builtin" as const,
    compose_yaml: [
      "services:",
      "  " + slug + ":",
      "    image: " + image,
      "    restart: unless-stopped",
      "    ports:",
      '      - "${BIND_ADDRESS:-127.0.0.1}:${PORT}:' + target + '"',
      ...extra,
      ...(dataPath
        ? [
            "    volumes:",
            '      - "${DATA_DIR}:' + dataPath + '"',
            "volumes:",
            "  data: {}",
          ]
        : []),
      "",
    ].join("\n"),
    params: [
      {
        ...param("BIND_ADDRESS", "绑定地址", "127.0.0.1"),
        description: "默认仅允许宿主机本地访问。",
      },
      param("PORT", "宿主机端口", String(port)),
      ...(dataPath
        ? [
            {
              ...param("DATA_DIR", "数据目录", "data"),
              description: "默认使用独立命名卷 data，也可填写宿主机目录。",
            },
          ]
        : []),
      ...params,
    ],
  };
}

export const builtinAppTemplates = [
  builtin(
    "nginx",
    "Nginx",
    "web",
    "轻量 HTTP 服务，适合托管静态页面或配置反向代理。",
    "nginx:alpine",
    8080,
    80,
  ),
  builtin(
    "caddy",
    "Caddy",
    "web",
    "启动默认 HTTP 站点，持久保存证书等站点数据。",
    "caddy:2-alpine",
    8081,
    80,
    "/data",
  ),
  {
    id: "builtin:caddy-proxy",
    slug: "caddy-proxy",
    name: "Caddy HTTPS 反向代理",
    source: "builtin" as const,
    category: "web" as const,
    description:
      "先用证书中心将 fullchain.pem 和 privkey.pem 分发到宿主机证书目录。更新后重启此服务栈。公网访问时将绑定地址改为 0.0.0.0，端口改为 80 和 443。",
    version: "1.0.0",
    compose_yaml: [
      "services:",
      "  caddy-proxy:",
      "    image: caddy:2-alpine",
      "    restart: unless-stopped",
      "    extra_hosts:",
      '      - "host.docker.internal:host-gateway"',
      "    ports:",
      '      - "${BIND_ADDRESS:-127.0.0.1}:${HTTP_PORT}:80"',
      '      - "${BIND_ADDRESS:-127.0.0.1}:${HTTPS_PORT}:443"',
      "    volumes:",
      '      - "${SSL_DIR}:/etc/caddy/certs:ro"',
      "    configs:",
      "      - source: caddyfile",
      "        target: /etc/caddy/Caddyfile",
      "configs:",
      "  caddyfile:",
      "    content: |",
      "      http://${DOMAIN} {",
      "        redir https://${DOMAIN}:${HTTPS_PORT}{uri} permanent",
      "      }",
      "      https://${DOMAIN} {",
      "        tls /etc/caddy/certs/fullchain.pem /etc/caddy/certs/privkey.pem",
      "        reverse_proxy ${UPSTREAM}",
      "      }",
      "",
    ].join("\n"),
    params: [
      param("DOMAIN", "站点域名", "example.com"),
      param("UPSTREAM", "上游地址", "host.docker.internal:8080"),
      {
        ...param("BIND_ADDRESS", "绑定地址", "127.0.0.1"),
        description: "默认仅宿主机可访问。公网访问可改为 0.0.0.0。",
      },
      param("HTTP_PORT", "宿主机 HTTP 端口", "8081"),
      param("HTTPS_PORT", "宿主机 HTTPS 端口", "8443"),
      {
        ...param("SSL_DIR", "宿主机证书目录", "/srv/caddy/certs"),
        description: "填写证书中心分发的绝对目录，确保容器能读取 0600 私钥。",
      },
    ],
  },
  builtin(
    "postgresql",
    "PostgreSQL",
    "database",
    "关系型数据库，首次启动时创建数据库和管理员账号。",
    "postgres:17-alpine",
    5432,
    5432,
    "/var/lib/postgresql/data",
    [
      "    environment:",
      '      POSTGRES_DB: "${POSTGRES_DB}"',
      '      POSTGRES_USER: "${POSTGRES_USER}"',
      '      POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:?Password required}"',
    ],
    [
      param("POSTGRES_DB", "数据库名", "app"),
      param("POSTGRES_USER", "管理员", "postgres"),
      password("POSTGRES_PASSWORD", "管理员密码"),
    ],
  ),
  builtin(
    "mysql",
    "MySQL",
    "database",
    "MySQL 8.4 长期支持版，初始化业务数据库与 root 密码。",
    "mysql:8.4",
    3306,
    3306,
    "/var/lib/mysql",
    [
      "    environment:",
      '      MYSQL_DATABASE: "${MYSQL_DATABASE}"',
      '      MYSQL_ROOT_PASSWORD: "${MYSQL_ROOT_PASSWORD:?Password required}"',
    ],
    [
      param("MYSQL_DATABASE", "数据库名", "app"),
      password("MYSQL_ROOT_PASSWORD", "Root 密码"),
    ],
  ),
  builtin(
    "mariadb",
    "MariaDB",
    "database",
    "兼容 MySQL 协议的关系型数据库，默认使用端口 3307。",
    "mariadb:11.4",
    3307,
    3306,
    "/var/lib/mysql",
    [
      "    environment:",
      '      MARIADB_DATABASE: "${MARIADB_DATABASE}"',
      '      MARIADB_ROOT_PASSWORD: "${MARIADB_ROOT_PASSWORD:?Password required}"',
    ],
    [
      param("MARIADB_DATABASE", "数据库名", "app"),
      password("MARIADB_ROOT_PASSWORD", "Root 密码"),
    ],
  ),
  builtin(
    "redis",
    "Redis",
    "database",
    "内存键值缓存，启用密码认证和 AOF 持久化。",
    "redis:7-alpine",
    6379,
    6379,
    "/data",
    [
      '    command: ["redis-server", "--appendonly", "yes", "--requirepass", "${REDIS_PASSWORD:?Password required}"]',
    ],
    [password("REDIS_PASSWORD", "访问密码")],
  ),
  builtin(
    "minio",
    "MinIO",
    "storage",
    "兼容 S3 的对象存储，分别提供 API 和管理控制台。",
    "minio/minio:RELEASE.2025-09-07T16-13-09Z",
    9000,
    9000,
    "/data",
    [
      '      - "${BIND_ADDRESS:-127.0.0.1}:${CONSOLE_PORT}:9001"',
      '    command: ["server", "/data", "--console-address", ":9001"]',
      "    environment:",
      '      MINIO_ROOT_USER: "${MINIO_ROOT_USER}"',
      '      MINIO_ROOT_PASSWORD: "${MINIO_ROOT_PASSWORD:?Password required}"',
    ],
    [
      param("CONSOLE_PORT", "控制台端口", "9001"),
      param("MINIO_ROOT_USER", "管理员", "minioadmin"),
      password("MINIO_ROOT_PASSWORD", "管理员密码"),
    ],
  ),
  builtin(
    "gitea",
    "Gitea",
    "storage",
    "自托管 Git 仓库，提供 Web 界面与 SSH 访问。",
    "gitea/gitea:latest",
    3000,
    3000,
    "/data",
    [
      '      - "${BIND_ADDRESS:-127.0.0.1}:${SSH_PORT}:22"',
      "    environment:",
      '      GITEA__server__SSH_PORT: "${SSH_PORT}"',
    ],
    [param("SSH_PORT", "SSH 端口", "2222")],
  ),
  builtin(
    "registry",
    "Registry",
    "storage",
    "本地容器镜像仓库，开放外部访问前请配置认证与 TLS。",
    "registry:2",
    5000,
    5000,
    "/var/lib/registry",
  ),
  builtin(
    "uptime-kuma",
    "Uptime Kuma",
    "monitoring",
    "监测网站和服务可用性，提供告警与状态页。",
    "louislam/uptime-kuma:1",
    3001,
    3001,
    "/app/data",
  ),
  builtin(
    "prometheus",
    "Prometheus",
    "monitoring",
    "采集并存储时序指标，使用镜像自带的抓取配置。",
    "prom/prometheus:latest",
    9090,
    9090,
    "/prometheus",
  ),
  builtin(
    "grafana",
    "Grafana",
    "monitoring",
    "连接指标数据源，创建可视化仪表盘与告警。",
    "grafana/grafana:latest",
    3002,
    3000,
    "/var/lib/grafana",
    [
      "    environment:",
      '      GF_SECURITY_ADMIN_USER: "${GF_SECURITY_ADMIN_USER}"',
      '      GF_SECURITY_ADMIN_PASSWORD: "${GF_SECURITY_ADMIN_PASSWORD:?Password required}"',
    ],
    [
      param("GF_SECURITY_ADMIN_USER", "管理员", "admin"),
      password("GF_SECURITY_ADMIN_PASSWORD", "管理员密码"),
    ],
  ),
];
