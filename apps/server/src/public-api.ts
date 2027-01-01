import { operationSchemas } from "./operation-schemas.js";
import { readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { categories } from "./builtin-app-templates.js";
import type { Permission } from "./permissions.js";

interface Operation {
  method: "GET" | "POST" | "PUT" | "DELETE";
  alternatives?: readonly Permission[];
  idempotency?: "required" | "upload";
  path: string;
  summary: string;
  permission?: Permission;
  adminOwner?: boolean;
  description?: string;
  query?: Record<string, object>;
  request?: string;
  response?: string;
  history?: "tasks" | "audit" | "sessions";
}
const search = { type: "string", maxLength: 256 };
const deviceId = { type: "string", minLength: 1, maxLength: 128 };
const docker = "/devices/:id/docker/";
const stacks = docker + "stacks";
const stack = stacks + "/:stackId";
const stackDetail = "docker-stack-response/oneOf/";
const certRead = {
  method: "GET",
  permission: "devices.read",
  adminOwner: true,
} as const;
const services = "/devices/:id/services/:unit";
const processes = "/devices/:id/processes/:ref";
const files = "/devices/:id/files";
const transfer = files + "/transfers/:transfer";
const stage = files + "/edits/stage";
const ops = files + "/operations";
const diagnostics = "/devices/:id/network/diagnostics";
const fileChanges: Permission[] = [
  "files.delete",
  "files.permissions",
  "files.backup",
  "files.purge",
];
const servicePermissions = {
  permission: "services.restart",
  alternatives: ["services.manage"],
  description:
    "需要 devices.read、services.read 和 services.restart（restart、reload）或 services.manage（全部四种动作）。受所属用户的单元授权限制。停止时必须提供 confirm_unit。",
} as const;
const processPermissions = {
  permission: "processes.terminate",
  description:
    "需要 devices.read、processes.read、processes.terminate。Kill 另需 processes.force_terminate、五分钟内仍运行的 Term 结果及提交时确认 PID。",
} as const;
// Explicitly published operations. Adding an admin endpoint does not grant tokens access.
export const publicOperations: Operation[] = [
  {
    method: "POST",
    path: services + "/prepare",
    summary: "预检服务动作并取得一次性确认码",
    ...servicePermissions,
    request: "service-prepare-request",
    response: "service-prepared-response",
  },
  {
    method: "POST",
    path: services + "/control",
    summary: "确认并提交服务控制任务",
    ...servicePermissions,
    request: "service-control-request",
    response: "service-operation",
    idempotency: "required",
  },
  {
    method: "GET",
    path: services + "/verifications/:task",
    summary: "查询服务控制与验证结果",
    ...servicePermissions,
    response: "service-operation",
  },
  {
    method: "GET",
    path: services + "/operations",
    summary: "列出可见的服务操作历史（另需 tasks.read）",
    ...servicePermissions,
    response: "service-operations",
  },
  {
    method: "POST",
    path: processes + "/prepare",
    summary: "预检进程并锁定实例",
    ...processPermissions,
    request: "process-prepare-request",
    response: "process-prepared-response",
  },
  {
    method: "POST",
    path: processes + "/terminate",
    summary: "确认结束或强制结束进程",
    ...processPermissions,
    request: "process-terminate-request",
    response: "process-operation",
    idempotency: "required",
  },
  {
    method: "GET",
    path: processes + "/operations/:task",
    summary: "读取进程信号执行结果",
    ...processPermissions,
    response: "process-operation",
  },
  {
    method: "GET",
    path: "/devices/:id/network/connections/peers",
    summary: "连接对端地址排行",
    permission: "network.peers",
    response: "network-sockets",
  },
  {
    method: "GET",
    path: diagnostics,
    summary: "最近七天网络诊断",
    permission: "network.diagnose",
    response: "network-diagnostics",
  },
  {
    method: "GET",
    path: diagnostics + "/:run",
    summary: "指定网络诊断结果",
    permission: "network.diagnose",
    response: "network-diagnostics",
  },
  {
    method: "POST",
    path: diagnostics,
    summary: "诊断已配置的探测或健康检查目标（health 另需 health.manage）",
    permission: "network.diagnose",
    request: "network-diagnostic-request",
    response: "network-diagnostics",
  },
  ...(
    [
      ["/:id/acknowledge", "确认告警", "alert-action"],
      ["/:id/comments", "添加告警备注", "alert-comment"],
      ["/:id/resolve", "手动解决告警", "alert-action"],
      ["/:id/silence", "临时静默告警", "alert-mute"],
      ["/batch/acknowledge", "批量确认告警", "alert-batch"],
      ["/batch/silence", "批量静默告警", "alert-batch-mute"],
    ] as const
  ).map(([part, summary, request]): Operation => ({
    method: "POST",
    path: "/alerts" + part,
    summary,
    permission: "alerts.handle",
    request,
    response: part.endsWith("/resolve") ? "operation-ok" : "alert-count",
  })),
  {
    method: "GET",
    path: "/alert-options",
    summary: "列出告警来源、设备与模板",
    permission: "alerts.read",
    response: "alert-options",
  },
  {
    method: "GET",
    path: "/alert-rules",
    summary: "列出授权范围内的告警规则",
    permission: "alerts.manage",
    response: "alert-rules",
  },
  {
    method: "POST",
    path: "/alert-rules",
    summary: "创建告警规则（revision 为 0）",
    permission: "alerts.manage",
    request: "alert-rule-request",
    response: "operation-ok",
  },
  {
    method: "PUT",
    path: "/alert-rules/:id",
    summary: "更新告警规则",
    permission: "alerts.manage",
    request: "alert-rule-request",
    response: "operation-ok",
  },
  {
    method: "DELETE",
    path: "/alert-rules/:id",
    summary: "删除告警规则",
    permission: "alerts.manage",
    request: "alert-rule-delete",
    response: "operation-ok",
  },
  {
    method: "GET",
    path: "/alert-silences",
    summary: "列出临时静默或维护窗口",
    permission: "alerts.handle",
    alternatives: ["alerts.manage"],
    response: "alert-windows",
  },
  {
    method: "POST",
    path: "/alert-silences",
    summary: "创建维护窗口",
    permission: "alerts.manage",
    request: "alert-window-request",
    response: "operation-created",
  },
  {
    method: "DELETE",
    path: "/alert-silences/:id",
    summary: "取消临时静默或维护窗口",
    permission: "alerts.handle",
    alternatives: ["alerts.manage"],
    request: "operation-empty",
    response: "operation-ok",
  },
  ...(
    [
      [
        "POST",
        files + "/bindings",
        "查看服务关联路径（另需 services.read）",
        "files.read",
        "file-bindings-request",
        "file-bindings",
      ],
      [
        "POST",
        files + "/storage",
        "查看目录容量、组和备份用量",
        "files.read",
        "file-root-request",
        "file-storage",
      ],
      [
        "POST",
        files + "/transfers",
        "发起上传或下载",
        "files.download",
        "file-transfer-request",
        "file-transfer",
        ["files.upload"],
        "upload",
      ],
      [
        "GET",
        transfer,
        "查询传输状态",
        "files.download",
        undefined,
        "file-transfer",
        ["files.upload"],
      ],
      [
        "PUT",
        transfer + "/chunks/:index",
        "上传一个分块",
        "files.upload",
        "operation-bytes",
        "file-offset",
      ],
      [
        "GET",
        transfer + "/chunks/:index",
        "下载一个分块",
        "files.download",
        undefined,
        "operation-bytes",
      ],
      [
        "POST",
        transfer + "/commit",
        "校验摘要并完成传输",
        "files.download",
        "file-commit-request",
        "file-transfer",
        ["files.upload"],
      ],
      [
        "POST",
        transfer + "/cancel",
        "取消传输",
        "files.download",
        "operation-empty",
        "file-transfer",
        ["files.upload"],
      ],
      [
        "POST",
        files + "/edits/open",
        "打开文本编辑（另需 files.preview）",
        "files.write",
        "file-open-request",
        "file-open",
      ],
      [
        "POST",
        stage,
        "预留编辑或替换暂存区（另需 files.preview 或 files.upload）",
        "files.write",
        "file-stage-request",
        "operation-created",
      ],
      [
        "PUT",
        stage + "/:idStage/:index",
        "提交暂存分块",
        "files.write",
        "operation-bytes",
        "file-offset",
      ],
      [
        "POST",
        stage + "/:idStage/discard",
        "放弃暂存",
        "files.write",
        "operation-empty",
        "operation-empty",
      ],
      [
        "POST",
        files + "/versions",
        "列出备份版本",
        "files.backup",
        "file-catalog-request",
        "file-catalog",
      ],
      [
        "POST",
        files + "/trash",
        "列出回收站记录",
        "files.restore",
        "file-catalog-request",
        "file-catalog",
      ],
      [
        "POST",
        files + "/versions/:record/preview",
        "预览或下载备份（另需 files.preview 或 files.download）",
        "files.backup",
        "file-archive-request",
        "file-archive",
      ],
      [
        "POST",
        ops + "/prepare",
        "预检文件变更",
        "files.write",
        "file-prepare-request",
        "file-prepared",
        fileChanges,
      ],
      [
        "POST",
        ops,
        "确认并提交文件变更",
        "files.write",
        "file-submit-request",
        "file-operation",
        fileChanges,
        "required",
      ],
      [
        "GET",
        ops + "/:operation",
        "查询文件变更",
        "files.write",
        undefined,
        "file-operation",
        fileChanges,
      ],
      [
        "POST",
        ops + "/:operation/cancel",
        "取消尚未放行的变更",
        "files.write",
        "operation-empty",
        "file-operation",
        fileChanges,
      ],
    ] as const
  ).map(
    ([
      method,
      path,
      summary,
      permission,
      request,
      response,
      alternatives,
      idempotency,
    ]): Operation => ({
      method,
      path,
      summary,
      permission,
      request,
      response,
      alternatives,
      idempotency,
    }),
  ),
  {
    method: "GET",
    path: "/devices/:id/host-config",
    summary: "读取主机基础配置",
    permission: "metrics.read",
    response: "host-config-response",
    description:
      "需要 devices.read 和 metrics.read，仅支持授权范围内的在线 Agent 设备。",
  },
  ...(
    [
      [docker + "environment", "Docker 环境", "docker-response/anyOf/1"],
      [
        docker + "containers",
        "容器列表",
        "docker-response/anyOf/4",
        {
          q: search,
          state: { type: "string", maxLength: 48 },
          project: search,
        },
      ],
      [
        docker + "containers/:containerId",
        "容器详情",
        "docker-response/anyOf/2",
      ],
      [
        docker + "containers/:containerId/logs",
        "容器日志",
        "docker-response/anyOf/3",
        {
          tail: { type: "integer", minimum: 1, maximum: 2000, default: 200 },
          since: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
            description: "Unix 时间戳（秒）",
          },
          timestamps: { type: "boolean", default: false },
        },
      ],
      [docker + "images", "镜像列表", "docker-response/anyOf/5"],
      [docker + "networks", "Docker 网络", "docker-response/anyOf/6"],
      [docker + "volumes", "数据卷", "docker-response/anyOf/7"],
      [
        docker + "daemon-config",
        "读取脱敏的 Docker 守护进程配置",
        "docker-response/anyOf/0",
      ],
      [
        "/docker/stacks",
        "授权范围内的服务栈",
        stackDetail + "0",
        { q: search, device_id: deviceId },
      ],
      [stacks, "设备服务栈", stackDetail + "0", { q: search }],
      [stack, "服务栈详情", stackDetail + "1"],
      [stack + "/revisions/:rev", "服务栈历史版本", stackDetail + "2"],
      [
        "/docker/registries",
        "私仓列表（限定范围仅可见授权设备当前或历史版本引用的私仓）",
        "docker-registry-response/oneOf/0",
      ],
      [
        "/docker/templates",
        "应用模板列表（自定义模板需全部设备范围）",
        "docker-template-response/oneOf/0",
        {
          q: search,
          category: { enum: categories },
          source: { enum: ["builtin", "custom"] },
        },
      ],
      [
        "/docker/templates/:templateId",
        "模板详情（自定义模板需全部设备范围）",
        "docker-template-response/oneOf/1",
      ],
    ] as const
  ).map(([path, summary, response, query]): Operation => ({
    method: "GET",
    path,
    summary,
    response,
    query,
    permission: "docker.read",
    description:
      "需要 devices.read 和 docker.read，按令牌与所属用户当前设备范围的交集查询。私仓和模板仅支持读取。",
  })),
  ...(
    [
      [
        "POST",
        docker + "containers/:containerId/actions",
        "启动、停止、重启或删除容器",
        "docker-action",
        "command-response",
      ],
      [
        "POST",
        stacks,
        "创建并部署服务栈",
        "docker-stack-request/oneOf/0",
        stackDetail + "3",
      ],
      [
        "PUT",
        stack,
        "更新并部署服务栈",
        "docker-stack-request/oneOf/1",
        stackDetail + "3",
      ],
      [
        "POST",
        stack + "/actions",
        "部署、拉取重建、重启、停止或卸载服务栈",
        "docker-stack-request/oneOf/3",
        stackDetail + "3",
      ],
      [
        "POST",
        stack + "/rollback",
        "回滚并部署服务栈",
        "docker-stack-request/oneOf/2",
        stackDetail + "3",
      ],
    ] as const
  ).map(([method, path, summary, request, response]): Operation => ({
    method,
    path,
    summary,
    request,
    response,
    permission: "docker.manage",
    description:
      "需要 devices.read、docker.read 和 docker.manage，仅限授权设备。必须提供 Idempotency-Key。同一用户以相同键重试相同请求时返回原任务。",
  })),
  {
    ...certRead,
    path: "/cert-center/certificates",
    summary: "业务证书列表",
    response: "cert-center-response/anyOf/3",
    description:
      "仅限管理员名下具备 devices.read 的令牌。限定设备范围时仅返回关联部署或站点的证书，部署统计仅含范围内设备。",
    query: {
      q: search,
      status: {
        enum: [
          "pending",
          "valid",
          "issuing",
          "renewing",
          "expiring",
          "expired",
          "error",
        ],
      },
      source: { enum: ["manual", "acme_dns"] },
    },
  },
  {
    ...certRead,
    path: "/cert-center/certificates/:id",
    summary: "业务证书详情",
    response: "cert-center-response/anyOf/4",
    description:
      "仅限管理员名下具备 devices.read 的令牌。只返回范围内的部署，范围外证书返回 404 CERT_NOT_FOUND。",
  },
  {
    ...certRead,
    path: "/cert-center/sites",
    summary: "HTTPS 站点与网关",
    response: "cert-center-response/anyOf/6",
    description:
      "仅限管理员名下具备 devices.read 的令牌。站点和网关按设备范围过滤，越权指定 device_id 返回 403 DEVICE_SCOPE_DENIED。",
    query: { device_id: deviceId, cert_id: deviceId, q: search },
  },
  ...(
    [
      ["/alerts", "当前告警与历史", "alerts"],
      ["/devices/:id/alerts", "指定设备的告警", "alerts"],
      ["/alerts/overview", "告警概览、趋势与排行", "alert-overview"],
      ["/alerts/:id", "告警详情", "alert-detail"],
      ["/alerts/:id/events", "告警处理时间线", "alert-detail"],
    ] as const
  ).map(([path, summary, response]): Operation => ({
    method: "GET",
    path,
    summary,
    permission: "alerts.read",
    response,
  })),
  {
    method: "GET",
    path: "/devices/:id/files/roots",
    summary: "已授权的文件目录",
    permission: "files.read",
    response: "file-roots",
  },
  {
    method: "POST",
    path: "/devices/:id/files/list",
    summary: "浏览当前目录",
    permission: "files.read",
    request: "file-list-request",
    response: "file-list",
  },
  {
    method: "POST",
    path: "/devices/:id/files/stat",
    summary: "查看文件属性",
    permission: "files.read",
    request: "file-stat-request",
    response: "file-stat",
  },
  {
    method: "POST",
    path: "/devices/:id/files/preview",
    summary: "预览受限 UTF-8 文本或图片",
    permission: "files.preview",
    request: "file-preview-request",
    response: "file-preview",
  },
  {
    method: "POST",
    path: "/devices/:id/services/collect",
    summary: "手动采集 SSH 服务快照",
    permission: "services.read",
    request: "service-collect",
    response: "service-collected",
  },
  {
    method: "GET",
    path: "/devices/:id/services/:unit/logs",
    summary: "读取已授权服务的 journal 日志",
    permission: "logs.read",
    response: "service-logs",
  },
  {
    method: "GET",
    path: "/devices/:id/services",
    summary: "系统服务快照",
    permission: "services.read",
    response: "device-services",
  },
  {
    method: "GET",
    path: "/devices/:id/services/summary",
    summary: "系统服务统计",
    permission: "services.read",
    response: "device-services",
  },
  {
    method: "GET",
    path: "/devices/:id/services/:unit",
    summary: "服务及 cgroup 详情",
    permission: "services.read",
    response: "service-detail",
  },
  ...[
    ["", "当前可见进程"],
    ["/summary", "可见进程状态统计"],
    ["/:ref", "进程实例详情"],
    ["/:ref/relations", "父进程和直接子进程"],
  ].map(([suffix, summary]): Operation => ({
    method: "GET",
    path: "/devices/:id/processes" + suffix,
    summary: summary!,
    permission: "processes.read",
    response: "device-processes",
  })),
  {
    method: "POST",
    path: "/devices/:id/processes/collect",
    summary: "纯 SSH 设备手动只读进程快照",
    permission: "processes.read",
    request: "process-collect",
    response: "device-processes",
  },
  {
    method: "GET",
    path: "/devices/:id/terminal-commands",
    summary: "查询单设备终端命令（起止时间必填，最多 7 天）",
    permission: "recordings.read",
    response: "terminal-commands-response",
  },
  {
    method: "GET",
    path: "/terminal-sessions/:id",
    summary: "读取授权终端会话及回放位置",
    permission: "recordings.read",
    response: "terminal-session-response",
  },
  {
    method: "GET",
    path: "/me",
    summary: "查看当前身份和令牌有效权限",
    response: "me-response",
  },
  { method: "GET", path: "/openapi.json", summary: "获取通用 API 文档" },
  {
    method: "GET",
    path: "/device-options",
    summary: "分页搜索授权设备的轻量选择项",
    permission: "devices.read",
    response: "device-options-response",
  },
  {
    method: "GET",
    path: "/devices",
    summary: "查询授权设备",
    permission: "devices.read",
    response: "devices-response",
  },
  {
    method: "GET",
    path: "/devices/:id",
    summary: "查询单台授权设备状态",
    permission: "devices.read",
    response: "device",
  },
  {
    method: "GET",
    path: "/devices/:id/system",
    summary: "查看设备系统与硬件快照",
    permission: "metrics.read",
    response: "device-system-response",
  },
  {
    method: "GET",
    path: "/devices/:id/metrics",
    summary: "查看当前 CPU、内存、负载与网络速率",
    permission: "metrics.read",
    response: "device-metrics-response",
  },
  {
    method: "GET",
    path: "/devices/:id/disk/mounts",
    summary: "挂载点、inode 与共享容量",
    permission: "metrics.read",
    response: "device-mounts",
  },
  {
    method: "GET",
    path: "/devices/:id/metrics/disks",
    summary: "块设备 I/O 明细",
    permission: "metrics.read",
    response: "device-blocks",
  },
  {
    method: "GET",
    path: "/devices/:id/metrics/interfaces",
    summary: "网卡、速率和累计计数",
    permission: "metrics.read",
    response: "device-interfaces",
  },
  ...[
    ["metrics/history", "整机指标历史"],
    ["metrics/summary", "整机区间统计"],
    ["metrics/disks/history", "指定块设备 I/O 历史"],
    ["metrics/interfaces/history", "指定网卡历史"],
    ["metrics/interfaces/traffic", "指定网卡流量与覆盖时长"],
    ["disk/mounts/history", "挂载点历史快照"],
  ].map(([path, summary]): Operation => ({
    method: "GET",
    path: "/devices/:id/" + path,
    permission: "metrics.read",
    summary: summary!,
    response: "metric-history",
  })),
  {
    method: "POST",
    path: "/devices/:id/metrics/collect",
    summary: "手动读取纯 SSH 设备的一次性系统与资源快照",
    permission: "metrics.read",
    response: "device-metrics-collect-response",
  },
  {
    method: "GET",
    path: "/devices/:id/disk",
    summary: "查看设备磁盘缓存与采集计划",
    permission: "devices.read",
    response: "device-disk-response",
  },
  {
    method: "POST",
    path: "/devices/:id/disk/collect",
    summary: "按需采集磁盘，可用 force 请求最新数据",
    permission: "devices.read",
    request: "device-disk-collect-request",
    response: "device-disk-response",
  },
  {
    method: "GET",
    path: "/devices/:id/health-checks",
    summary: "查看健康检查",
    permission: "devices.read",
    response: "device-health-response",
  },
  {
    method: "PUT",
    path: "/devices/:id/health-checks",
    summary: "配置健康检查",
    permission: "health.manage",
    request: "health-config",
    response: "device-health-response",
  },
  {
    method: "POST",
    path: "/devices/:id/health-checks/run",
    summary: "触发健康检查",
    permission: "health.manage",
    request: "health-run-request",
    response: "revoke-response",
  },
  {
    method: "GET",
    path: "/devices/:id/network/overview",
    summary: "网络链路和内核计数",
    permission: "network.inspect",
    response: "network-overview",
  },
  ...[
    ["routes", "默认路由", "network-overview"],
    ["interfaces/:index", "按 ifindex 查看链路", "network-overview"],
    ["history", "网络统计历史", "metric-history"],
    ["listeners", "查看监听端口", "network-sockets"],
    ["listeners/:ref", "同一快照中的监听详情", "network-sockets"],
    ["connections/summary", "连接状态概览", "network-sockets"],
    ["connections/ports", "本地端口排行", "network-sockets"],
    [
      "connections/processes",
      "进程排行，另需 processes.read",
      "network-sockets",
    ],
  ].map(([part, summary, response]): Operation => ({
    method: "GET",
    path: "/devices/:id/network/" + part,
    summary: summary!,
    permission: "network.inspect",
    response,
  })),
  {
    method: "POST",
    path: "/devices/:id/network/collect",
    summary: "手动读取纯 SSH 网络快照",
    permission: "network.inspect",
    request: "network-collect",
    response: "network-sockets",
  },
  {
    method: "GET",
    path: "/devices/:id/network",
    summary: "查看设备网络状态",
    permission: "devices.read",
    response: "device-network-response",
  },
  {
    method: "GET",
    path: "/devices/:id/network-route",
    summary: "查看网络通道",
    permission: "devices.read",
    response: "network-route-response",
  },
  {
    method: "GET",
    path: "/devices/:id/network-probes",
    summary: "查看网络探测配置",
    permission: "devices.read",
    response: "network-probes-response",
  },
  {
    method: "PUT",
    path: "/devices/:id/network-probes",
    summary: "配置网络探测",
    permission: "network.manage",
    request: "network-probes-update",
    response: "network-probes-response",
  },
  {
    method: "POST",
    path: "/commands",
    summary: "创建 Agent 命令任务",
    permission: "tasks.execute",
    request: "commands",
    response: "command-response",
  },
  {
    method: "GET",
    path: "/tasks",
    summary: "查询命令任务",
    permission: "tasks.read",
    response: "tasks-response",
    history: "tasks",
  },
  {
    method: "GET",
    path: "/tasks/summary",
    summary: "统计全部可见任务中的进行中和待核对数量",
    permission: "tasks.read",
    response: "task-summary-response",
  },
  {
    method: "GET",
    path: "/tasks/:id",
    summary: "查询任务结果",
    permission: "tasks.read",
    response: "task-response",
  },
  {
    method: "POST",
    path: "/tasks/:id/cancel",
    summary: "取消本人任务",
    permission: "tasks.execute",
    response: "cancel-response",
  },
  {
    method: "GET",
    path: "/tasks/:task_id/output/:stream",
    summary: "读取任务输出",
    permission: "tasks.read",
  },
  {
    method: "GET",
    path: "/audit",
    summary: "查询操作审计",
    permission: "audit.read",
    response: "audit-response",
    history: "audit",
  },
  {
    method: "POST",
    path: "/terminal-sessions",
    summary: "创建录制终端及一次性连接票据",
    permission: "terminal.connect",
    request: "terminal-create",
    response: "terminal-created",
  },
  {
    method: "GET",
    path: "/terminal-sessions",
    summary: "查询终端会话",
    permission: "recordings.read",
    response: "terminal-sessions",
    history: "sessions",
  },
  {
    method: "POST",
    path: "/terminal-sessions/:id/close",
    summary: "结束本人终端会话",
    permission: "terminal.connect",
    response: "revoke-response",
  },
  {
    method: "GET",
    path: "/terminal-sessions/:id/recording",
    summary: "读取录制事件",
    permission: "recordings.read",
    response: "terminal-recording",
  },
  {
    method: "POST",
    path: "/terminal-sessions/:id/export",
    summary: "登记录制导出操作（内容通过 recording 分页获取）",
    permission: "recordings.read",
    request: "terminal-recording-export",
    response: "revoke-response",
  },
];

