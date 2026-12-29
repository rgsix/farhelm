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
| smoke | 默认 10 台离线设备，10 秒，验证启动、登录、列表、历史、告警、按设备授权的用户和 Token。历史可为空 |
| devices | 默认 500 台、25 组。稀疏模型每设备 336 条 CPU 记录。逐轮查询分页、详情、24 小时和七天 CPU、告警、通知和受限列表 |
| alerts | 在查询模型上每设备追加 2 条活动、2 条结束告警及相应通知。用于读取已存在的告警，不执行触发逻辑 |
| metrics | 先顺序回放 15 秒整机、内核网络、4 张网卡和 2 块磁盘的全指标对象，独立 Worker 和数据库。默认 256 轮跨首小时，核对原始保留数和最后一小时计数。随后单独执行查询模型 |
| protocol | 使用真实 Ed25519 质询、签名、WSS 和 Agent 帧，按 10、50、100、200、300、500 分段接入。协商整机采样，2 秒心跳，15 秒样本，过期前尝试续期。默认 500 台、2 小时，`--synchronized=1` 按整 15 秒对齐 |
| reconnect | 同一出口完成注册和认证后主动断开全部套接字 10 秒，再并发认证。恢复耗时从解除断网开始计算。保留实际限流和重试，单列 429 次数。稳定统计在恢复后开始 |
| web | Playwright Chromium 以 1440 和 390 像素视口验证平台状态页。在 500 台离线设备中切换 200 次，每次间隔至少 500 ms，记录直至正确设备标题可见的用时、429、5xx、页面异常 |

## 完整数量级与长测

```bash
npm run test:load:devices -- --count=500 --dense=1 --duration=7200 --observers=5
npm run test:load:protocol -- --count=500 --duration=7200
npm run test:load:protocol -- --count=500 --duration=7200 --synchronized=1

cargo build --release --locked --manifest-path agent/Cargo.toml
export FLEET_AGENT_BIN="$PWD/agent/target/release/farhelm-agent"
npm run test:load:baseline
npm run test:load:mixed
npm run test:load:soak
```

- `--dense=1` 要求临时目录至少 10 GiB 可用空间，造数另计时。500 台共 16,128,000 条聚合记录，每个时间槽一个指标。直接插入合成数据并重建过期索引，覆盖整机和网络各 504 万条、网卡 403.2 万条、磁盘 201.6 万条。另有 10 万条任务、50 万条审计、10 万条已结束告警、1,000 条活动告警、10 万条通知、30 个用户、10 个自定义角色。权限断言实际使用管理员、单设备用户与单设备 Token。执行多观察者矩阵时分别设置 1、5、10、20，保留独立结果。
- `baseline` 默认单 Agent 30 分钟，只读设备列表。`mixed` 默认 10 台 2 小时，`soak` 默认 50 台 24 小时。后两者每两台选一台配置两项健康检查，40% 设备各两个本地探测目标，每六轮提交一项命令。收集 Agent 的监督进程和 Worker 的 CPU、RSS，以及整分钟 CPU 有效采样。Linux 共享容器不提供独立 systemd、磁盘或网络。PTY、文件传输、升级和 SSH 需追加专项测试并记录是否同时运行。
- `--duration` 和 `--warmup` 单位为秒。真实设备默认预热 30 秒，模拟默认 1 秒，最长测量 86400 秒。真实 Agent 上限 50，模拟设备上限 500。初次读取和缓存命中会一起计入总延迟。每位观察者串行请求，各观察者并发，共用管理员会话。请求超时 15 秒，失败和超时保留在分母。协议模拟只上报整机，不能替代完整资源采集。
- 计时开始前等待指定数量的 Agent 上线。一个出口每分钟同一认证阶段各限 120 次，注册和首次认证都消耗额度。500 台同出口长测可能在续期时重试、掉线或无法完成爬坡。保留失败信息，按实际出口拓扑另做验证。

## 读报告

控制台输出本次 JSON 路径，配套 Markdown 位于同目录 `.test-output/load/`。运行中以原子替换更新进度。可执行 `npm run test:load:report -- 报告路径.json` 重新生成终端摘要。浏览器产物另在 `.test-output/load/web/`。无 Git 的隔离构建可通过 `FLEET_LOAD_REVISION` 传入提交号。

`completed` 表示命令完成且自身断言未发现问题。目标超限为 `issues`，启动或执行失败为 `failed`，正常收到中断信号时停止循环、关闭子进程和服务器、清理临时数据。若进程被强制终止，报告可能停留在中间状态。负载工具与服务端共用进程，平台 CPU、RSS 包含驱动和历史 Worker，Agent 单列。协议样本和真实 CPU 整分钟覆盖率均有各自的统计边界。完整验收还需核对计划中的时长、操作组合、丢失、权限、架构和故障注入。
