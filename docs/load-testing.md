# v0.3.8 负载复现

[规划与门槛](roadmap-v0.3.8.md) · [验收记录](acceptance/v0.3.8.md) · [容量估算](capacity-planning.md)

## 运行前

使用 Node 24、已安装的项目依赖、可运行开发证书脚本的 Bash 和 OpenSSL。从项目根目录启动。所有场景创建自己的数据目录、证书和随机登录口令，固定访问本次启动的 127.0.0.1 临时端口。请预留独立测试资源，避免构建、其他基准或备份与正式测量重叠。

真实 Agent 场景需在非 root Linux 中运行，提供 `/proc`、`getconf` 和匹配架构的可执行文件。建议独立临时容器，禁用外网，不挂载真实数据目录。该组命令会在自己的测试实例创建健康检查、探测目标和执行 `/bin/true` 的任务。默认使用监督进程和独立 Worker，每台单独注册，分别写入自己的状态目录，Tokio 使用两个工作线程。全部进程共用宿主内核和回环网络。

```bash
npm run test:load:smoke
npm run test:load:devices -- --count=500 --duration=120 --observers=5
npm run test:load:alerts -- --count=500 --duration=120
npm run test:load:metrics -- --count=500 --rounds=256 --duration=120
npm run test:load:reconnect -- --count=50 --duration=180
npm run test:load:web
```

| 命令后缀 | 负载与限制 |
| --- | --- |
| smoke | 先运行报告换算测试。默认 10 台离线设备，10 秒，验证启动、登录、列表、历史、告警、按设备授权的用户和 Token。历史可为空 |
| devices | 默认 500 台、25 组。稀疏模型每设备 336 条 CPU 记录。逐轮查询分页、详情、24 小时和七天 CPU、告警、通知和受限列表 |
| matrix | 500 台稠密数据，自动按 1、5、10、20 人各测 15 分钟。每 2 秒一轮，每人发 1 个并发请求，轮换 7 种业务操作、受限用户和受限 Token。业务操作用管理员和独立业务账号，受限身份只应看见指定的单台设备。各档和整体分别检查 P95 |
| alerts | 在查询模型上每设备追加 2 条活动、2 条结束告警及相应通知。用于读取已存在的告警，不执行触发逻辑 |
| metrics | 先顺序回放 15 秒整机、内核网络、4 张网卡和 2 块磁盘的全指标对象，独立 Worker 和数据库。默认 256 轮跨首小时，核对原始保留数和最后一小时计数。随后单独执行查询模型 |
| protocol | 使用真实 Ed25519 质询、签名、WSS 和 Agent 帧，按 10、50、100、200、300、500 分段接入。协商整机采样，2 秒心跳，15 秒样本，过期前尝试续期。默认 500 台、1 小时，`--synchronized=1` 按整 15 秒对齐 |
| reconnect | 同一出口完成注册和认证后主动断开全部套接字 10 秒，再并发认证。恢复耗时从解除断网开始计算。保留实际限流和重试，单列 429 次数。稳定统计在恢复后开始 |
| web | Playwright Chromium 以 1440 和 390 像素视口验证平台状态页。前台模式使用 500 台离线设备，每台 336 个 CPU 分钟汇总，记录提交登录到列表可见、20 次含防抖的搜索、24 小时和七天趋势绘制。在设备间切换 200 次，每次间隔至少 500 ms，记录直至正确设备标题可见的用时、429、5xx 和页面异常 |

## 完整数量级与长测

```bash
npm run test:load:matrix
npm run test:load:protocol
npm run test:load:protocol -- --synchronized=1

cargo build --release --locked --manifest-path agent/Cargo.toml
export FLEET_AGENT_BIN="$PWD/agent/target/release/farhelm-agent"
npm run test:load:baseline
npm run test:load:interactive -- --count=10 --observers=10
npm run test:load:interactive -- --count=50 --observers=10
npm run test:load:soak
```

