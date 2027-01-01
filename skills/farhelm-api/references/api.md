# Farhelm API 参考

本版 OpenAPI 3.1.0 共 137 个 HTTP 操作，脚本提供 51 个子命令。[方法与权限索引](#方法与权限索引)覆盖所有公开路径。用部署环境的 `fh request GET /openapi.json` 核实版本、参数、请求体与响应。路径省略管理入口后的 `/api/v1`。示例中的 D、S、C、R、K 等分别替换为真实设备、栈、容器、版本和本次操作的唯一键。

## 连接和授权

在 Skill 目录使用 Python 3.10+。将管理入口写入 `FARHELM_URL`，私有 CA 通过 `FARHELM_CA_FILE` 指定。环境中配置 `FARHELM_API_TOKEN_FILE` 或 `FARHELM_API_TOKEN`，前者优先。客户端自动设置 Bearer 头，验证 TLS 并拒绝 HTTP 重定向。只在可信网络内使用管理入口，涉及敏感内容时使用 HTTPS。

```sh
fh() { python3 scripts/farhelm.py "$@"; }
fh me
fh devices
fh request GET '/devices?page=1&limit=50'
fh request GET /openapi.json
```

有效范围取 Token 和所属账号当前权限、设备范围的交集。没有设备时无设备访问权限。读本人任务、录制和审计分别需要 `tasks.read`、`recordings.read`、`audit.read`。读取他人记录另需相应 `.read_all`，不会因此获得取消他人任务或结束他人会话的权限。限定设备的 Token 看不到无设备归属的平台审计。

| 选择的权限 | 还须勾选（逐层满足） |
| --- | --- |
| `metrics.read`、`files.read`、`services.read`、`processes.read`、`alerts.read`、`network.inspect`、`docker.read` | `devices.read` |
| 其他全部 `files.*` | `files.read` |
| `services.restart`、`services.manage`、`logs.read` | `services.read` |
| `processes.terminate` | `processes.read` |
| `processes.force_terminate` | `processes.terminate` 和 `processes.read` |
| `alerts.handle`、`alerts.manage` | `alerts.read`，访问时按来源再校验 |
| `network.peers`、`network.diagnose` | `network.inspect` |
| `docker.manage` | `docker.read` |
| `tasks.read_all`、`recordings.read_all`、`audit.read_all` | 各自的 `.read` |

## 通用请求与幂等

`fh request METHOD PATH [--body-file PATH] [--idempotency-key K] [--raw]`。PATH 必须以单个斜杠开头，路径参数逐段 URL 编码，含查询串时给整个路径加引号。当前 API 使用 GET、POST、PUT、DELETE。脚本也能发送 PATCH，当前无公开 PATCH 路由。

- JSON 请求含 `"v":1`，非 GET 省略文件时默认发送 `{"v":1}`。传入的 UTF-8 JSON 文件须含完整请求体，`--body-file -` 从标准输入读 JSON。不要在命令行写密码或粘贴敏感 JSON。含确认码、票据或密钥的本地文件仅允许本人读取，用后安全清理。
- 两种分块 PUT 用 `--body-file PATH` 直接发送二进制，类型为 `application/octet-stream`。读取二进制分块、图片或输出时用 `--raw`，保存到受保护的新文件。HTTP 错误只显示状态和错误码。
- 每次逻辑写操作用独立的 `Idempotency-Key`，允许 ASCII 字母、数字和 `_.:-`。命令、5 个 Docker 写入、服务 control、进程 terminate 要求 1–128 字符。文件 operations 提交和发起 upload 要求 8–128 字符。download 不用键。prepare、暂存、分块、传输 commit、告警动作和网络诊断不要求键。
- 写操作从不自动重试。响应丢失先查原 ID 与审计。只有同账号、同一键、完全相同的原提交才可核实幂等结果。服务、进程和文件提交绑定预检确认码，重跑便捷命令会重新预检。遇到 `UNKNOWN`、`unknown` 或网络超时禁止换键盲重发，先核实目标状态。变更需符合用户明确授权，删除、卸载、销毁数据或强制结束进程在需要时再次确认。

## 主机与资源

```sh
fh host-config D
fh system D
fh metrics D
fh history D --range 24h --metrics cpu_percent,memory_percent --summary
fh request GET /devices/D/metrics/interfaces
fh history D --kind interfaces --id RESOURCE_ID --range 7d --summary
```

`host-config` 只读在线 Agent 的主机名、时区、NTP 和 Swap。`metrics D --collect-ssh` 主动取一次纯 SSH 快照。`history D [--kind host|mounts|disks|interfaces] [--id ID] [--range 15m|1h|24h|7d | --from MS --to MS] [--step SEC] [--metrics CSV] [--summary]`。host 不传 ID，其他类型先从明细列表取 ID。自定义时间最多七天，step 可选 15、60、300、1800、3600 秒，挂载点不传。summary 仅用于整机统计或单网卡流量。说明采样覆盖和截断；虚拟网卡可能重复计数。

## Docker 与 Compose

```sh
fh docker-env D
fh docker-daemon-config D
fh docker-containers D --q web --state running --project orders
fh docker-container D C
fh docker-logs D C --tail 200 --since UNIX_SECONDS --timestamps
fh docker-images D
fh docker-networks D
fh docker-volumes D
fh docker-registries
fh docker-templates --q nginx --category web --source builtin
fh docker-template TEMPLATE_ID
fh docker-stacks --device D --q orders
fh docker-stack D S
fh docker-stack D S --revision HISTORY_REV
```

以上筛选项均可省略。日志 tail 默认 200，范围 1–2000。since 是 Unix **秒**。模板 category 可用 web、database、storage、monitoring、custom，source 可用 builtin、custom。限定设备时只可用内置模板，只能读取或引用所选设备栈当前或历史版本用过的私仓。私仓和模板写入须网页登录。日志、YAML 和守护进程配置即使经过脱敏也可能包含敏感内容。

```sh
fh docker-container-action D C --operation restart --idempotency-key K1
fh docker-stack-deploy D --name orders --compose-file compose.yaml --env-file public.env \
  --secret-env-file private.env --registry-id REGISTRY_ID --description orders --idempotency-key K2
fh docker-stack-update D S --revision R --compose-file compose.yaml --env-file public.env \
  --keep-secret DB_PASSWORD --idempotency-key K3
fh docker-stack-action D S --revision R --operation pull_up --idempotency-key K4
fh docker-stack-rollback D S --revision R --target-revision HISTORY_REV --idempotency-key K5
```

- 容器动作 start、stop、restart、remove。仅 remove 可加 `--force`。栈动作 deploy、pull_up、restart、stop、down。仅 down 可加 `--remove-volumes` 或 `--delete-stack`，须核对卷数据和栈记录删除范围。
- 部署需要 `--name`（小写字母或数字开头，允许下划线和短横线，最多 63 字符）和 `--compose-file`（UTF-8，最多 256 KiB）。更新不传名称，YAML 可省略。两者都可选 `--description`、`--registry-id ID ...`、`--env-file PATH`、`--secret-env-file PATH`。未传的更新字段沿用原值，私仓列表整表替换。
- 环境文件每行 `KEY=VALUE`，忽略空行与整行注释，按首个等号切分。值保留空格和额外等号，不展开引号、变量或 Shell 指令。名称不可重复。普通文件拒绝可识别的敏感项，操作者仍须把所有敏感值放入密钥文件。API 的变量名字段是 `key`，密钥生成 `{key,value,secret:true}`。仅更新可重复传 `--keep-secret KEY`，生成 `{key,secret:true,keep:true}`。一旦提供任一环境选项，须列出完整环境表，遗漏的项会移除。完全不传则沿用原表。
- 每次修改前重读详情。R 取 `stack.revision`，历史配置编号看 `current_revision` 和 `revisions`。更新 PUT 有服务端乐观锁。动作和回滚的 POST 不接受 revision，脚本先 GET 比对再 POST，期间仍可能发生并发变更。回滚提交 `target_revision`。检查返回的 warnings、task_id 和终态，再验证容器日志、健康检查和站点。

## 证书与 HTTPS 站点

仅管理员所属、具有 `devices.read` 的 Token 可读。下面的筛选参数均可选。

```sh
fh certs --q example.org --status valid --source acme_dns
fh cert CERT_ID
fh https-sites --device D --cert CERT_ID --q example.org
```

状态可用 pending、valid、issuing、renewing、expiring、expired、error，来源 manual 或 acme_dns。限定设备时只返回关联证书和授权范围内的部署、网关与站点。未部署证书需全部设备范围。DNS 服务商、私钥及证书中心写操作留在网页端。

## 服务和进程

```sh
fh services D --state failed
fh services D --unit orders.service
fh service-logs D orders.service --range 15m --priority 4
fh service-action D orders.service --revision DIGEST --operation restart --reason 发布 --idempotency-key SERVICE_KEY
fh request GET /devices/D/services/orders.service/verifications/TASK_ID
fh processes D --sort rss --limit 20
fh processes D --ref REF --snapshot SNAPSHOT
fh process-terminate D REF --signal Term --reason 已确认实例 --idempotency-key TERM_KEY
fh request GET /devices/D/processes/REF/operations/TASK_ID
```

- `services D` 可选 `--unit UNIT.service` 或 `--summary`，列表支持 `--q --state --file --favorite --sort --snapshot --limit --offset`。排序 priority、name、memory、restarts。完整单元名不与列表筛选混用。日志需 `logs.read` 和单元授权，range 可用 5m、15m、1h、6h、24h、boot、instance、custom。custom 传 `--from MS --to MS`，最多 24 小时。priority 为 0–7。翻页单独传 `--cursor CURSOR`。
- 服务动作先核对详情允许的操作，使用 64 位十六进制 revision。restart、reload 需要 `services.restart` 或 `services.manage`，start、stop 需要 manage。stop 另传 `--confirm-unit orders.service`。脚本向 prepare 提交 operation、revision，核对目标后向 control 提交 operation、confirmation、reason，停止时带 confirm_unit。检查 verification 和实际健康。操作历史另需 `tasks.read`。
- `processes D` 可按 `--q --user --service --state --sort --snapshot --limit --offset` 查询。状态 R、S、D、T、Z，排序 cpu、rss、pid、uptime。数字搜索精确匹配 PID。实例 ref 是 32 位小写十六进制，详情仅与 snapshot 配合。服务和进程的 limit 可用 20、50、100。纯 SSH 用 `--collect-ssh` 主动采集，不能同时指定旧快照。
- 结束操作需要 `--reason`，默认 Term。只有 Term 后五分钟内同一实例仍运行、明确授权强制结束且有 `processes.force_terminate` 时才执行 `fh process-terminate D REF --signal Kill --previous TERM_TASK_ID --confirm-pid PID --reason 已确认仍运行 --idempotency-key KILL_KEY`。previous 用在 prepare，confirm_pid 用在 terminate。两次信号使用不同键。不要尝试绕过保护进程限制。

## 网络与健康

```sh
fh network D
fh listeners D --port 8080 --protocol tcp --family 4
fh connections D --summary
fh network-history D --range 24h
fh request GET /devices/D/network/connections/peers
fh request GET /devices/D/network-probes
fh network-diagnostics D --kind probe --target 0 --revision R
fh network-diagnostics D
fh network-diagnostics D --run RUN_ID
```

监听和连接支持 `--collect-ssh --port --protocol tcp|udp --family 4|6 --snapshot --page --limit 20|50|100`。采集与复用快照互斥。监听另支持 `--scope loopback|wildcard|specific`、`--q`。连接默认按端口，另可传 `--state` 和 `--summary` 或 `--processes`。进程归属需 `processes.read`，服务名需 `services.read`。历史范围与整机一致，默认 1h。监听不能直接证明外部可达。

诊断无参数查最近七天，加 `--run` 查单次。发起时三项参数必须齐全。probe 的 target 是已启用目标的索引字符串 0–4，health 使用已启用且非 systemd 的健康检查 ID，另需 `health.manage`。revision 取对应配置。先 GET 后 PUT 更新配置，健康检查体为 `{v:1,revision,checks:[...]}`，手动运行传 `{v:1,revision}`。网络探测更新需 `network.manage`。

## 告警

```sh
fh alert-overview --range 7d
fh alerts --device D --severity critical
fh alerts --history --range 24h --disposition resolved
fh alert ALERT_ID
fh alert-action ALERT_ID --operation acknowledge --revision R --note 正在排查
fh alert-action ALERT_ID --operation silence --revision R --ends-at END_MS
fh request POST /alert-silences --body-file window.json
fh request DELETE /alert-silences/WINDOW_ID
```

概览范围 24h、7d、30d。列表还支持 `--group --kind --q --page --limit`，severity 为 warning 或 critical，range 另支持 90d。disposition 自动选择历史，可用 recovered、resolved、rule_changed、target_removed。手动解决 resolved 单列，只有 recovered 计入自动恢复，fresh=false 不代表已恢复。

每次处理前重读 revision。acknowledge、comments、resolve、silence 均可附 note，comments 必填，最多 500 字符。仅 silence 传结束毫秒，最长一天。批量确认或静默用 `items:[{id,revision}]`，最多 100 项，任一冲突则整批回滚。临时静默需 handle，维护窗口需 manage。维护窗口正文含 v、scope、ends_at，可选 starts_at、reason，最长 30 天。device/rule 传 target，all 省略 target。全局和组规则及对应维护窗口仅限管理员所属、有效设备范围为 * 的令牌。创建规则提交 `{v:1,rule:{...}}`，新规则 revision 为 0，修改带当前版本，删除提交 `{v:1,revision}`。

## 文件浏览、下载和编辑

先查 `roots` 返回的 id、revision、actions。支持系统根的在线 Agent 默认在没有匹配用户、角色或组策略时提供 `/`，命中任一策略后以该设备上显式授权目录与动作为准。非 root 权限、敏感路径黑名单（如 .ssh、.env、shadow、私钥和 Agent 数据目录）、符号链接和跨挂载限制仍生效。使用根下相对路径。内容与变更必须走 HTTPS。

```sh
fh files D
fh files D --root ROOT_ID --path logs --q app
fh files D --root ROOT_ID --path logs/app.log --stat
fh files D --root ROOT_ID --path logs/app.log --preview tail
fh file-download D --root ROOT_ID --path logs/app.log --output app.log
fh file-write D --root ROOT_ID --path conf/app.ini --revision ROOT_REV --version FILE_VERSION \
  --content-file new.ini --idempotency-key FILE_EDIT_KEY
fh request GET /devices/D/files/operations/OP_ID
```

- 浏览需 `files.read`，翻页带 `--offset N --version DIR_VERSION`，partial 表示不完整。预览另需 `files.preview`，head/tail 最多 128 KiB，full 最多 512 KiB。可指定文件 `--version`。图片用 `fh request POST /devices/D/files/preview --body-file image.json --raw`，正文含 v、root_id、path、version 和 `mode:"image"`。仅允许已识别的 PNG/JPEG/GIF/WebP。
- 下载另需 `files.download`。可传 `--revision ROOT_REV --version FILE_VERSION` 固定预期版本。脚本 stat 后按 version、size 发起传输，逐块下载，只在 commit 返回 done 且 SHA-256 匹配后保存到本地新路径，不覆盖已有文件。
- 上传新文件另需 `files.upload`。用 `fh request POST /devices/D/files/transfers --body-file upload.json --idempotency-key UPLOAD_KEY` 提交 v、root_id、revision、path、direction=upload、size 和 sha256。传输最大 512 MiB。依次 `fh request PUT /devices/D/files/transfers/ID/chunks/0 --body-file block.bin`，从 0 起按 1 MiB 分块，最后一块可不足，核对 offset。提交 `fh request POST /devices/D/files/transfers/ID/commit --body-file digest.json`，正文含 v 和 sha256。查询原传输 ID 确认结果。
- `file-write` 编辑已有 UTF-8 文本，最多 512 KiB，须 `files.write` 和 `files.preview`。用根 revision 和目标文件 version 打开原文，取原始 sha256，申请暂存并传入本地原始字节。用 `{op:"edit",path,version,original,stage,size,digest}` 计划预检，再用 id、confirmation 和幂等键提交，按操作 id 查询终态。确认和暂存必须使用同一枚 Token。
- 其他计划使用 `fh request POST /devices/D/files/operations/prepare --body-file plan.json`，正文含 v、root_id、revision、plan。核对返回的路径影响、数量、备份和关联服务后，向 `/devices/D/files/operations` POST 含 v、id、confirmation 的文件并传幂等键。永久清理、多项移入回收站或设为 0777 等情形需 confirm 填路径末段。未经明确授权不得执行删除、清空回收站或放宽权限。

| 动作 | 除 files.read 外的 files 权限 |
| --- | --- |
| create、mkdir | write |
| edit、replace、copy | write，分别再需 preview、upload、download |
| move、rename | write 和 delete |
| trash、chmod / chgrp | 分别为 delete、permissions |
| backup、lock、unlock、查版本 | backup，读取备份另需 preview 或 download |
| 查回收站、restore / untrash | restore，执行恢复另需 write，恢复权限再需 permissions |
| purge | purge，列举目标另需对应的 backup 或 restore |

## 命令任务与审计

```sh
fh exec D --cwd /tmp --idempotency-key TASK_KEY -- /usr/bin/uptime
fh wait TASK_ID --seconds 30
fh output TASK_ID stdout
fh output TASK_ID stderr
fh list tasks --device-id D --limit 50
fh list audit --cursor CURSOR
fh request POST /tasks/TASK_ID/cancel
```

exec 仅支持 Agent。cwd 用绝对路径，双短横后为独立 argv，不隐式解释管道或重定向。可选 `--timeout-ms` 100–3600000（默认 30000）、`--ttl-seconds` 1–86400（默认 300）、`--max-output-bytes` 0–1048576（默认 1048576）。wait 仅轮询，1–600 秒，默认 30。超时返回最后状态，不取消任务。检查顶层 status 和 result，仅 SUCCEEDED 表示任务成功。output 写原始字节，无输出制品时可能返回 OUTPUT_NOT_AVAILABLE。

`list tasks|audit|terminal-sessions [--device-id D] [--limit 1..100] [--cursor CURSOR]`。按 page.has_more 和 page.next_cursor 翻页，保持其余条件不变。通用请求可另传 q、actor_id、from、to，任务和会话可传 status，审计可传 action。

## 录制终端

```sh
python3 -m pip install -r requirements-terminal.txt
fh terminal D
fh terminal D --command 'uptime' --seconds 30
fh list terminal-sessions --device-id D
fh recording SESSION_ID --after 0
```

仅此功能需要 Python 3.11+ 和可选 WebSocket 依赖。交互使用本地 Linux/macOS 终端，非交互用单行 Shell 命令。就绪后等待 1–600 秒，单命令默认 60 秒。会话正常关闭且结果完整时返回远端退出码。输出可能含提示符、回显和控制字符，不在命令里输入密码。中断后先核对录制。

需要 `terminal.connect` 和目标设备普通连接授权，root SSH 或提权还需 `terminal.sudo` 及单机授权。脚本向 terminal-sessions 提交 v、device_id、cols、rows，以同源 Origin 接入 `/api/v1/terminal/ws`，通过 terminal.attach 兑换 session_id 和一次性 ticket。平台录制 Agent 或 SSH 会话。录制以 next 作为下一页 after，每页最多 128 条，输出为 Base64。export 仅登记审计，内容仍经 recording 分页读取。设备终端命令查询须同时指定 from 和 to 毫秒，跨度不超过七天。

## 常见错误

| 错误 | 处理 |
| --- | --- |
| 400 TOKEN_PERMISSION_DEPENDENCY | 在网页端按依赖表补齐权限，或移除不需要的动作 |
| 401 API_TOKEN_INVALID | 停止操作，核实到期、撤销和账号状态 |
| 403 PERMISSION_DENIED / DEVICE_SCOPE_DENIED | 核对 me、设备 ID、来源或单元、目录策略，不切换账号绕过 |
| 403 GLOBAL_SCOPE_REQUIRED | 核对自定义模板或私仓引用的范围，优先使用可见资源 |
| 403 ADMIN_REQUIRED / INTERACTIVE_LOGIN_REQUIRED / API_TOKEN_ENDPOINT_DENIED | 核实所属账号及网页专用接口边界 |
| 403 FILE_HTTPS_REQUIRED | 改用可信 HTTPS 管理入口，核对 CA |
| 404 CERT_NOT_FOUND | 证书不存在或在范围外 |
| 409 DOCKER_CONFIG_AGENT_UPDATE_REQUIRED / HOST_CONFIG_AGENT_UPDATE_REQUIRED / FILE_AGENT_UPDATE_REQUIRED | 当前 Agent 缺少相应能力，由管理员在网页端安排升级 |
| 409 HOST_CONFIG_AGENT_REQUIRED / AGENT_REQUIRED_FOR_TASKS | 核对接入方式，纯 SSH 无对应 Agent 能力 |
| 409 REVISION_CONFLICT / ALERT_CHANGED / FILE_CHANGED / NETWORK_CONFIG_CHANGED | 重新读取当前版本和配置，核对变更后再决定 |
| 409 IDEMPOTENCY_CONFLICT | 同键已绑定其他请求，查原任务与确认码，不自动换键 |
| 409 PROCESS_PROTECTED / PROCESS_TARGET_CHANGED / FILE_EXPIRED | 停止操作，检查实例、预检有效期或传输状态 |
| 429 / TERMINAL_CREATION_COOLDOWN | 遵守 Retry-After，避免频繁创建和关闭终端 |
| 503 / 507 | 核实服务或存储可用性，写结果不明时先查询原记录 |

## 方法与权限索引

逐项对应本版 OpenAPI 的 `x-permissions-any-of`。同列多项表示入口接受其中之一，具体动作仍须满足上文的依赖、来源、设备、角色和资源策略。路径参数用花括号标出。键列标记必须携带 Idempotency-Key 的提交。

| 方法与路径 | 入口权限 | 键 |
| --- | --- | --- |
| `GET /alert-options` | `alerts.read` | — |
| `GET /alert-rules` | `alerts.manage` | — |
| `POST /alert-rules` | `alerts.manage` | — |
| `PUT /alert-rules/{id}` | `alerts.manage` | — |
| `DELETE /alert-rules/{id}` | `alerts.manage` | — |
| `GET /alert-silences` | `alerts.handle` 或 `alerts.manage` | — |
| `POST /alert-silences` | `alerts.manage` | — |
| `DELETE /alert-silences/{id}` | `alerts.handle` 或 `alerts.manage` | — |
| `GET /alerts` | `alerts.read` | — |
| `GET /alerts/{id}` | `alerts.read` | — |
| `POST /alerts/{id}/acknowledge` | `alerts.handle` | — |
| `POST /alerts/{id}/comments` | `alerts.handle` | — |
| `GET /alerts/{id}/events` | `alerts.read` | — |
| `POST /alerts/{id}/resolve` | `alerts.handle` | — |
| `POST /alerts/{id}/silence` | `alerts.handle` | — |
| `POST /alerts/batch/acknowledge` | `alerts.handle` | — |
| `POST /alerts/batch/silence` | `alerts.handle` | — |
| `GET /alerts/overview` | `alerts.read` | — |
| `GET /audit` | `audit.read` | — |
| `GET /cert-center/certificates` | `devices.read` | — |
| `GET /cert-center/certificates/{id}` | `devices.read` | — |
| `GET /cert-center/sites` | `devices.read` | — |
| `POST /commands` | `tasks.execute` | 必填 |
| `GET /device-options` | `devices.read` | — |
| `GET /devices` | `devices.read` | — |
| `GET /devices/{id}` | `devices.read` | — |
| `GET /devices/{id}/alerts` | `alerts.read` | — |
| `GET /devices/{id}/disk` | `devices.read` | — |
| `POST /devices/{id}/disk/collect` | `devices.read` | — |
| `GET /devices/{id}/disk/mounts` | `metrics.read` | — |
| `GET /devices/{id}/disk/mounts/history` | `metrics.read` | — |
| `GET /devices/{id}/docker/containers` | `docker.read` | — |
| `GET /devices/{id}/docker/containers/{containerId}` | `docker.read` | — |
| `POST /devices/{id}/docker/containers/{containerId}/actions` | `docker.manage` | 必填 |
| `GET /devices/{id}/docker/containers/{containerId}/logs` | `docker.read` | — |
| `GET /devices/{id}/docker/daemon-config` | `docker.read` | — |
| `GET /devices/{id}/docker/environment` | `docker.read` | — |
| `GET /devices/{id}/docker/images` | `docker.read` | — |
| `GET /devices/{id}/docker/networks` | `docker.read` | — |
| `GET /devices/{id}/docker/stacks` | `docker.read` | — |
| `POST /devices/{id}/docker/stacks` | `docker.manage` | 必填 |
| `GET /devices/{id}/docker/stacks/{stackId}` | `docker.read` | — |
| `PUT /devices/{id}/docker/stacks/{stackId}` | `docker.manage` | 必填 |
| `POST /devices/{id}/docker/stacks/{stackId}/actions` | `docker.manage` | 必填 |
| `GET /devices/{id}/docker/stacks/{stackId}/revisions/{rev}` | `docker.read` | — |
| `POST /devices/{id}/docker/stacks/{stackId}/rollback` | `docker.manage` | 必填 |
| `GET /devices/{id}/docker/volumes` | `docker.read` | — |
| `POST /devices/{id}/files/bindings` | `files.read` | — |
| `POST /devices/{id}/files/edits/open` | `files.write` | — |
| `POST /devices/{id}/files/edits/stage` | `files.write` | — |
| `PUT /devices/{id}/files/edits/stage/{idStage}/{index}` | `files.write` | — |
| `POST /devices/{id}/files/edits/stage/{idStage}/discard` | `files.write` | — |
| `POST /devices/{id}/files/list` | `files.read` | — |
| `POST /devices/{id}/files/operations` | `files.write` 或 `files.delete` 或 `files.permissions` 或 `files.backup` 或 `files.purge` | 必填 |
| `GET /devices/{id}/files/operations/{operation}` | `files.write` 或 `files.delete` 或 `files.permissions` 或 `files.backup` 或 `files.purge` | — |
| `POST /devices/{id}/files/operations/{operation}/cancel` | `files.write` 或 `files.delete` 或 `files.permissions` 或 `files.backup` 或 `files.purge` | — |
| `POST /devices/{id}/files/operations/prepare` | `files.write` 或 `files.delete` 或 `files.permissions` 或 `files.backup` 或 `files.purge` | — |
| `POST /devices/{id}/files/preview` | `files.preview` | — |
| `GET /devices/{id}/files/roots` | `files.read` | — |
| `POST /devices/{id}/files/stat` | `files.read` | — |
| `POST /devices/{id}/files/storage` | `files.read` | — |
| `POST /devices/{id}/files/transfers` | `files.download` 或 `files.upload` | 仅上传 |
| `GET /devices/{id}/files/transfers/{transfer}` | `files.download` 或 `files.upload` | — |
| `POST /devices/{id}/files/transfers/{transfer}/cancel` | `files.download` 或 `files.upload` | — |
| `PUT /devices/{id}/files/transfers/{transfer}/chunks/{index}` | `files.upload` | — |
| `GET /devices/{id}/files/transfers/{transfer}/chunks/{index}` | `files.download` | — |
| `POST /devices/{id}/files/transfers/{transfer}/commit` | `files.download` 或 `files.upload` | — |
| `POST /devices/{id}/files/trash` | `files.restore` | — |
| `POST /devices/{id}/files/versions` | `files.backup` | — |
| `POST /devices/{id}/files/versions/{record}/preview` | `files.backup` | — |
| `GET /devices/{id}/health-checks` | `devices.read` | — |
| `PUT /devices/{id}/health-checks` | `health.manage` | — |
| `POST /devices/{id}/health-checks/run` | `health.manage` | — |
| `GET /devices/{id}/host-config` | `metrics.read` | — |
| `GET /devices/{id}/metrics` | `metrics.read` | — |
| `POST /devices/{id}/metrics/collect` | `metrics.read` | — |
| `GET /devices/{id}/metrics/disks` | `metrics.read` | — |
| `GET /devices/{id}/metrics/disks/history` | `metrics.read` | — |
| `GET /devices/{id}/metrics/history` | `metrics.read` | — |
| `GET /devices/{id}/metrics/interfaces` | `metrics.read` | — |
| `GET /devices/{id}/metrics/interfaces/history` | `metrics.read` | — |
| `GET /devices/{id}/metrics/interfaces/traffic` | `metrics.read` | — |
| `GET /devices/{id}/metrics/summary` | `metrics.read` | — |
| `GET /devices/{id}/network` | `devices.read` | — |
| `GET /devices/{id}/network-probes` | `devices.read` | — |
| `PUT /devices/{id}/network-probes` | `network.manage` | — |
| `GET /devices/{id}/network-route` | `devices.read` | — |
| `POST /devices/{id}/network/collect` | `network.inspect` | — |
| `GET /devices/{id}/network/connections/peers` | `network.peers` | — |
| `GET /devices/{id}/network/connections/ports` | `network.inspect` | — |
| `GET /devices/{id}/network/connections/processes` | `network.inspect` | — |
| `GET /devices/{id}/network/connections/summary` | `network.inspect` | — |
| `GET /devices/{id}/network/diagnostics` | `network.diagnose` | — |
| `POST /devices/{id}/network/diagnostics` | `network.diagnose` | — |
| `GET /devices/{id}/network/diagnostics/{run}` | `network.diagnose` | — |
| `GET /devices/{id}/network/history` | `network.inspect` | — |
| `GET /devices/{id}/network/interfaces/{index}` | `network.inspect` | — |
| `GET /devices/{id}/network/listeners` | `network.inspect` | — |
| `GET /devices/{id}/network/listeners/{ref}` | `network.inspect` | — |
| `GET /devices/{id}/network/overview` | `network.inspect` | — |
| `GET /devices/{id}/network/routes` | `network.inspect` | — |
| `GET /devices/{id}/processes` | `processes.read` | — |
| `GET /devices/{id}/processes/{ref}` | `processes.read` | — |
| `GET /devices/{id}/processes/{ref}/operations/{task}` | `processes.terminate` | — |
| `POST /devices/{id}/processes/{ref}/prepare` | `processes.terminate` | — |
| `GET /devices/{id}/processes/{ref}/relations` | `processes.read` | — |
| `POST /devices/{id}/processes/{ref}/terminate` | `processes.terminate` | 必填 |
| `POST /devices/{id}/processes/collect` | `processes.read` | — |
| `GET /devices/{id}/processes/summary` | `processes.read` | — |
| `GET /devices/{id}/services` | `services.read` | — |
| `GET /devices/{id}/services/{unit}` | `services.read` | — |
| `POST /devices/{id}/services/{unit}/control` | `services.restart` 或 `services.manage` | 必填 |
| `GET /devices/{id}/services/{unit}/logs` | `logs.read` | — |
| `GET /devices/{id}/services/{unit}/operations` | `services.restart` 或 `services.manage` | — |
| `POST /devices/{id}/services/{unit}/prepare` | `services.restart` 或 `services.manage` | — |
| `GET /devices/{id}/services/{unit}/verifications/{task}` | `services.restart` 或 `services.manage` | — |
| `POST /devices/{id}/services/collect` | `services.read` | — |
| `GET /devices/{id}/services/summary` | `services.read` | — |
| `GET /devices/{id}/system` | `metrics.read` | — |
| `GET /devices/{id}/terminal-commands` | `recordings.read` | — |
| `GET /docker/registries` | `docker.read` | — |
| `GET /docker/stacks` | `docker.read` | — |
| `GET /docker/templates` | `docker.read` | — |
| `GET /docker/templates/{templateId}` | `docker.read` | — |
| `GET /me` | 有效身份 | — |
| `GET /openapi.json` | 有效身份 | — |
| `GET /tasks` | `tasks.read` | — |
| `GET /tasks/{id}` | `tasks.read` | — |
| `POST /tasks/{id}/cancel` | `tasks.execute` | — |
| `GET /tasks/{task_id}/output/{stream}` | `tasks.read` | — |
| `GET /tasks/summary` | `tasks.read` | — |
| `POST /terminal-sessions` | `terminal.connect` | — |
| `GET /terminal-sessions` | `recordings.read` | — |
| `GET /terminal-sessions/{id}` | `recordings.read` | — |
| `POST /terminal-sessions/{id}/close` | `terminal.connect` | — |
| `POST /terminal-sessions/{id}/export` | `recordings.read` | — |
| `GET /terminal-sessions/{id}/recording` | `recordings.read` | — |
