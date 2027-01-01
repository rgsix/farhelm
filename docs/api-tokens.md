# 通用 API、API Token 与 Skill

登录网页后，在左侧 **API Token** 中创建、查看、编辑和撤销自己的令牌，同页可下载 OpenAPI 文档与配套 Skill。管理员可查看和撤销所有账号的令牌。

## 创建和使用

[服务器资源巡检](host-metrics.md)需同时选择「查看设备」和「查看服务器资源」，并指定设备。使用 `system DEVICE_ID`、`metrics DEVICE_ID` 读取快照，不需要终端或执行命令权限。v0.3.1 可使用 `history DEVICE_ID --range 24h --summary` 读取区间统计。当前授权覆盖保留期内的全部历史，包含授权前已采集的数据。挂载点、块设备和网卡 ID 及查询参数见[历史监控](resource-history.md)。

[实时进程巡检](processes.md)需选择「查看设备」和「查看进程」。使用 `processes DEVICE_ID --sort rss --limit 20` 查询当前进程，用 `--ref` 和 `--snapshot` 读取同一快照的父子关系。纯 SSH 设备需手动指定 `--collect-ssh`。进程准备和结束接口不向 Token 开放。

[告警查询](alerts.md#权限和-api)需要 `devices.read`、`alerts.read` 和相应来源的查看权限。用 `alert-overview` 查看概览、`alerts` 检索当前或历史记录、`alert ALERT_ID` 查看详情与时间线。处理、管理和个人通知仅限网页登录后使用。

[网络巡检](network.md#api-与-skill)需选择「查看设备」和「查看网络详情」。可使用 `network`、`listeners`、`connections` 和 `network-history` 查询授权设备。纯 SSH 设备用 `listeners DEVICE_ID --collect-ssh` 显式采集。进程归属和服务名分别需要查看进程和查看服务的权限。Token 不提供完整对端和即时诊断。

[文件巡检](files.md#api-与-skill)需授予「查看设备」和「浏览文件」，读取文本另需「预览文件」。使用 `files DEVICE_ID` 查看获准的目录。Token 还受所有者在每个目录的人员授权约束，文件接口只开放目录、列表、属性和受限文本预览。v0.3.5 的编辑、上传替换、改权、版本、回收站、恢复和服务关联仅供获授权的 HTTPS 网页会话使用。

填写用途名称，从账号已获授权的权限和设备中选择，再设置有效期（最长 366 天）。默认勾选查看设备，设备默认不选，有效期 30 天。设备组只用于批量选择当前设备，保存后是具体设备 ID，不跟随标签变化。拥有全部设备权限的账号可以勾选全部设备，范围包含以后新增设备，仍受所属用户当前设备权限约束。

给 AI Agent 接入一台设备时，为该用途单独创建 Token，并只选目标设备。查询设备勾选「查看设备」。在部署了 Farhelm Agent 的设备上运行任务并读取输出时，另外勾选「执行命令」和「查看本人任务」。使用 API 交互终端时勾选「连接终端」，客户端凭一次性票据通过 WebSocket 接入。标准 SSH 入口使用平台账号密码。

完整 Token 只在创建成功时返回一次，前端以密码框展示并支持复制，关闭即清除。服务器只保存 SHA-256 摘要与不可用于认证的前缀。若创建时网络断开，先刷新列表核实；已创建但未拿到密钥的令牌应撤销后重新创建。

调用地址是**网页管理入口**加 `/api/v1`，支持平台已有的 HTTP/HTTPS 配置，不要使用仅接收 Agent 的 HTTPS 端口。请求通过 `Authorization: Bearer fh_api_…` 鉴权；禁止将令牌放 URL。无需网页登录或周期性刷新短期登录会话。

平台继续提供相同的任务、权限和审计逻辑。接口支持查询设备、健康和网络状态，配置健康检查与网络探测，提交/读取/取消命令任务，建立终端和读取会话录制。命令任务目前依赖 Agent，交互终端支持 Agent 与 SSH。

通过 `GET /api/v1/openapi.json` 获取 OpenAPI 3.1 文档，需有效登录会话或 API Token。各接口权限、参数和请求响应定义随服务端发布。账号、系统设置、设备凭据和 Token 管理需要网页登录会话。

## 主机、Docker 与业务证书

以下路径以 `/api/v1` 为前缀。

- `GET /devices/{id}/host-config` 读取在线 Agent 的主机基础配置，需 `devices.read` 和 `metrics.read`。
- `docker.read` 依赖 `devices.read`，可查看 Docker 环境、容器与日志、镜像、网络、卷、守护进程配置和 Compose 服务栈版本。日志和 Compose YAML 可能包含敏感内容。
- `docker.manage` 还需 `docker.read`。签发或编辑时缺少依赖返回 `400 TOKEN_PERMISSION_DEPENDENCY`。该权限可以删除容器、部署任意 Compose 配置和卸载数据卷，请限制设备范围。容器操作及服务栈写请求都必须带 1–128 字符的 `Idempotency-Key`。同一账号重试同一请求时沿用原键，换请求需换键。返回的 `task_id` 可用 `tasks.read` 查询执行结果。
- 私仓和模板只开放 GET。限定设备的 Token 只可查询或引用所选设备服务栈当前或历史版本使用的私仓，只可读取或引用内置模板。自定义模板需全部设备范围。私仓和模板的增删改需要网页登录。
- **已有管理员 Token 也适用**。具备 `devices.read` 即可读取 `/cert-center/certificates`、`/cert-center/certificates/{id}` 和 `/cert-center/sites`。全部设备范围可见未部署证书。限定范围时，仅显示通过分发目标或站点关联的证书，部署统计、明细、站点和网关只含授权设备。越权查询证书详情返回 404，指定范围外站点设备返回 403。DNS 服务商和证书中心的所有写操作仍需管理员网页登录。

## 授权和生命周期

- 每枚 Token 固定归属于创建者，不能通过请求体指定或更换所属用户。签发、修改和撤销需要网页登录会话。
- 有效权限与设备范围分别取 **Token 授权 ∩ 所属用户当前授权**。即使创建者是管理员，也不能绕过 Token 权限和设备范围。用户角色、用户组或设备授权变化会在下一次调用及终端权限检查时生效。
- Token 勾选「连接终端」并选中目标设备后，沿用所属用户当前的普通连接授权，包括管理员的默认普通连接权。使用 root SSH 账号或在终端提权，还需 Token 的 sudo 权限和对应的单机 sudo 授权。
- `tasks.read`、`recordings.read`、`audit.read` 默认查看所属用户本人的记录。查看他人记录需显式勾选对应 `.read_all` 和 `.read`；审计权限不包含取消他人任务或关闭他人终端。
- 限定设备的 Token 不能通过“本人审计”读到范围外设备，且不能读取无设备归属的平台审计。空设备范围不授予任何设备权限。
- 账号禁用或处于强制改密状态时，Token 不可使用；恢复账号后，未过期、未撤销的 Token 可按当前授权使用。网页退出登录或完成个人密码修改不会自动删除独立 API Token。
- 修改采用 `revision` 防止覆盖并发变更；到期或已撤销的 Token 不可续用，需要新建。撤销不可恢复。修改权限会重新检查已打开的终端；撤销立即触发终端检查，到期也会在终端输入和周期检查时生效。
- 已受理的命令任务保留原状态，Token 到期或撤销不会撤回已提交操作。如需停止任务，请在任务中心单独取消。
- 每个账号最多 100 枚未过期且未撤销令牌；创建限流每用户每分钟 10 次，调用限流每 Token 每分钟 300 次、同属用户每分钟 1000 次，并保留现有来源与操作级限流。

## 审计

创建、修改、撤销以及已识别 Token 的 API 请求均记录审计。请求记录包含所属用户、Token 名称和 ID、来源地址、请求 ID、方法、路由和 HTTP 结果码；原有业务操作审计继续保存命令、设备与任务等信息。查询请求也有记录，已撤销或到期密钥的尝试可追踪。审计不记录 Authorization、完整密钥或请求原始 body。

终端仍由平台统一录制，任务输出沿用现有存储。异步 Agent 事件保留原事件来源，可通过创建时的任务/终端 ID 关联 Token 调用。

## Skill 接入

从 API Token 页面下载 `farhelm-api-skill.tar.gz`，解压后将 `farhelm-api` 目录放入支持 Agent Skills 的 AI 客户端技能目录。仓库源文件位于 `skills/farhelm-api/`。客户端需要 Python 3.10+、脚本执行权限及到平台的网络连接；不需要 MCP 服务。

通过客户端的安全配置提供以下环境变量：

| 变量                     | 用途                                              |
| ------------------------ | ------------------------------------------------- |
| `FARHELM_URL`            | 平台网页管理地址，不带 `/api/v1`                  |
| `FARHELM_API_TOKEN_FILE` | 保存完整 Token 的文件路径，建议只允许当前用户读取 |
| `FARHELM_API_TOKEN`      | 不使用文件时可由客户端凭据配置注入                |
| `FARHELM_CA_FILE`        | 可选，私有 CA 的 PEM 文件；公共 CA 无需设置       |

随后使用 `python3 <技能目录>/scripts/farhelm.py me` 验证有效权限，`devices` 查询设备。Skill 含 API 参考、任务幂等提交、有限等待、分页和录制读取说明。Python 客户端拒绝重定向转发凭据，不跳过 TLS 验证，不自动重试写操作，不将 Token 放命令行参数。

需要连接终端时，在 Skill 目录使用 Python 3.11+ 安装 `requirements-terminal.txt`，再运行 `python3 scripts/farhelm.py terminal DEVICE_ID`。没有本地终端的 AI 客户端可加 `--command 'uptime' --seconds 30`。Agent 和纯 SSH 设备都沿用平台的终端授权和录制。见 [Skill 终端用法](../skills/farhelm-api/references/api.md#录制终端)。

## 本次验证（2026-10-19）

本地 Node.js 24.21.0：服务端全量 146 项、随后补充的 4 项权限/审计/客户端边界测试、前端 156 项、契约 334 项通过；最终 Token 专项 9 项全部通过；前后端构建和格式检查通过。新增测试使用独立 SQLite、自建 CA 和真实 HTTPS，终端使用明确标记的 Agent 协议测试端，验证录制及 Token 撤销/到期后的票据失效。

真实 Edge 中验证创建、设备组选择、编辑权限和有效期、一次性密钥显示、撤销、审计，以及 Skill/OpenAPI 文件下载；检查了 390px 手机布局。下载内容与仓库源文件逐字节一致，Skill 校验通过，Python 客户端实际完成 HTTPS 查询与幂等任务提交。Docker 构建上下文验证了运行时契约和 Skill 资源复制，一键安装脚本通过语法检查。本轮未重新运行完整 Linux Agent E2E 或完整生产镜像部署，不将本地通过视为生产验收。