- `--dense=1` 要求临时目录至少 10 GiB 可用空间，造数另计时。500 台共 16,128,000 条聚合记录，每个时间槽一个指标。直接插入合成数据并重建过期索引，覆盖整机和网络各 504 万条、网卡 403.2 万条、磁盘 201.6 万条。另有 10 万条任务、50 万条审计、10 万条已结束告警、1,000 条活动告警、10 万条通知、30 个用户、10 个自定义角色。权限断言实际使用管理员、单设备用户与单设备 Token。矩阵自动打开稠密模型并分档输出。
- `baseline` 默认单 Agent 预热 30 秒，只读设备列表。`mixed` 默认 10 台，`soak` 默认 50 台，均为 5 位观察者、预热 60 秒。以上场景均实测 1 小时并估算 24 小时负载。后两者每两台选一台配置两项健康检查，40% 设备各两个本地探测目标，每六轮提交一项命令。收集 Agent 的监督进程和 Worker 的 CPU、RSS，以及整分钟 CPU 有效采样。Linux 共享容器不提供独立 systemd、磁盘或网络。升级、SSH 需单独验证。带 systemd 的混合场景见下文。
- `interactive` 在 `mixed` 上叠加真实并发操作。每 10 秒在 10 个 PTY 中同时提交回显标记，计时至收到命令输出。3 个账号轮换使用，每 15 分钟重开会话，关闭后逐个核验审计和录制内容。每分钟同时上传、下载并校验两份各 1 MiB 加 67 字节的文件，每 15 分钟取消一个已运行任务并核对 `UNKNOWN`，最多 5 台设置 15 分钟磁盘采集。每 15 分钟安排两分钟健康目标返回 503 后恢复为 200，核对健康告警的打开及恢复总数。
- `--duration` 和 `--warmup` 单位为秒。矩阵默认预热 10 秒，协议持续上报默认 60 秒，其他模拟场景默认 1 秒。自定义测量时长上限 86400 秒。真实 Agent 上限 50，模拟设备上限 500。初次读取和缓存命中会一起计入总延迟。矩阵以外的观察者串行请求，各观察者并发，共用管理员会话。请求超时 15 秒，失败和超时保留在分母。协议模拟只上报整机，不能替代完整资源采集。
- 计时开始前等待指定数量的 Agent 上线。一个出口每分钟同一认证阶段各限 120 次，注册和首次认证都消耗额度。`auth` 挑战另有每来源每 30 秒 60 次的上限，429 可能给出错开的重试时间。超过 50 个模拟连接时，每个注册完成后等待 525 ms，然后以 530 ms 间距逐台认证。首次接入可能需要约 9 分钟。按实际出口拓扑另做验证。

### 在一次性 Debian 虚拟机叠加服务操作

