# 服务器概览与资源快照

v0.3.0 提供当前系统信息、资源采样和纯 SSH 按需快照。v0.3.1 的[历史趋势、挂载点和网卡明细](resource-history.md)沿用同一授权范围。进程管理和告警的交付顺序见 [v0.3 规划](roadmap-v0.3.md)。

## 查看与授权

先更新平台，再逐台升级 Agent。设备总览查看 CPU、内存和网络速率。点击设备名称进入详情，可查看主机名、发行版、内核、架构、CPU 型号与逻辑核数、运行时长、Swap 和 1、5、15 分钟平均负载。原有[磁盘容量](device-disks.md)有独立的采集周期和时间戳。

内置管理员自动获得新权限。为其他用户的角色同时勾选「查看设备」和「查看服务器资源」，并授予相应设备范围。已有普通角色和 API Token 不自动增加权限。撤销授权后，服务端不再返回设备的 `host` 字段。查询不需要终端、自由命令或 sudo 权限，纯 SSH 手动采集使用已保存的登录配置。

## 数据来源与时效

| 状态 | 含义 |
| --- | --- |
| `current` | 本次 Agent 连接的有效快照，服务端收到后 45 秒内有效 |
| `snapshot` | 纯 SSH 单次采集，缓存 5 分钟，不能据此判断设备当前在线 |
| `waiting` | 等待新快照或网络策略生效 |
| `on_demand` | 纯 SSH 设备尚未手动采集，或 SSH 配置、路由已变更 |
| `offline` | 当前无有效 Agent 连接 |
| `unsupported` | 当前连接未协商资源采集，检查 Agent 版本及反向代理是否透传握手头 |
| `stale` | 快照过期，仅保留上次时间 |

Agent 在已认证的 WebSocket 握手中携带 `X-Farhelm-Host-Metrics: v1`，平台确认后才启用。旧平台不会触发上报，旧 Agent 不会收到新消息。无需扩大 hello 上限。首帧先显示基础信息，约一秒后取得差分读数，随后每 15 秒采集一次。页面沿用前台 10 秒刷新，多个查看者共享结果。当前快照只保存在平台内存中，平台重启或 Agent 重新连接后重新采集。v0.3.1 另将整机历史写入独立数据库，升级前及离线时段无历史回填。

CPU 占用基于整机时间差，空闲和 I/O 等待不计入忙碌时间。内存占用为总量减去 Linux 报告的可用量。网速汇总可见的非回环接口，包含虚拟网卡，可能重复计入同一流量。首次采样、计数回退、网卡变化或缺少字段时，相应读数为 null。容器内的 /proc、主机名或发行版可能只反映部分环境，也可能包含宿主机资源，不能用来推断容器配额或完整宿主机状态。

纯 SSH 设备点击「采集快照」后，在当前路由和已核实指纹下使用固定的只读命令，依赖 Linux /proc、uname、awk、sleep。每个 SSH 目标尝试最多 10 秒，输出合计最多 64 KiB。相同设备并发请求合并，平台最多同时处理 4 台。每用户每分钟 30 次，全平台 120 次，记录请求和结果。不会在设备列表刷新或 Agent 离线时自动登录 SSH 采集这些指标。

## API 和 Skill

以下路径以 `/api/v1` 为前缀，要求 `devices.read`、`metrics.read` 和对应设备范围。API Token 还需与所属账号的当前授权取交集。

| 请求 | 返回 |
| --- | --- |
| `GET /devices`、`GET /devices/:id` | 有权且设备未撤销时包含 `host`，无需逐台请求 |
| `GET /devices/:id/system` | 系统与硬件，含 `source`、`status`、`checked_at` |
| `GET /devices/:id/metrics` | 当前资源数据，含上述来源、状态和服务端接收时间（毫秒） |
| `POST /devices/:id/metrics/collect` | 仅纯 SSH，提交 `{"v":1}`，返回本次 `host` |

在下载并[配置 Skill](api-tokens.md) 后，使用下列命令。最后一条仅用于已授权的纯 SSH 设备。

```sh
python3 scripts/farhelm.py system DEVICE_ID
python3 scripts/farhelm.py metrics DEVICE_ID
python3 scripts/farhelm.py metrics DEVICE_ID --collect-ssh
```

## 开发版验证范围

本次验证使用 Node.js 24、隔离 SQLite 数据库、Chromium 和 Linux ARM64 容器。运行 `npm run check` 时，服务端、前端和契约在 macOS 上执行，Rust 测试由容器内的 Cargo 执行。

- `npm run test:disks` 同时验证服务器资源和磁盘。非 root Agent 通过 TLS 上报，SSH 目标固定主机指纹。比对容器主机名、架构、磁盘容量，验证快照来源、手动采集、审计和桌面及手机端切换设备。
- 设备导航、120 台设备分页、访问控制和 SSH 目标专项回归覆盖权限裁剪、设备范围、空操作台刷新、终端及回放。访问控制脚本使用模拟 Agent，SSH 目标脚本使用真实 sshd。
- 从 `c6fbc06` 构建 v0.2.24 平台和 Agent，分别与 v0.3.0 Agent 和平台连接。两种组合均保持心跳、完成磁盘采集，未发送未经协商的资源消息。旧库升级后，内置管理员获得新权限，原来只允许查看设备的 Token 仍不能查看资源。

以上为 v0.3.0 验证记录，未覆盖 Linux AMD64 实机、正式安装包升级或长时间压力测试。