let document: unknown;
export function openApiDocument() {
  if (document) return document;
  const root = new URL("../../../contracts/v1/", import.meta.url);
  const schemas: Record<string, unknown> = {};
  function rewrite(value: any, component: string): any {
    if (Array.isArray(value))
      return value.map((item) => rewrite(item, component));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => k !== "$id" && k !== "$schema")
        .map(([key, v]) => [
          key,
          key === "$ref" && typeof v === "string" && v.startsWith("#/")
            ? "#/components/schemas/" + component + v.slice(1)
            : key === "$ref" &&
                typeof v === "string" &&
                v.includes(".schema.json")
              ? v.replace(
                  /^(?:https:\/\/fleet.local\/contracts\/v1\/)?([^/#]+)\.schema\.json(?:#)?/,
                  "#/components/schemas/$1",
                )
              : rewrite(v, component),
        ]),
    );
  }
  for (const file of readdirSync(root).filter((f) =>
    f.endsWith(".schema.json"),
  )) {
    const component = file.replace(".schema.json", "");
    schemas[component] = rewrite(
      JSON.parse(readFileSync(new URL(file, root), "utf8")),
      component,
    );
  }
  Object.assign(
    schemas,
    operationSchemas((schemas.alert as any).properties.rule),
  );
  const id = { type: "string", minLength: 1, maxLength: 128 };
  const terminalSession = {
    type: "object",
    properties: {
      id,
      device_id: id,
      actor_id: id,
      status: { enum: ["OPENING", "OPEN", "CLOSED", "INTERRUPTED"] },
      last_seq: { type: "integer", minimum: 0 },
      created_at: { type: "integer" },
      ended_at: { type: ["integer", "null"] },
      audit_complete: { type: "integer" },
      backend: { enum: ["agent", "ssh"] },
      transport: { enum: ["web", "ssh"] },
    },
  };
  schemas["terminal-create"] = {
    type: "object",
    additionalProperties: false,
    required: ["v", "device_id", "cols", "rows"],
    properties: {
      v: { const: 1 },
      device_id: id,
      connection_mode: {
        enum: ["normal"],
        deprecated: true,
        description:
          "兼容旧客户端的普通连接；新请求请省略。root 模式已移除，返回 ROOT_CONNECTION_MODE_REMOVED。account_id 已移除，传入时返回 ACCOUNT_CONNECTION_REMOVED。",
      },
      cols: { type: "integer", minimum: 20, maximum: 500 },
      rows: { type: "integer", minimum: 5, maximum: 200 },
    },
  };
  schemas["terminal-created"] = {
    type: "object",
    required: ["v", "session_id", "ticket", "expires_at"],
    properties: {
      v: { const: 1 },
      session_id: id,
      ticket: { type: "string" },
      expires_at: { type: "integer" },
    },
  };
  schemas["terminal-sessions"] = {
    type: "object",
    properties: {
      v: { const: 1 },
      sessions: { type: "array", items: terminalSession },
      page: {
        type: "object",
        properties: {
          limit: { type: "integer" },
          has_more: { type: "boolean" },
          next_cursor: { type: ["string", "null"] },
        },
      },
    },
  };
  schemas["terminal-session-response"] = {
    type: "object",
    properties: { v: { const: 1 }, session: terminalSession },
  };
  schemas["terminal-recording"] = {
    type: "object",
    properties: {
      v: { const: 1 },
      session: terminalSession,
      next: { type: "integer" },
      events: {
        type: "array",
        items: {
          type: "object",
          properties: {
            seq: { type: "integer" },
            at: { type: "integer" },
            kind: { type: "string" },
            data: {},
          },
        },
      },
    },
  };
  const ref = (name: string) => {
    let target: any = schemas;
    for (const part of name.split("/")) target = target?.[part];
    if (!target) throw Error("Missing API schema: " + name);
    return { $ref: "#/components/schemas/" + name };
  };
  const paths: Record<string, any> = {};
  const pathParams = /:([a-zA-Z_][a-zA-Z0-9_]*)/g;
  const paramSchemas: Record<string, object> = {
    id,
    unit: {
      type: "string",
      pattern: "^(?!.*\\.\\.)[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,191}\\.service$",
    },
    ...Object.fromEntries(
      ["task", "transfer", "operation", "record", "idStage", "run"].map((k) => [
        k,
        { type: "string", format: "uuid" },
      ]),
    ),
    stream: { type: "string", enum: ["stdout", "stderr"] },
    containerId: {
      type: "string",
      pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]*$",
      maxLength: 255,
    },
    stackId: deviceId,
    templateId: deviceId,
    rev: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  };
  for (const op of publicOperations) {
    const path = "/api/v1" + op.path.replace(pathParams, "{$1}");
    const parameters: any[] = [...op.path.matchAll(pathParams)].map((m) => ({
      name: m[1],
      in: "path",
      required: true,
      schema:
        m[1] === "index" && op.path.startsWith(files + "/")
          ? { type: "integer", minimum: 0, maximum: 511 }
          : m[1] === "ref" && op.path.startsWith(processes)
            ? { type: "string", pattern: "^[a-f0-9]{32}$" }
            : (paramSchemas[m[1]!] ?? { type: "string" }),
    }));
    for (const [name, schema] of Object.entries(op.query ?? {}))
      parameters.push({ name, in: "query", schema });
    if (op.permission === "alerts.read" && op.response !== "alert-options") {
      const flag = { type: "integer", enum: [0, 1] },
        positive = { type: "integer", minimum: 1 },
        text = { type: "string" };
      const fields =
        op.response === "alerts"
          ? {
              ...(op.path === "/alerts" ? { device: text } : {}),
              group: text,
              history: flag,
              kind: text,
              severity: { enum: ["warning", "critical"] },
              ack: flag,
              muted: flag,
              fresh: flag,
              q: { type: "string", maxLength: 100 },
              page: positive,
              limit: { ...positive, maximum: 100 },
              duration: { type: "integer", minimum: 0 },
              range: { enum: ["24h", "7d", "30d", "90d"] },
              disposition: {
                enum: [
                  "recovered",
                  "resolved",
                  "target_removed",
                  "rule_changed",
                ],
              },
              event: { enum: ["opened", "recovered"] },
              from: positive,
              to: positive,
            }
          : op.response === "alert-detail"
            ? { before: positive }
            : {
                range: { enum: ["24h", "7d", "30d"] },
                offset: { type: "integer", minimum: -840, maximum: 840 },
              };
      for (const [name, schema] of Object.entries(fields))
        parameters.push({ name, in: "query", schema });
    }
    if (op.response === "service-logs") {
      for (const [name, schema] of Object.entries({
        cursor: { type: "string", format: "uuid" },
        range: {
          enum: ["5m", "15m", "1h", "6h", "24h", "custom", "boot", "instance"],
        },
        from: { type: "integer" },
        to: { type: "integer" },
        priority: { type: "integer", minimum: 0, maximum: 7 },
      }))
        parameters.push({ name, in: "query", schema });
    }
    if (op.response === "device-services") {
      for (const [name, schema] of Object.entries({
        snapshot: { type: "string", format: "uuid" },
        q: { type: "string", maxLength: 128 },
        state: { type: "string" },
        file: { type: "string" },
        favorite: { type: "boolean" },
        operable: { type: "boolean" },
        sort: { enum: ["priority", "name", "memory", "restarts"] },
        offset: { type: "integer", minimum: 0, maximum: 4096 },
        limit: { enum: [20, 50, 100] },
      }))
        parameters.push({ name, in: "query", schema });
    }
    if (op.response === "network-sockets" && op.method === "GET") {
      for (const [name, schema] of Object.entries({
        snapshot: { type: "string", format: "uuid" },
        protocol: { enum: ["tcp", "udp"] },
        family: { enum: ["4", "6"] },
        scope: { enum: ["loopback", "wildcard", "specific"] },
        port: { type: "integer", minimum: 1, maximum: 65535 },
        state: { type: "string" },
        ...(op.path.includes("/listeners")
          ? { q: { type: "string", maxLength: 80 } }
          : {}),
        page: { type: "integer", minimum: 1 },
        limit: { enum: [20, 50, 100] },
        sort: { enum: ["port", "address", "count"] },
        desc: { enum: ["0", "1"] },
      }))
        parameters.push({
          name,
          in: "query",
          schema,
          required: name === "snapshot" && op.path.endsWith("/:ref"),
        });
    }
    if (op.response === "device-processes" && op.method === "GET") {
      parameters.push({
        name: "snapshot",
        in: "query",
        schema: { type: "string", format: "uuid" },
      });
      if (!op.path.includes(":ref"))
        for (const [name, schema] of Object.entries({
          q: { type: "string", maxLength: 64 },
          user: { type: "string", maxLength: 48 },
          service: { type: "string", maxLength: 96 },
          state: { enum: ["R", "S", "D", "T", "Z"] },
          sort: { enum: ["cpu", "rss", "uptime", "pid"] },
          operable: {
            type: "boolean",
            description: "仅限具备 processes.terminate 的调用者",
          },
          desc: { type: "boolean" },
          limit: { type: "integer", enum: [20, 50, 100] },
          offset: { type: "integer", minimum: 0, maximum: 8192 },
        }))
          parameters.push({ name, in: "query", schema });
    }
    if (op.response === "metric-history") {
      if (
        ![
          "/devices/:id/network/history",
          "/devices/:id/metrics/history",
          "/devices/:id/metrics/summary",
        ].includes(op.path)
      )
        parameters.push({
          name: "id",
          in: "query",
          required: true,
          description: "资源 ID，取自明细列表",
          schema: { type: "string", maxLength: 100 },
        });
      parameters.push(
        {
          name: "range",
          in: "query",
          description: "与 from、to 互斥",
          schema: { enum: ["15m", "1h", "24h", "7d"] },
        },
        {
          name: "metrics",
          in: "query",
          description: "逗号分隔的指标名称",
          schema: { type: "string" },
        },
      );
      for (const name of ["from", "to"])
        parameters.push({
          name,
          in: "query",
          description: "成对提供 Unix 毫秒，最多七天",
          schema: { type: "integer", minimum: 0 },
        });
      if (!op.path.includes("/mounts/"))
        parameters.push({
          name: "step",
          in: "query",
          description: "聚合粒度（秒），受原始数据保留期和 720 个时段限制",
          schema: { enum: [15, 60, 300, 1800, 3600] },
        });
    }
    if (op.path === "/devices/:id/terminal-commands") {
      for (const name of ["from", "to"])
        parameters.push({
          name,
          in: "query",
          required: true,
          schema: { type: "integer", minimum: 0 },
          description:
            "Unix 毫秒；from < to，范围不得超过 604800000 毫秒（7 天）。",
        });
      for (const name of ["q", "actor", "cursor"])
        parameters.push({
          name,
          in: "query",
          schema: {
            type: "string",
            maxLength: name === "q" ? 256 : name === "actor" ? 128 : 1024,
          },
          description:
            name === "q"
              ? "命令字面包含匹配，英文不区分大小写；% 和 _ 作为普通字符。"
              : name === "actor"
                ? "用户账号包含匹配或完整用户 ID。"
                : "上一页返回的游标，绑定设备、用户和查询条件。",
        });
      parameters.push({
        name: "limit",
        in: "query",
        schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
      });
    }
    if (
      ["/devices", "/device-options"].includes(op.path) &&
      op.method === "GET"
    ) {
      for (const [name, schema, description] of [
        [
          "page",
          { type: "integer", minimum: 1 },
          "页码，从 1 开始；超出末页时返回末页。传入任意查询参数即启用分页。",
        ],
        [
          "limit",
          { type: "integer", minimum: 1, maximum: 100, default: 50 },
          "每页设备数；无查询参数时保留完整列表。",
        ],
        [
          "q",
          { type: "string", maxLength: 256 },
          "搜索名称、ID、Agent 版本、IP 或组名（字面包含匹配）。",
        ],
        [
          "group",
          { type: "string", maxLength: 128 },
          "设备组 ID；__ungrouped__ 表示未分组。",
        ],
      ])
        parameters.push({
          name,
          in: "query",
          required: false,
          schema,
          description,
        });
    }
    if (op.path === "/device-options") {
      parameters.push({
        name: "purpose",
        in: "query",
        schema: { type: "string", enum: ["read", "exec"], default: "read" },
        description: "exec 额外要求 tasks.execute，仅返回未撤销的 Agent 设备。",
      });
      parameters.push({
        name: "ids",
        in: "query",
        schema: { type: "string", maxLength: 20000 },
        description:
          "最多 50 个设备 ID 的 JSON 数组，用于解析已有选择；仍应用当前权限。",
      });
      parameters.find((p) => p.name === "page").description =
        "页码，从 1 开始；本接口始终分页。";
      parameters.find((p) => p.name === "limit").description =
        "每页设备数，默认 50，最多 100；不返回设备运行状态。";
    }
    if (op.history)
      for (const name of [
        "limit",
        "cursor",
        "q",
        "device_id",
        "actor_id",
        "from",
        "to",
        op.history === "audit" ? "action" : "status",
      ])
        parameters.push({
          name,
          in: "query",
          schema: ["limit", "from", "to"].includes(name)
            ? {
                type: "integer",
                minimum: name === "limit" ? 1 : 0,
                ...(name === "limit" ? { maximum: 100 } : {}),
              }
            : { type: "string" },
        });
    if (op.path.endsWith("/recording"))
      parameters.push({
        name: "after",
        in: "query",
        schema: { type: "integer", minimum: 0 },
      });
    if (
      op.idempotency ||
      op.path === "/commands" ||
      op.permission === "docker.manage"
    )
      parameters.push({
        name: "Idempotency-Key",
        in: "header",
        required: op.idempotency !== "upload",
        description:
          op.idempotency === "upload"
            ? "上传必填，下载不使用"
            : "同一请求重试时沿用原键",
        schema: {
          type: "string",
          minLength: op.path.startsWith(files + "/") ? 8 : 1,
          maxLength: 128,
        },
      });
    const binary =
      op.path.includes("/output/") || op.response === "operation-bytes";
    const media =
      op.response === "file-preview"
        ? ["image/png", "image/jpeg", "image/gif", "image/webp"]
        : op.response === "file-archive"
          ? ["application/octet-stream"]
          : [];
    const grants = [op.permission, ...(op.alternatives ?? [])].join(" 或 ");
    const detail = op.path.startsWith(files + "/")
      ? "需要 devices.read、files.read" +
        (op.permission === "files.read" ? "" : " 以及 " + grants) +
        "。受目录授权限制，内容与变更须 HTTPS。" +
        (op.path.startsWith(ops)
          ? "按计划校验：创建需 write，编辑另需 preview，替换另需 upload，复制另需 download，移动或重命名另需 delete。移入回收站需 delete，改权需 permissions，备份和锁定需 backup，恢复需 restore 与 write，恢复权限另需 permissions，清理需 purge。"
          : op.path.includes("/transfers") || op.path.startsWith(stage)
            ? "传输按方向校验，分块上限 1 MiB。"
            : "")
      : op.response === "alert-options"
        ? "需要 devices.read 和 alerts.read。仅返回可见设备及有来源权限的模板。"
        : op.permission === "alerts.handle" || op.permission === "alerts.manage"
          ? "需要 devices.read、alerts.read、来源读取权限与 " +
            grants +
            "。临时静默需 alerts.handle，维护窗口需 alerts.manage。全局及组配置仅限全部设备范围的管理员所属令牌。"
          : op.permission === "network.diagnose" ||
              op.permission === "network.peers"
            ? "需要 devices.read、network.inspect 和 " +
              grants +
              "，仅限授权设备。"
            : undefined;
    (paths[path] ??= {})[op.method.toLowerCase()] = {
      summary: op.summary,
      ...(op.permission
        ? {
            "x-permissions-any-of": [op.permission, ...(op.alternatives ?? [])],
          }
        : {}),
      description:
        op.description ??
        detail ??
        (op.permission === "alerts.read"
          ? "需要 devices.read、alerts.read 和来源读取权限。history=1 取已结束记录。按事件筛选时同时传 event、from 和 to，时间为左闭右开毫秒区间。仅支持读取。"
          : op.permission === "metrics.read"
            ? "需要 devices.read 和 metrics.read，且在 Token 和所属用户当前设备范围内。仅 current 代表当前 Agent 读数，snapshot 为 SSH 单次快照。"
            : op.permission === "services.read"
              ? "需 devices.read 与 services.read。仅可查询，snapshot 固定分页，服务日志另需 logs.read 及单元授权。"
              : op.permission === "network.inspect"
                ? "需要 devices.read 和 network.inspect。进程归属另需 processes.read，单元名称另需 services.read。通过 snapshot 固定分页。纯 SSH 需手动采集。完整对端与诊断分别另需 network.peers 和 network.diagnose。"
                : op.permission === "processes.read"
                  ? "需要 devices.read 和 processes.read，且在 Token 和所属用户当前设备范围内。仅支持查询，数字搜索精确匹配 PID。使用 snapshot 固定分页和父子关系，纯 SSH 设备需先手动采集。"
                  : op.permission
                    ? `需要 ${op.permission}，并受令牌与所属用户当前设备范围约束。查看他人历史另需对应的 read_all 权限。`
                    : "需要有效身份。"),
      parameters,
      ...(op.method !== "GET"
        ? {
            requestBody: {
              required: true,
              content: {
                [op.request === "operation-bytes"
                  ? "application/octet-stream"
                  : "application/json"]: {
                  schema: op.request
                    ? ref(op.request)
                    : {
                        type: "object",
                        additionalProperties: false,
                        required: ["v"],
                        properties: { v: { const: 1 } },
                      },
                },
              },
            },
          }
        : {}),
      responses: {
        "200": {
          description: "成功",
          content: {
            ...Object.fromEntries(
              media.map((type) => [type, { schema: ref("operation-bytes") }]),
            ),
            [binary ? "application/octet-stream" : "application/json"]: {
              schema:
                binary && !op.response
                  ? { type: "string", format: "binary" }
                  : op.response
                    ? ref(op.response)
                    : {},
            },
          },
        },
        default: {
          description: "错误；401 凭据失效，403 无权限，409 冲突，429 限流",
          content: { "application/json": { schema: ref("error-response") } },
        },
      },
    };
  }
  document = {
    openapi: "3.1.0",
    info: {
      title: "Farhelm 通用 API",
      version: "1",
      description:
        "Bearer API Token。权限和设备范围取令牌与所属用户当前授权的交集。API Token 不可管理账号、系统设置或其他令牌。终端票据通过 /api/v1/terminal/ws 交换，沿用终端协议及会话录制。",
    },
    servers: [{ url: "/" }],
    security: [{ apiToken: [] }],
    paths,
    components: {
      securitySchemes: {
        apiToken: { type: "http", scheme: "bearer", bearerFormat: "fh_api_…" },
      },
      schemas,
    },
  };
  return document;
}

// Fixed source files only; the archive contains no deployment configuration or credentials.
export function skillArchive() {
  const chunks: Buffer[] = [];
  for (const file of [
    "SKILL.md",
    "requirements-terminal.txt",
    "scripts/farhelm.py",
    "scripts/farhelm_terminal.py",
    "references/api.md",
  ]) {
    const data = readFileSync(
      new URL("../../../skills/farhelm-api/" + file, import.meta.url),
    );
    const header = Buffer.alloc(512);
    header.write("farhelm-api/" + file, 0, 100);
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write("00000000000\0", 136);
    header.fill(32, 148, 156);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    header.write(
      header
        .reduce((sum, n) => sum + n, 0)
        .toString(8)
        .padStart(6, "0") + "\0 ",
      148,
    );
    chunks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}