只在专用于本次测试的 Debian 12 虚拟机执行。主机名形如 `fh-v038-verify-时间戳`，或与[服务专项](services.md#复现服务专项测试)共用 `fh-v033-verify-p038-时间戳`。PID 1 必须为 systemd。预先安装 Python 3、polkitd、OpenSSL 和 Node 24，创建 `fleet` 用户并加入 `systemd-journal` 组，重新登录。为本组单独限制 2 核、3 GiB。

1. 用 root 在临时虚拟机内运行一次 `sh tests/load/systemd-fixture.sh`。脚本创建固定单元 `fh38-load.service`，使用动态系统用户在 `127.0.0.1:38998` 提供测试响应。polkit 只为 `fleet` 增加该单元的重载权限。不要在已有业务主机安装该单元。
2. 切换到 `fleet`，确认 `id` 包含日志组，设置 `FLEET_AGENT_BIN` 指向新构建的 Linux Release Agent。准备平台依赖后，在仓库根目录运行 `npm run test:load:interactive -- --count=50 --observers=10 --systemd=1`。预构建目录可直接执行 `node tests/load/run.mjs mixed --interactive=1 --count=50 --observers=10 --systemd=1`，无 Git 时传入 `FLEET_LOAD_REVISION`。
3. 此选项要求至少 2 台。保留全部常规交互，在最后一台额外绑定 systemd 与 HTTP 两项健康检查，配置服务采集异常告警。每分钟读取日志，每 15 分钟通过操作确认接口重载一次，核对任务结果、活动状态、两项新检查和操作前游标以后的日志标记。报告 `service` 单列轮询、复检、标记与耗时，`checks` 仍为周期性注入 503 的 HTTP 检查数。
4. 归档 `.test-output/load/` 中的汇总并删除本次一次性虚拟机。报告不含 journal 正文、命令内容、终端输入和测试凭据。

## 单独验证故障与恢复

各次使用全新临时实例。压测时长不包含以下演练。故障记录为独立 JSON，按步骤核对，无全天估算。

```bash
npm run test:load:reconnect -- --count=50 --warmup=15 --duration=90
npm run test:load:reconnect -- --count=500 --warmup=15 --duration=600
npm run test:load:recovery
npm run test:load:recovery -- renewal
npm run test:load:recovery -- fleet
npm run test:load:pressure
npm run test:load:web -- --background
```

- `reconnect` 使用协议模拟器，强制关闭全部 WSS，停 10 秒后允许同一出口的全部连接同时重试。`recovery_ms` 是到全部连接重新协商采样的耗时，`recovery_limited` 只统计这段时间。恢复后继续测量，检查掉线、续期、应收和实际送达样本。
- `recovery` 使用真实 Linux Release Agent、临时 TLS 服务和回环 TCP 中继。分别切断 10 秒、连续抖动四次、断开超过 60 秒，检查保留的 shell PID、审计原因与释放。重启 Agent，强制终止其 Worker，正常和强制终止服务端。通过同一个幂等键、任务号、终态和文件落盘次数核对结果。可传 `network` 或 `restart` 分开执行。
- `renewal` 使用单独的 80 秒测试凭据，通过本实例内部请求占满认证窗口。核对初次受限后的接入、续期受限期间的任务和原凭据到期后的连通性。正常凭据仍为 300 秒。
- `fleet` 逐台注册 50 个非 root Linux Agent，等首次注册限流窗口结束，再用同一中继中断全部控制连接 10 秒。核对 50 个原设备 ID、1 个保留终端、运行中任务及审计。重新连齐后再观察 310 秒，覆盖默认凭据到期点，核对认证、断开次数及每台的恢复采样。
- `pressure` 要求非 root 隔离 Linux 容器，启动时额外挂载 `--tmpfs /pressure:rw,size=256m,mode=1777`。仅允许空的 192–320 MiB 专用 tmpfs，切勿指向数据盘。使用真实 SQLite 写锁、Worker 终止、预留空间、触发器拒写及主库只读，验证过载响应、审计和告警事务回滚、明确的丢弃与未确认计数及故障解除后的恢复。
- `web -- --background` 需要 Playwright 对应版本的完整 Chromium。使用独立临时配置，在真实空白标签页前置后检查原页 `document.hidden`，每分钟复核，30 分钟统计后台 API 请求。回到前台要求 5 秒内取得新的运行状态。证书仅用于临时回环服务。

## 读报告

控制台输出本次 JSON 路径，配套 Markdown 位于同目录 `.test-output/load/`。运行中以原子替换更新进度。可执行 `npm run test:load:report -- 报告路径.json` 重新生成终端摘要。浏览器产物另在 `.test-output/load/web/`。无 Git 的隔离构建可通过 `FLEET_LOAD_REVISION` 传入提交号。

`completed` 表示命令完成且自身断言未发现问题。目标超限为 `issues`，启动或执行失败为 `failed`，收到中断信号时标为 `interrupted`，停止循环、关闭子进程和服务器、清理临时数据。若进程被强制终止，报告可能停留在中间状态。负载工具与服务端共用进程，平台 CPU、RSS 包含驱动和历史 Worker，Agent 单列。协议样本和真实 CPU 整分钟覆盖率均有各自的统计边界。完整验收还需核对计划中的时长、操作组合、丢失、权限、架构和故障注入。

## 从一小时估算一天

`baseline`、`mixed`（含 `interactive`）、`soak`、`protocol` 和 `matrix` 在实测满 3600 秒且不足一天、完成 CPU 覆盖率检查或四档查询后，在 Markdown 和 `test:load:report` 里列出 24 小时估算。JSON 保留实测值与原始运行状态。运行中、启动失败或测量不足一小时的报告不生成估算。超限或中断的报告保留 `issues` 或 `interrupted` 及问题列表，估算不改变验收结论。

- 假设设备数、观察者、上报频率和操作组合不变。将预热后计数乘以 `86400 / elapsed`，用实际秒数处理调度偏差。HTTP 只计算延迟表内的请求，包含失败和命令提交。控制流量只统计双向控制帧载荷，未含 TLS、文件传输或探测目标的流量。平均占用核数乘以 24 得到一天的核时。
- 矩阵按四档各占四分之一时间估算受测请求量。交互负载另算回显、文件往返和双向校验字节。启用服务操作时另算完成复检的重载与日志请求。
- 历史库按测量段最后一小时的完整时间槽计算，末尾留 15 秒给写入。按对象和粒度求每槽平均行数和载荷字节，缺少数据的时间槽也计入分母。15 秒原始数据保留 240 槽，1 分钟和 5 分钟汇总一天分别为 1440、288 槽。不把预热、启动阶段的累计写入或已有数据库大小乘 24。实际磁盘预算还需计入索引、页开销、主库、WAL 和其他业务数据。
- 平均负载、延迟、RSS、断线、丢失、积压及有效采样率只报告实测值。跨小时续期、定时任务、慢性内存增长和全天稳定性无法由这次测量确认。
