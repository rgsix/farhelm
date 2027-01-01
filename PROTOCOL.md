# Farhelm protocol v1 implementation contract

All HTTPS/WSS; timestamps Unix milliseconds integers. JSON UTF-8, snake_case. All API bodies use v:1 except user login. HTTP headers Bearer auth (never query tokens). WSS JSON envelope: {v:1,type:string,body:object}; maximum 64KiB. Agent identity public_key is raw 32-byte Ed25519 in base64; signatures 64-byte base64. SHA256 lowercase hex.

## Identity
- POST /api/agent/challenge {v:1,purpose:"enroll"|"auth",public_key:string,enrollment_token?:string,device_id?:string} -> {v:1,challenge_id,signing_payload,expires_at}. signing_payload is base64 of exact bytes to sign. Decoded bytes are UTF-8 fields joined by newline with terminal newline: fleet-v1, server_instance, purpose, challenge_id, nonce(base64 32 random bytes), public_key, device_id or empty, SHA256(enrollment_token) or empty, expires_at decimal. Server constructs bytes; Agent checks purpose/key/device/token digest/expiry in returned payload before signing.
- POST /api/agent/enroll {v:1,challenge_id,signature,name} -> {v:1,device_id}. Challenge stores enrollment token binding. Redeemed same enrollment + same key with fresh proof recovers original ID even after token redeemed (until token expiry; afterward key recovery auth supported).
- 同一来源发起 `auth` 挑战时，每 30 秒最多 60 次，仍受挑战、证明各自每分钟 120 次的来源限制。突发超限时 429 可携带 `Retry-After` 秒数以错开重连，最多 270 秒。该提示不保留名额，重试仍需经过原有校验。请求和响应 JSON 不变。
- Agent 建连遇到 429 时优先采用有效的秒数提示并加入不足一秒的随机延迟，缺失或无效时沿用连接退避。限流不会触发重新注册。已连接的 Agent 续期遇到 429 时，若旧凭据剩余超过 5 秒，可在原连接上间隔 2–5 秒重试。此策略不会延长凭据有效期，不影响撤权和断开检查。
- POST /api/agent/auth {v:1,challenge_id,signature} -> {v:1,device_id,access_token,expires_at}. Auth challenge may use public_key without device_id to recover ID after enrollment response loss; registered key is unique. Access token opaque random, server persists hash + device + expiry + scope, default 5 minutes.
- WSS /agent/ws Authorization Bearer device access token. agent.hello {agent_version}; agent.heartbeat {agent_version}. Server expires/ revokes token and closes connection; newest connection owns sends. Heartbeat every 2 seconds dev / configured production.
- 声明 `x-farhelm-terminal-resume` 的 Agent 在收到 `agent.terminal.resume.ready` 后上送 `terminal.resume.list`。服务端校验清单前，设备可以显示 `control_online=true`，Agent 终端尚不可用。清单通过后再按现有路由和能力判断 `terminal_available`。未声明续接能力的 Agent 保留原有行为。
- `agent.hello` 可携带 `capabilities:["terminal.pty.v1"]`；未声明能力的 Agent 不开放终端。Agent 在凭据到期前通过同一身份的 HTTPS 挑战取得新 token，以 `agent.reauth {access_token}` 在原 WSS 上换绑；验证设备一致、scope、有效期和撤销状态。凭据不写日志或 URL。

## API Token 业务授权

`GET /api/v1/openapi.json` 发布 OpenAPI 3.1，Token 仅可访问已登记的方法和路径。签发与编辑校验[权限依赖和路由清单](docs/api-tokens.md#运维权限依赖)，缺项返回 `400 TOKEN_PERMISSION_DEPENDENCY`。每次请求重算 Token 与所属用户的权限和设备范围交集，再检查动作、对象和来源权限。拒绝越权操作返回 403。签发和管理凭据、账号安全、访问控制、设备接入与 sudo、文件及服务策略、升级、证书中心写入与 DNS 服务商、全局私仓与模板写入仅允许网页登录。

已识别的 Token 请求与业务审计通过 `api_token_id` 和所属账号关联。异步服务、进程和文件任务按 task_id 关联提交时的 Token，保留回执来源。确认码和分块操作绑定签发凭据，执行前与释放数据前复核授权。回执、幂等和 UNKNOWN 语义沿用原协议。

## Interactive terminal

- `POST /api/v1/terminal-sessions {v:1,device_id,cols:20..500,rows:5..200}`：用户需拥有 `terminal.connect` 和该设备的普通连接授权。使用 API Token 时同时检查 Token 的权限与设备范围。Agent 设备需在线且声明终端能力，SSH 设备按已保存配置发起连接。返回 `{v:1,session_id,ticket,expires_at}`。票据 30 秒有效、单次使用，服务端绑定平台用户和签发它的登录会话或 API Token。
- 浏览器同源 `WSS /api/v1/terminal/ws`，无 query，检查 Origin；首帧 `terminal.attach {session_id,ticket}`。就绪后接收 `terminal.ready {}`；输入 `terminal.input {data:base64}`，缩放 `terminal.resize {cols,rows}`，退出 `terminal.close {}`；输出 `terminal.output {data:base64}`，关闭 `terminal.closed {reason,audit_complete}`。不记录原始输入。
- 服务端通过 Agent 控制 WSS 发 `terminal.open {session_id,cols,rows}`、`terminal.input {session_id,data}`、`terminal.resize {session_id,cols,rows}`、`terminal.close {session_id}`；Agent 回复 `terminal.opened {session_id}`、`terminal.output {session_id,seq,data}`、`terminal.closed {session_id,reason}`。输出 seq 从 1 连续递增，服务端事务提交录制后才转发并返回 `terminal.ack {session_id,seq}`；Agent 等待 ACK 后读下一块。序列缺口、写盘失败和超限关闭会话，不重放输入。
- `GET /api/v1/terminal-sessions` 返回最多 500 个范围内会话；`GET /api/v1/terminal-sessions/:id/recording?after=0` 返回会话和最多 128 条带 seq/at/kind/data 的事件、next 游标；查看/导出必须有设备查看范围。客户端加载连续事件到会话快照的 `last_seq` 后可导出。`POST /:id/export {v:1,last_seq?:integer}` 在导出审计中记录该快照末尾序号，须在 0 至会话当前序号之间。旧客户端省略 `last_seq` 时记录当前序号。`POST /:id/close {v:1}` 仅管理员或原会话所有者。重启时未结束会话标记 INTERRUPTED；无自动恢复。
- 硬限额及安全边界见 `docs/terminal.md`。消息契约见 `terminal-envelope.schema.json`，按 64 KiB 字节限制处理帧，单块最多 8192 解码字节。

## Task and events
Task object exact fields: {task_id,device_id,actor_id,action:"exec",argv:string[],cwd:string,created_at:integer,expires_at:integer,timeout_ms:integer,max_output_bytes:integer,payload_hash:string}. payload_hash is SHA256 of immutable task fields with canonical key-order JSON excluding payload_hash (RFC8785-compatible only these constrained values). Rust serde_json object sorting / TS recursively sorted keys equivalent. On the authenticated Agent WebSocket, the optional header `X-Farhelm-Script-Timeout: extended-v1` advertises support for workbench execution deadlines over one hour and for `timeout_ms: 0` (no execution deadline). Public command submissions keep their existing timeout range. task.assign body is Task. task.cancel {task_id}. No exec.request shortcut.

Agent task event envelope type task.event body: {event_id,task_id,seq:integer,kind:"accepted"|"started"|"finished",at:integer,payload:object}. event_id UUID. accepted payload {}; started payload {}; finished payload {status:"SUCCEEDED"|"FAILED"|"TIMED_OUT"|"CANCELLED"|"EXPIRED"|"UNKNOWN",exit_code:integer|null,reason:string|null,audit_complete:boolean,stdout:{sha256,size},stderr:{sha256,size},started_at:integer|null,finished_at:integer,cleanup:"process_group"|"unconfirmed"|"not_started"}. For UNKNOWN crash missing artifacts, stdout/stderr may be null and audit_complete=false. Terminal no-execution results may use empty objects or null. Sequential events persist atomically with journal and outbox; seq monotonic from 1; finished after accepted may be seq2 for expired/cancelled before starting. Server event.ack {event_id,task_id,seq} only after transaction and required artifacts. Same ID same bytes re-ACK, different content reject. Each task identity permanently tombstoned. Server task state monotonic, only apply contiguous events.

The server checks `expires_at` against its clock before sending or replaying `task.assign`. It records possible delivery before sending. A task that reaches the deadline before any dispatch attempt becomes `EXPIRED`. If an assignment might have reached the Agent and the server has no acceptance receipt, the server records `UNKNOWN` with `TASK_DISPATCH_UNCONFIRMED`. Authenticated, contiguous receipts and required artifacts can still settle that uncertainty without dispatching the task again. The Agent also checks the deadline on its local execution queue.

If a wall-clock adjustment moves a task's finish time before its start, the Agent stores a finish time at least as large as the start time. For older Agent receipts, the server applies the same lower bound to the reported result while storing the original event for deduplication and re-ACK.

## Output
PUT /api/agent/tasks/:task_id/artifacts/:sha256 Authorization device token, content-type application/octet-stream, raw bytes; task-bound device identity check; max 1 MiB/object, task max_output_bytes governs combined streams; verifies hash, fsync temporary, rename, fsync directory then DB index -> {sha256,size}. Server artifact IDs content hash plus task owner; API GET /api/v1/tasks/:task_id/output/:stream returns raw bytes after user auth only and writes view audit. Metadata GET task includes result references.

## User API
The initial administrator is bootstrapped explicitly with FLEET_ADMIN_USER and FLEET_ADMIN_PASSWORD. Roles are admin (all devices), ops (restricted or all), business (no arbitrary execution) and auditor (read only). The server stores hashes of session tokens. The console can restore a verified session from the current tab.

### Optional two-step verification

`POST /api/v1/login` accepts `{username,password}`. An account without TOTP receives the existing `{access_token,user}` response. Login users, `GET /api/v1/me` and managed user views include boolean `totp_enabled`. Older payloads may omit it. The console recommendation can be dismissed for the current account and tab.

When TOTP is enabled, correct credentials return only `{v:1,mfa_required:true,challenge_token,expires_at}`. No session exists for this attempt until the second factor succeeds. The opaque challenge is bound to the user and authentication revision, held in a bounded process-local map and invalid after five minutes, five failed proofs, successful use or server restart. Password and access changes that revoke sessions also invalidate outstanding challenges.

`POST /api/v1/login/totp` accepts `{v:1,challenge_token,code}` and returns `{access_token,user}` on success. Independent IP, account and global rate limits apply. A code is a six-digit string or an unused recovery code in `XXXX-XXXX` form. HTTP 401 with `INVALID_TOTP_CODE` permits retry while the challenge is valid. On `MFA_CHALLENGE_EXPIRED`, start again with the password. A required password change follows second-factor verification. API tokens retain their existing scope and cannot manage TOTP. The password-only platform SSH gateway rejects TOTP-enabled users. Web terminals remain available after full login.

The following routes require an interactive session, use `Cache-Control: no-store`, enforce rate limits and write audit records. Paths are relative to `/api/v1`.

| Method and path | Request | Success |
| --- | --- | --- |
| GET `/me/totp` | — | `{v:1,enabled,enabled_at,recovery_remaining}` with a nullable activation time |
| POST `/me/totp/setup` | `{v:1,current_password}` | `{v:1,secret,otpauth_uri}` for a disabled account. Replaces a pending setup, valid for ten minutes in the initiating session |
| POST `/me/totp/enable` | `{v:1,code}` with a fresh dynamic code | `{v:1,enabled:true,enabled_at,recovery_codes}` |
| POST `/me/totp/disable` | `{v:1,current_password,code}` with a dynamic or recovery code | `{v:1,enabled:false}` after erasing the credential and codes |
| POST `/me/totp/recovery-codes` | `{v:1,current_password,code}` with a fresh dynamic code | `{v:1,recovery_codes}` replacing the entire old set |
| POST `/users/:id/totp/reset` | Admin only, `{v:1,revision?}` | `{v:1,ok:true}` after clearing enabled TOTP and revoking all target sessions and challenges, including self-reset. Stale revisions return HTTP 409 |

TOTP uses [RFC 6238](https://www.rfc-editor.org/rfc/rfc6238.html) with a 160-bit secret, SHA-1, six digits and 30-second steps. The provisioning URI uses issuer `Farhelm` and unpadded Base32. The server permits one adjacent step on each side and accepts only steps newer than the last accepted step, including activation. Verification and session issuance commit atomically. The credential is encrypted with the existing credentials key and user-bound associated data. Keep that key with secured deployment backups. Each set of eight recovery codes is shown only at issuance. Only salted keyed hashes are stored. Audit events include `user.login_mfa_required`, `user.login`, `user.login_failed`, `user.totp_status`, `user.totp_setup`, `user.totp_enabled`, `user.totp_disabled`, `user.totp_recovery_rotated`, `user.totp_reset` and `user.totp_failed`. Successful verification may record method `totp` or `recovery_code`. Audits exclude credentials, codes and challenge tokens.

### 控制台更新

以下三个接口仅限管理员，均不向 API Token 开放。所有时间均为 Unix 毫秒整数。响应遵循 [system-upgrade-response](contracts/v1/system-upgrade-response.schema.json) 及同目录的 `system-upgrade-*` 契约。

- `GET /api/v1/system/upgrade` 返回 `{v:1,current_version,deployment_mode,web_upgrade_enabled,latest_release,job,watcher_stale}`。版本来自 Server 包，部署类型为 `native-systemd` 或 `other`。仅在显式启用且数据目录可写时允许提交。查询仅读取缓存和最近一次状态，未检查或无正式版时 `latest_release=null`，状态文件缺失或损坏时 `job=null`。排队超过 45 秒仍未接单时 `watcher_stale=true`。
- `POST /api/v1/system/upgrade/check` 接收 `{v:1}`，实时检查 GitHub `rgsix/farhelm` 的 Latest Release，返回 `{v:1,current_version,latest_release,no_release}`。正式版包含 `tag, version, name, published_at, html_url, notes, checked_at, update_available`，其中 `notes` 最多 8192 字符，按纯文本展示。404、草稿、预发布或非正式标签返回 200、`latest_release=null` 和 `no_release=true`。上游错误或 10 秒超时返回 502 `RELEASE_CHECK_FAILED`。
- `POST /api/v1/system/upgrade` 接收 `{v:1,target_tag,password,totp_code?}`，返回 200 和 `{v:1,job}`。仅接受交互登录，必须验证当前密码。已启用 2FA 时还需从未使用过的六位 TOTP，与登录共用防重放记录，不接受恢复码。目标必须是严格高于本机版本的最新正式版 `vX.Y.Z`，各段为无前导零的十进制整数。缓存缺失或超过 10 分钟时重新检查。每名管理员每分钟最多检查 6 次、提交 5 次，超限返回 429 `RATE_LIMIT`。

密码错误返回 401 `INVALID_CREDENTIALS`，缺少验证码返回 400 `TOTP_CODE_REQUIRED`，错误或重放返回 401 `INVALID_TOTP_CODE`。非法标签返回 400 `INVALID_UPGRADE_TARGET`。409 包括 `WEB_UPGRADE_DISABLED`、`UPGRADE_ALREADY_IN_PROGRESS`、`UPGRADE_NOT_NEWER` 和 `UPGRADE_TARGET_MISMATCH`。二次验证失败记录 `system.upgrade_denied` 和 `reason`。提交前持久化 `system.upgrade_requested` 与 `request_id, from_version, target_tag`，不记录密码、验证码或令牌。审计写入失败返回 503 `AUDIT_STORAGE_FAILURE`，无法发布文件返回 503 `UPGRADE_STORAGE_FAILURE`。

提交成功表示已排队。在数据目录的 `web-upgrade/` 内先原子写入 `status.json`，再发布 [request.json](contracts/v1/system-upgrade-trigger.schema.json)，只含 `request_id,target_tag,requested_at,requested_by`。触发器先消费文件，再独立核验开关、时效、版本和官方发布信息。排队超过 5 分钟可重新提交。执行中的状态超过 2 小时无更新可重试，实际执行仍受系统安装锁保护。

任务含 `v, request_id, state, from_version, target_tag, target_version, to_version, backup_dir, error, requested_at, updated_at, finished_at`。正常顺序为 `queued → validating → downloading → building → backing_up → restarting → succeeded`。任一阶段失败为 `failed`，新版启动失败且旧版和数据恢复健康为 `rolled_back`。仅成功时 `to_version` 非空，仅终态有 `finished_at`。备份完成后 `backup_dir` 为目录名。受损请求的失败状态允许无法识别的版本和标签为空。短暂停服期间客户端应恢复轮询并核对请求 ID。

### Devices and tasks

GET /api/v1/me -> user. GET /api/v1/devices -> {devices:[{id,name,control_online,private_data_reachable:null,business_healthy:boolean|null,health_configuration?:"unconfigured"|"disabled"|"enabled",last_seen,revoked_at,agent_version}]}. Business health is aggregated only from fresh enabled Agent-local probes; offline, expired, unsupported and unconfigured states remain null. The optional Agent configuration status distinguishes an empty list from all checks disabled and from enabled checks without a fresh result.
POST /api/v1/enrollment-tokens {name?,ttl_seconds?:integer} -> {enrollment_token,expires_at} admin only; POST /api/v1/devices/:id/revoke -> {ok:true} admin.
Admin-only Agent installer APIs: `GET /api/v1/agent-install/options` returns the centrally configured HTTPS origin and available Linux architectures; `POST /api/v1/agent-installations` accepts `agent-install-request.schema.json` and returns a one-time command (`agent-install-response.schema.json`); `GET /api/v1/agent-installations/:id` returns `agent-install-status.schema.json`. Download endpoints `/api/agent/install.sh` and `/api/agent/packages/:machine` require an unexpired, unredeemed installation enrollment credential in Authorization; `/api/agent/install-status` remains readable with that credential until expiry. The server uses the persisted platform server URL and rejects per-install server_url overrides; the response includes the actual `server_url` used. Admin-only `GET /api/v1/settings` returns `system-settings-response.schema.json`; `PUT /api/v1/settings` accepts `system-settings-update.schema.json`, validates the HTTPS origin, checks the supplied revision (409 on conflict), and atomically persists the setting with a `settings.updated` audit record. Saved settings take effect immediately and survive restarts. FLEET_PUBLIC_URL is only the fallback before the first save. Previously generated commands retain their pinned URL and script/package hashes; capable existing Agents receive a versioned address update over their current authenticated control channel. Tokens remain hash-only in storage; generated commands pin script/package SHA-256 and carry explicit private CA trust when configured. Existing Ed25519 enrollment/authentication is unchanged. See [Agent installation](docs/agent-installation.md).
POST /api/v1/commands Idempotency-Key header {device_id,argv,cwd,timeout_ms,max_output_bytes,ttl_seconds} -> {task_id,status}; key bound actor + normalized request hash, conflicts 409. Server supplies actor, expiry, hash. GET /api/v1/tasks -> {tasks:[...]}; GET /api/v1/tasks/:id -> task detail with result; POST /api/v1/tasks/:id/cancel -> {ok:true,status}. GET /api/v1/audit -> {audit:[...]} role/scope filtered.

## Agent-local business health

`GET /api/v1/devices/:id/health-checks` returns `device-health-response`; `PUT` accepts `health-config` (v, expected revision, at most 8 checks). Admin and scoped ops can mutate; all scoped users can read. Revision conflicts return 409. `POST .../health-checks/run` accepts `health-run-request`. Offline configs persist and dispatch at the next capable connection.

Agents advertise `health.probes.v1`. Server sends `health.config {revision,checks}` on hello and config changes, and `health.run {revision}` on authorized manual requests. Agent sends `health.result {revision,check_id,seq,healthy:boolean|null,reason,duration_ms}`. Only current-revision, enabled-check reports on the current authenticated connection count; duplicate/out-of-order sequence numbers are ignored. Results expire after max(15s, 2*interval+timeout), and a new connection requires new results. Consecutive failure thresholds, aggregate semantics and probe bounds are described in [health checks](docs/health-checks.md). These metrics do not claim private-network reachability or endpoint tamper resistance.

## Host telemetry (v0.3)

The Agent offers `x-farhelm-host-metrics: v1` on the authenticated control WebSocket only. No change to the bounded 16-element v1 hello array. A supporting server sends `agent.metrics.start {}` after hello and the existing address handshake. Without both signals neither peer sends telemetry. Superseding the socket resets negotiation, sequence and counter baselines. Duplicate start is harmless.

`agent.metrics.sample {seq,system,metrics}` is a complete observation on this connection, not a task event. See [agent-metrics-envelope](contracts/v1/agent-metrics-envelope.schema.json). Sequence starts at 1 and increases per connection. Ignore duplicate or reordered samples. No ACK, journal, catch-up or task slots. Collect immediately, then after one second for the first rates, then every 15 seconds. The Agent anchors normal reads to their scheduled deadlines. When a read finishes at least one second late, it waits a fresh interval without replaying missed ticks. Missing samples do not imply zero. Failure to read Linux metrics leaves the last sample to expire.

Linux values reflect what the Agent can see in its current namespaces. Load averages are ordered 1, 5 and 15 minutes. CPU percent uses aggregate tick differences (excluding idle and iowait from busy and avoiding guest double counting). RX/TX bytes per second sum non-loopback interfaces over monotonic elapsed time, not billable traffic. First samples, counter resets and interface changes give null for unavailable rates. Memory uses MemAvailable if present. No process arguments, credentials, file contents or MAC addresses are transmitted by this feature.

HTTP resources require both `devices.read` and `metrics.read` for the device. `GET /api/v1/devices` and `GET /api/v1/devices/:id` include `host` only for authorized, non-revoked devices. `GET /api/v1/devices/:id/system` and `GET /api/v1/devices/:id/metrics` return the indicated field and the same `source`, `status` and `checked_at` (server receipt time in milliseconds). None of these GETs starts a sample. A current Agent sample expires after 45 seconds. Offline, unsupported, waiting and stale states have null payloads. Invalid frames cannot advance the sequence. Samples are limited to 8 KiB, accepting at most one per 500 ms per connection.

`POST /api/v1/devices/:id/metrics/collect {v:1}` is a fixed, read-only Linux SSH observation for pure SSH devices only. It returns `{v,device_id,host}`. The on-demand snapshot expires after 5 minutes and is bound to the configured SSH and route revisions. Concurrent readers share the same collection. There is no automatic route from Agent telemetry to SSH. See [v0.3 resource monitoring](docs/host-metrics.md).

## Resource history (v0.3.1)

The server archives accepted samples from the active, authorized Agent connection at server receipt time. No new ACK or replay is required. A bounded queue feeds a separate SQLite worker. `metric_storage` is visible only with resource access. A degraded store may have gaps, including uncommitted samples after an abrupt restart. Core task and terminal audit storage is independent.

Under `/api/v1/devices/:id`, GET `metrics/history`, `metrics/summary`, `metrics/disks/history`, `metrics/interfaces/history`, `metrics/interfaces/traffic` and `disk/mounts/history` require current devices.read, metrics.read and scope, including when returning an asynchronous result. Existing retained data is visible to newly authorized readers. Pass an object ID in the query parameter `id` for non-host series, optional comma-separated `metrics`, and either `range=15m|1h|24h|7d` or Unix millisecond `from` and `to` (exclusive). Optional step is in seconds. Raw rolling slots last one hour. Host minute and device five-minute aggregates last seven days. Sparse mount observations preserve actual timestamps. Summaries omit points. Missing points are unknown. Stats use observed intervals, preserve sample peaks and report valid duration. See [metric-history](contracts/v1/metric-history.schema.json).

## Block device and interface details

With both `x-farhelm-host-metrics: v1` and `x-farhelm-resource-details: v1`, the server sends `agent.resources.start {}` before the independent base start. Only then may an Agent follow each accepted host reading with one [agent.resources.sample](contracts/v1/agent-resource-envelope.schema.json), matching its sequence within five seconds. The detail frame is capped at 49152 UTF-8 bytes, 16 whole block devices and 32 non-loopback interfaces. A boot fingerprint and monotonic uptime in milliseconds identify resets. Counters are unsigned decimal strings in kernel order as follows.

| Array | Counter order |
| --- | --- |
| Block | Reads completed, sectors read, read ms, writes completed, sectors written, write ms, busy ms |
| Interface | RX bytes, TX bytes, RX packets, TX packets, RX errors, TX errors, RX dropped, TX dropped |

Disk sectors represent 512 bytes. First observations, changed identities, discontinuous sequences, gaps over 30 seconds and regressing counters have no rates. Only whole devices without underlying block slaves contribute to known complete host totals. The platform stores effective byte differences separately from rates. Interface error and drop series count changes per sample. Current totals remain decimal strings.

Under `/api/v1/devices/:id`, GET `metrics/disks` and `metrics/interfaces` require the same scope as history. Each result includes current items and retained IDs absent from the snapshot. Absence only indicates removal when the collection is current and complete. The SSH snapshot uses two read-only samples within a single manual request and never feeds continuous history.

## Device disk usage

With the optional WebSocket upgrade header `x-farhelm-mounts: v1`, a platform can add `include_mounts:true` to a disk request. Success may contain a `mounts` string, UTF-8 up to 24576 bytes from the [fixed inventory](lib/mount-snapshot.sh). Only local filesystem names, paths, read-only flags, device numbers, capacities and inode counts are sent. An incomplete report is marked truncated. `GET /api/v1/devices/:id/disk/mounts` requires the same permissions as resource history. Only authorized lists carry the highest local `mount_risk` at 85% or above. A short schedule (0.25 or 0.5 hours) requires a connected capable Agent and never triggers scheduled SSH fallback.

Agents advertise `disk.usage.v1`. Server sends `agent.disk.request {request_id}`; Agent replies `agent.disk.result {request_id,usage,error}`. `usage` is either null or `{total_bytes,used_bytes,available_bytes,filesystem_count}`; success has null error, failure has null usage. Only the pending request on the current authenticated device connection can supply a result. See `agent-disk-envelope.schema.json`.

`GET /api/v1/devices/:id/disk` reads the persisted snapshot without collecting. `POST .../disk/collect {v:1}` joins an existing collection or reuses the shared 5-minute cache (failure cooldown 1 minute), with at most 4 device collections globally. Admin-only `PUT .../disk/settings {v:1,revision,interval_hours}` accepts 24 (default), 12, 8, 2 or 1 hours. Scheduled collection is driven by the server; Agent has no independent disk timer. SSH fallback uses the fixed read-only command and pinned connection configuration. See [disk usage](docs/device-disks.md).

## Config
Server env FLEET_HOST (127.0.0.1), FLEET_PORT(8443), FLEET_DATA_DIR, FLEET_TLS_CERT, FLEET_TLS_KEY, FLEET_ADMIN_USER/PASSWORD. Optional FLEET_TEST_MODE=1 permits narrowly scoped fault injection only loopback. Export buildServer(config) app/store/close helpers for tests.
Agent env FLEET_SERVER_URL=https://localhost:8443, FLEET_CA_CERT=path (custom trusted CA, never skip verify), FLEET_STATE_DIR, FLEET_ENROLLMENT_TOKEN, FLEET_DEVICE_NAME, FLEET_EXECUTION_BACKEND=same-uid|disabled. Default same-uid per explicit user choice; account is configured by user, agent refuses root. No identity isolation is claimed; arbitrary commands can access same-UID Agent secrets/state. No production privilege creation. FLEET_HEARTBEAT_MS optional, FLEET_TEST_FAULT optional, only with FLEET_TEST_MODE=1, crash point.

## SSH gateway

- For accounts without two-step verification, the optional SSH TCP listener authenticates `platform-user:device-id` (or unique device name) with the platform password, then bridges a PTY to an Agent or a configured target SSH server. A bare `platform-user` opens a numbered, scoped device menu with Agent online/unsupported status or SSH on-demand status, 25-row pagination, refresh and quit. Selection is bound to the displayed device ID; current session/role/scope/revocation is rechecked before opening. The menu expires after five minutes and is excluded from target PTY recording. Each SSH connection owns one shell and a server-only expiring user session. Roles/scope/device revocation are rechecked before opening and during input/output/ticks. Unsupported exec, subsystem and forwarding requests reject.
- `GET /api/v1/ssh` requires a platform login and returns `{v:1,enabled,host,port,fingerprint}` (`ssh-info-response.schema.json`). `host:null` means use the console hostname; disabled uses null host/port/fingerprint. The fingerprint is the persistent gateway Ed25519 host key's SHA256 fingerprint. No credentials or private key are returned.
- Terminal list/recording session metadata adds `transport:"web"|"ssh"`; historical rows default to web. Recorded terminal events and Agent contracts are unchanged. SSH shares create/input/output/recording limits and close/replay/export HTTP APIs. Operational limits and compatibility: `docs/ssh-gateway.md`.

## Device connections

- Device views include `connection_kind:"agent"|"ssh"`, `terminal_available:boolean`; SSH views also include `ssh_status:"unknown"|"connected"|"failed"` and `ssh_checked_at:number|null`, reflecting the last check only. SSH `control_online` remains false. Existing devices migrate to Agent. Terminal metadata includes `backend:"agent"|"ssh"` independently of the client `transport`; historical backends default to Agent.
- Admin-only `POST /api/v1/ssh-devices {v:1,name,ssh:{host,port,username,fingerprint},private_key,passphrase?}` creates inventory without Agent enrollment. `GET /api/v1/devices/:id/connection` returns `device-connection-response`; credentials never appear, only presence flags. `PUT` uses `{v:1,revision,ssh?,private_key?,passphrase?,sudo_password?}` with an optimistic revision. SSH devices accept SSH fields; Agent devices accept only optional sudo_password. Omitted credentials retain existing values, null clears a password/passphrase; replacing a private key resets its previous passphrase. Active terminals block changes.
- Admin-only `POST /api/v1/ssh/host-key {v:1,host,port}` returns `{v:1,fingerprint}` and stops before authentication. The admin must verify the scanned identity separately. `POST /api/v1/devices/:id/connection/test {v:1,revision}` verifies saved SSH host identity and public-key authentication without a Shell, returning the redacted connection view plus `ok:boolean`. Network checks have a 10-second maximum and at most eight concurrent requests, rate-limited per admin. Pin mismatches fail before submitting credentials.
- All credentials use AES-256-GCM with per-save nonce and device-bound AAD, protected by persistent `credentials.key`. Agent sudo password is storage-only in this version: no reveal or use endpoint and no injection into PTY input. Audit actions `connection.configured {revision,kind}`, `connection.tested {revision}`, `connection.host_key_scanned {}` omit all credentials. SSH device task and health-check APIs reject with `AGENT_REQUIRED_FOR_TASKS` / `AGENT_REQUIRED_FOR_HEALTH_CHECKS`.

## Agent address synchronization

Agents advertise `agent.address.v1` and include their current HTTPS origin in `agent.hello.server_url`. The server replies with `agent.address.ready` (bound server instance) before normal dispatch. `agent.address.update` carries a request UUID, configuration revision and HTTPS origin; `agent.address.result` reports `saved`, `applied` or `failed` with bounded reason codes. See `agent-address-envelope.schema.json`. Older Agents are not sent this protocol.

The Agent probes the new origin using existing CA trust and identity/instance binding, then opens authenticated `/agent/address-probe` WSS, which never replaces the live control connection. Probes run asynchronously with a 30-second deadline. Successful candidates persist in the private journal before acknowledgement. Active PTYs drain before reconnecting; candidate authentication/WSS failure rolls back to the previous durable address. Only a successful control handshake and durable commit yield `applied`; pending and failed receipts survive restarts. Address state is separate from immutable identity metadata and overrides startup environment. Existing CA trust is not remotely changed.

Admin-only `GET /api/v1/settings/agent-sync` and `POST /api/v1/settings/agent-sync` expose `agent-address-sync-response.schema.json`; retries require `agent-address-sync-request.schema.json` with current revision. Settings save atomically queues all non-revoked Agent devices; offline devices receive the latest target after reconnecting to the old endpoint. Results are matched against device, revision and request ID; old replies cannot overwrite newer intent. `settings.agent_sync` and `settings.sync_requested` events audit completion/failure and retry requests. Keep the old endpoint available until migration completes.

## Agent 批量升级扩展

`agent.hello` 可增加 `runtime: {arch, sha256}`，仅经守护进程启动的 Agent 宣告 `agent.upgrade.v1`。平台通过已认证 WSS 下发 `agent.upgrade`：`{upgrade_id, arch, sha256, size, version}`。Agent 回报 `agent.upgrade.result`：`{upgrade_id, status, reason}`，状态为 `DOWNLOADING | WAITING_IDLE | RESTARTING | SUCCEEDED | FAILED`；失败以外 reason 为 null。包从同一平台的设备鉴权接口下载，不能指定外部 URL。

批次 POST 使用请求 UUID 幂等，设备最多一个未终结任务。平台的 `QUEUED` 和 `UNKNOWN` 是调度/待核实状态；超时不会伪造终结结果。成功回执必须与当前已认证连接报告的二进制哈希一致。每次连接重放最新持久回执；终结结果不会被迟到消息改写。状态、版本选择与回退标记在 Agent journal 同一事务内保存。守护进程仅在空闲切换意图持久保存后启动试运行，成功连接后确认，否则回退。所有字段与限制见 `contracts/v1/agent-upgrade-*.schema.json` 和 `agent-upgrades-response.schema.json`。

## Agent 安装包版本库扩展

管理员 `PUT /api/v1/agent-releases/:sha256` 以 `application/octet-stream` 上传二进制，并在 `X-Agent-Manifest` 头提供 `{arch,version,sha256,size,upgrade_protocol:1}`。在读取请求体前校验管理员身份和清单；最大 64 MiB，最多同时两个上传。平台仅检查文件，不执行上传程序。Agent 的运行时检查和回退协议不变。文件按摘要固定，版本与架构唯一；同一包重试幂等，不允许覆盖另一构建。

管理员 `GET /api/v1/agent-releases` 返回 `{v:1,releases,sync}`（`agent-releases-response.schema.json`）。每个版本的 `source` 为 `upload`、`directory` 或 `sync`。管理员 `GET /api/v1/agent-install/options` 和别名 `GET /api/v1/agent-install/availability` 均返回 `agent-install-options.schema.json`。上述三个 GET 在缺少任一架构时可提前触发后台检查，直接返回本地快照，遵守正在执行的检查和冷却期。

交互式管理员可用 `POST /api/v1/agent-releases/sync` 提交 `{v:1}`（`agent-release-sync-request.schema.json`），不接受 API Token、仓库、地址或版本参数。成功响应与版本列表相同。触发后立即返回，可轮询列表查看进度。已在同步、开关关闭或上游限流期内只返回当前状态。手动请求可提前重试普通失败，实际启动次数全局每分钟最多 3 次，超出返回 HTTP 429 `RATE_LIMIT`。

`sync.enabled` 表示是否允许联网，`state` 为 `idle | syncing | up_to_date | error`。时间均为 Unix 毫秒，尚无值时为 `null`。`last_checked_at` 是上次检查结束时间，`last_synced_at` 是上次成功入库新包的时间，`retry_after` 是出错后下次自动重试的绝对时间。`latest_remote_version` 为最近一次确认的正式版本号（无 `v` 前缀）或 `null`。状态仅保存在当前进程。`last_error` 只返回 `null` 或以下错误码。

| 错误码 | 含义 |
| --- | --- |
| `AGENT_SYNC_FAILED` | 网络、超时、格式、大小限制、ELF 校验或存储失败 |
| `AGENT_SYNC_RATE_LIMITED` | 上游返回 403 或 429 |
| `AGENT_SYNC_ASSET_MISSING` | 发布文件不存在或名称不唯一 |
| `AGENT_SYNC_CHECKSUM_MISMATCH` | 校验和、清单身份或二进制内容不一致 |
| `AGENT_SYNC_UNTRUSTED_REDIRECT` | 下载地址或跳转不受信任，或超过三次跳转 |

同步只读取 `rgsix/farhelm` 最新非草稿、非预发布的 `vX.Y.Z`。按架构跳过已有同版本或更高版本的包，包括已停用包和不同摘要的本地构建。校验 `SHA256SUMS`（含清单摘要时也必须匹配）、严格 JSON 清单和实际二进制后，逐包持久化并写入 `agent.release_synced` 审计，详情仅含 `{arch,version,sha256,size}`。自动检查的 `actor_id` 为 `null`，手动触发时为管理员 ID。单架构失败时保留已入库的包，列表可能同时包含新版本和 `error` 状态。同步不会创建升级任务、向设备下发消息或重启 Agent。

`POST /api/v1/agent-releases/:sha256` 用 `{v:1,enabled:boolean}` 设置可用状态。升级快照可包含同架构的多个可用版本，前端用所选版本的 SHA-256 提交原批量升级请求。停用禁止创建新的引用，不改变旧批次或未过期安装命令。新安装按架构选最高可用版本并固定摘要。相关闭合结构见 `agent-release-manifest`、`agent-release-response` 和 `agent-release-availability` 契约。

## On-demand Linux process snapshots (v0.3.2)

The current authenticated control socket may offer `X-Farhelm-Processes: v1`. Only a supporting server initiates a read using [agent.processes.query](contracts/v1/process-query.schema.json). The Agent answers [agent.processes.result](contracts/v1/process-result.schema.json) with the same request UUID on that socket. No task, ACK, durable inventory, automatic subscription or reconnect replay. Discard late replies. Bound outstanding queries, processing time, process count (8192), page size (20/50/100), direct children (64) and frame size (64 KiB). Partial results describe only visible rows. An expired snapshot requires a new list query.

A null snapshot selects a recent shared sample. Warm up with a second read after one second. Explicit snapshot IDs pin pagination and relations for up to 60 s (four samples). Target is an opaque connection-bound instance reference, never a PID. Sort all matching rows before slicing, missing CPU last. CPU is the process tick delta over elapsed monotonic time with 100% per logical CPU. RSS and virtual size are bytes. No process arguments, environment or executable paths cross the wire. Service names are cgroup hints. Blocked rows are never action authorization.

The public [process page](contracts/v1/device-processes.schema.json) is served at GET /api/v1/devices/:id/processes, /summary (counts only), /:ref and /:ref/relations. Query names q, user, service, state, sort, desc, limit, offset and snapshot are optional. A detail accepts only snapshot. Authorized callers may also filter operable=true with termination rights. Require devices.read, processes.read and current scope before and after reads. Read grants alone cannot send signals. Only explicit POST /api/v1/devices/:id/processes/collect with [v=1](contracts/v1/process-collect.schema.json) opens a pure SSH connection for a fixed read-only snapshot. SSH results expire after five minutes or when the connection or route revision changes.

## Controlled process signals (v0.3.2)

Only an execution-enabled non-root Linux Agent with usable process descriptors offers `X-Farhelm-Process-Signal: v1` alongside process inspection. An authorized caller requests a [prepare](contracts/v1/process-prepare.schema.json) through the server. The Agent [replies](contracts/v1/process-prepared.schema.json) after opening a pidfd and matching the connection-bound reference, PID, start ticks, UID, namespace and protection rules. The pin is bound to task, actor, signal and target for at most 15 s. A matching descriptor and executable identity are rechecked at use. No numeric PID fallback or process group cleanup. Newer Agents do not initiate these exchanges with legacy platforms.

For a confirmed action, task.assign carries the [process.signal variant](contracts/v1/process-signal.schema.json) instead of the exec fields. The same canonical immutable payload hash and permanent task ID deduplication apply. No cwd, argv, output upload or task.cancel. Delivery is limited to the original live connection and the approval deadline. The Agent commits intent, accepted and started before attempting any signal. It verifies the original pidfd for up to five seconds independently of control socket lifetime. The [finished payload](contracts/v1/process-outcome.schema.json) reports exited (SUCCEEDED), running or not_sent (FAILED), or unknown (UNKNOWN, incomplete audit). Only a completed TERM still running permits preparing a separate Kill for the same instance within five minutes. No automatic escalation. Unresolved signal intents recover as UNKNOWN without sending again. task.event and durable event.ack ordering remain unchanged.

Confirmation is scoped to the same login or API token and current device connection. POST /api/v1/devices/:id/processes/:ref/prepare accepts v:1 and signal Term or Kill (Kill also needs previous, the task UUID with confirmed running outcome). The response supplies a one-use confirmation, task_id, verified row and remaining_ms. POST .../:ref/terminate requires Idempotency-Key and v:1, signal, confirmation, reason (1–240 characters), plus numeric confirm_pid for Kill. This user may query GET .../:ref/operations/:task for status and outcome even after disconnection. Require devices.read, processes.read, processes.terminate, current device scope and, for Kill, processes.force_terminate. The same requirements apply to API tokens. Server-side disposition and audit commit together before delivery. Keep one pending operation per device. Without a definitive receipt by expiry plus eight seconds, report UNKNOWN and accept late matching original receipts. Never re-dispatch a process operation from the general task queue.

## System services (v0.3.3)

An authenticated control socket offering `X-Farhelm-Services: v1` accepts [agent.services.query](contracts/v1/service-query.schema.json) and replies with [agent.services.result](contracts/v1/service-result.schema.json). Match request_id only on that socket. No periodic subscription, task or replay. Missing capability means upgrade required. SYSTEMD_UNAVAILABLE is distinct from an empty list. Inventory begins with null snapshot and offset zero. Continue with the returned UUID and cumulative row count. Expiry requires restarting from zero. At most 4096 services, 120 rows per frame and 64 KiB serialized per message. Service data is untrusted. Only the documented properties may cross the connection. Time fields use epoch milliseconds, CPU usec is cumulative, memory is in bytes and missing counters are null. Resolve exact system .service names. A process cgroup, alias, displayed action or unit name never grants permission.

An additional `X-Farhelm-Service-Logs: v1` permits kind `logs`. Use exact service names, epoch milliseconds (at most 24 hours), optional current boot or exact invocation, and numeric priority 0 through the requested upper bound. Initial reads go backward. Subsequent requests include the boundary cursor, which the reader must see and skip before returning adjacent records in chronological order. On rotation or mismatch report SERVICE_CURSOR_EXPIRED. Limit 100 records and 32 KiB per page, 4096 bytes per text field. Journal cursors stay in memory on this connection. HTTP clients receive opaque IDs bound to the original caller, unit, grant revision, direction and range. Never persist journal text or search terms in the control plane.

### Service operation and recheck

Every request requires device scope, `devices.read` and `services.read`. Interactive administrators may request all four control verbs. For other interactive users, `services.manage` enables start, stop, restart and reload. `services.restart` enables restart and reload. If any service rule on this device matches the account, a current role or group, intersect those role permissions with the union of matching grants for the requested unit. Units without a matching grant then have no control verbs. Removing the last matching rule restores the role default. API tokens require the corresponding explicit control permission and follow matching grants even for administrator owners. POST /:unit/prepare then /:unit/control with Idempotency-Key. GET /:unit/verifications/:task checks the operation permission. GET /:unit/operations additionally requires tasks.read. Log access still requires `logs.read` and an explicit logs grant on that unit.

Under `/api/v1/devices/:id/services`, administrators can use `GET/PUT /:unit/authorizations` or submit `PUT /settings` with `{v:1,unit,revision,grants}`. A grant has `kind` (user, group or role), `id` and `actions`. The UI uses inventory `operable` and detail `actions`. Detail, preflight and dispatch intersect the current policy with Agent capability, upgrade state and host eligibility. SSH inventory remains read-only.

Offer `X-Farhelm-Service-Control: v1` separately when same-UID execution is enabled. A prepare query binds a server-generated task UUID, actor, canonical unit, operation and revision to the current socket for at most 30 seconds. Only a corresponding [service.control](contracts/v1/service-control.schema.json) in task.assign may consume it. Its payload hash uses the same canonical format as exec. Persist intent and ordered accepted/started receipts before the host call. Started denotes a durable attempt. Use fixed arguments, never accept shell text, and never enqueue or automatically repeat external effects. Recheck the pin, unit, state and host policy before acting. A start, stop, try-restart or reload has a [separate result](contracts/v1/service-outcome.schema.json) with operation disposition, observed active/sub state and verification flag. Use the task outbox and durable ACK. Recovery of an unfinished intent yields UNKNOWN. The platform only retries delivery to the original authorized connection until acceptance or expiry. Late ordered receipts can resolve expired_unconfirmed.

`X-Farhelm-Service-Verify: v1` negotiates targeted probes. Only send verify after the operation and a warm-up. Include task_id, fresh run_id, existing health configuration revision and ordered enabled IDs. Use the configured probe workers and limits. No URLs or new commands are accepted. Return raw outcomes in the same order under the identical request, run, task and revision. Do not consume, change or substitute periodic health results. Recheck the current connection, state and bindings before publishing. Job outcome, observed service state and application checks remain independent.

## v0.3.4 scoped files

A Linux Agent advertising `X-Farhelm-Files: v1` on its authenticated handshake accepts `agent.files.query` and answers `agent.files.result` only on that connection. See file-query and file-result contracts. Correlate by a fresh request_id. The 64 KiB frame limit includes metadata. No file bytes, commands, user URLs or additional capability entries are sent over the control channel. A probe checks a root and returns its device/inode anchor. Later root operations carry the pinned anchor and relative path. Listing uses a directory version with offset, a maximum of 50 entries and a partial flag. Entries include numeric uid and gid, with optional user_name and group_name from local account files. Use stat before preview or download.

For each data block the Agent requests `GET /api/agent/files/:request_id` (upload to host) or sends `PUT` there (preview and download from host), using device Bearer authentication on HTTPS. Exactly one exchange is permitted per pending request, for the bound connection, device and direction, at most 1 MiB of application/octet-stream. The platform and Agent compare block size and digest. File I/O and HTTPS run outside the heartbeat loop. An upload or download starts with a transfer UUID. The next block index advances only after confirmation. Retrying the last acknowledged block reuses the result and requires identical upload bytes. Transfer state has a 60-second idle lease. No detached URL keys or cross-session resumption.

The additional upgrade header `X-Farhelm-File-Root: v1` enables a built-in filesystem root on that connection without using a hello capability slot. The first authorized `GET /api/v1/devices/:id/files/roots`, or a certificate request needing the default, probes `{kind:"probe",root:"/",path:""}`. Concurrent requests share the probe. The server persists its anchor and mount once per device under the name 服务器根目录. The probe reports free bytes and whether the Agent can create an anonymous file in the root itself. A false `writable` on `/` still permits registration. The non-root Agent checks the actual parent on each write. Custom upload roots still require a writable probe. Connections without the header neither initialize nor serve the built-in root.

[GET roots](contracts/v1/file-roots.schema.json) and GET settings include `builtin` on each root. Only `/` has `builtin:true`. It is immutable through PUT settings and is independent of the 64 non-overlapping custom roots. Use the returned UUID and revision, with empty `path` for the root and relative paths for children. The built-in root enables read, preview, download, upload, write, delete, permissions, backup, restore and purge. A new Agent with execution disabled only exposes read, preview and download.

Device scope, `devices.read` and `files.read` are prerequisites. Interactive administrators get every action enabled on each registered root. Other interactive users with no matching file grant on the device receive their role's `files.*` actions on the built-in root only. Any matching user, role or group grant on this device replaces that default. Only explicitly granted roots remain visible and actions are intersected with root and role permissions. Removing the last match restores the default. API tokens use the same built-in root fallback and grant restrictions, including for administrator owners. Every action also requires the corresponding current token permission. Recheck visibility and permissions on direct requests and before releasing bytes or publishing changes.

The Agent checks configured names and resolved prefixes, including missing leaves, for the vault, stacks directory, Agent state, `/proc`, `/sys`, `/dev`, `/run`, `/etc/farhelm-agent`, `/var/lib/farhelm-agent`, `/etc/ssh`, `/etc/ssl/private` and `/etc/sudoers.d`. Omit protected entries from listings and reject direct access with `FILE_PROTECTED`. Ancestors can be opened for browsing. A structural change, recursive copy or backup cannot target the root or an ancestor of a protected tree on either side. File access retains descriptor-relative openat2 confinement, no symlink traversal, no crossing mounts below the selected root, single-link regular files, sensitive component filtering and private-key content checks.

Under `/api/v1/devices/:id/files`, GET roots and POST list, stat and preview are published read operations. With files.preview, callers can read bounded UTF-8 or request image mode for verified raster bytes. Settings GET/PUT requires admin, favorites GET/PUT is personal. The returned root actions gate preview, download and upload separately. HTTPS is required for content. Transfer creation POST transfers carries root_id, path, direction, size, download version or upload sha256. Web clients include the selected root revision to reject queued transfers after a grant change. Upload requires Idempotency-Key. GET transfers/:transfer returns status. PUT and GET chunks/:index move binary blocks. POST commit carries sha256, POST cancel carries v only. Transfer size is capped at 512 MiB.

The upload query embeds a file.upload task (file-upload contract). Target hashes canonical JSON [absolute root, anchor, relative path]. Persist task intent and ordered accepted/started events before creating an anonymous temporary inode. Only commit may publish, with no replacement. Final file-outcome events use the shared task outbox and durable event ACKs. A missing preparation reply may cause retransmission with the identical request_id and payload on the same authorized connection, only while the staged offset is zero. Replayed intents cannot create new files. No offline dispatch. Never retry an uncertain publication. A missed final receipt can leave UNKNOWN and later settle by authenticated ordered replay. Audits exclude content and transport credentials.

## v0.3.5 authorized file changes

The authenticated Linux connection advertises `X-Farhelm-File-Changes: v1` only alongside `X-Farhelm-Files: v1` and enabled non-root execution. This extension covers changes, modes and local history. Without it the server filters all six new actions. API tokens need the permissions for every action in the plan. All exchanges use HTTPS and the existing 64 KiB control envelope.

- The `agent.files.query` extension accepts stage, discard, prepare, apply, storage, catalog and archive. Queries carry root ID, absolute root, pinned anchor and fresh request ID. See file-query, file-result and file-plan. Staged data uses the existing one-use device GET in ordered blocks of up to 1 MiB. An authenticated discard carries the stage ID and releases the anonymous file on the originating connection. The file also expires with the connection or after 120 idle seconds. Archive reads use a single bounded device PUT per block. Neither control messages nor audit events carry contents.
- Preflight pins the plan, grant revision, principal, connection, policy and Agent stamp for up to 30 seconds. Apply carries a file-change task. Target is SHA-256 of canonical JSON `[root,anchor,root_id,plan,stamp,policy]`. The task hash excludes payload_hash. Before publishing the Agent requests a one-use authenticated HTTPS GET for the pending request. The platform checks current authorization again and returns exactly the 36-byte task UUID, or refuses. Cancellation is possible up to this gate. On cancellation the gate responds HTTP 410 and the Agent persists a CANCELLED receipt without publishing.
- Platform transactionally stores intent, audit, task and idempotency key. The Agent persists accepted/started before backup and mutation. Completion uses the same file-outcome contract, ordered outbox and durable ACK as upload. A replay cannot run a second mutation. No offline dispatch. Uncertain outcomes remain UNKNOWN until a durable final receipt settles them. Local catalog records are scoped by the immutable grant ID. Replacement uses a checked private temporary and exchange, and creation uses no-replace semantics. Keep a displaced object for investigation if identity cannot be confirmed.

Under `/api/v1/devices/:id/files`, each mutation is bound to the current account, session or API token, and directory authorization. Only interactive administrators can access backup-policy, settings or PUT binding. Personal favorites require a web session.

| HTTP route | Purpose |
| --- | --- |
| `POST edits/open` | Fetch an entire versioned UTF-8 document of at most 512 KiB, its byte digest and any visible service binding |
| `POST edits/stage`, `PUT edits/stage/:idStage/:index`, `POST edits/stage/:idStage/discard` | Reserve an anonymous stage, transfer ordered blocks and abandon unused content |
| `POST operations/prepare`, `POST operations` | Check a [typed plan](contracts/v1/file-plan.schema.json), then consume the confirmation and an idempotency key to submit a [file task](contracts/v1/file-change.schema.json) |
| `GET operations/:operation`, `POST operations/:operation/cancel` | Read the originating credential's operation status or request cancellation before final authorization |
| `POST storage`, `POST versions`, `POST trash` | Read device usage, available groups or a bounded, grant-scoped page of catalog entries |
| `POST versions/:record/preview` | Preview a verified snapshot or fetch a download block with the corresponding additional grant |
| `GET backup-policy`, `PUT backup-policy` | Administrator reads or updates the versioned device retention policy |
| `PUT binding`, `POST bindings` | Administrator associates a relative path with an explicit systemd unit. Readers require service access and visibility of the relevant directory |

The Agent interprets only typed operations and never executes file contents. Browser drafts and diffs never enter the task or audit schema. The platform holds references, metadata and outcomes. The Agent owns the version catalog and snapshots. Interrupted publications are never redone on startup. Unreferenced or missing vault objects are flagged for review without automatic adoption.

## v0.3.6 网络查看与诊断授权

设备范围和 `devices.read` 是前置条件。`network.inspect` 允许读取本机路由、套接字和统计及手动只读 SSH 采集。`network.peers` 还要求 inspect，允许查看完整对端。`network.diagnose` 独立授权已配置目标的即时诊断，业务复检另需 `health.manage`。三项仅内置管理员默认拥有。Token 的 peers 和 diagnose 均依赖 network.inspect，配置探测仍需 network.manage。进程、服务、日志和映射权限独立校验。

### 链路与轻量统计

Agent 在控制连接声明 `X-Farhelm-Network-Details: v1`，仅收到空体 `agent.network.details.start` 后每 15 秒发送 `agent.network.details.sample`。见 `network-details-envelope`。只取本命名空间默认路由、链路扩展、控制连接本地地址和内核统计，未知值为 null。服务端按连接计算差值，倒退、断连和超过 45 秒间隔不计算。GET `/devices/:id/network/overview`、`/routes`、`/interfaces/:index` 共用 `network-overview`，GET `/devices/:id/network/history` 复用 `metric-history`。curr_estab 含 CLOSE_WAIT，time_wait 来自 sockstat。其余为每秒速率，delta 表示有效区间增量。UDP 轻量计数来自 IPv4 SNMP。实际套接字状态另按需采集。

### 套接字快照

协商 `X-Farhelm-Network-Sockets: v1` 后，服务端可在当前会话发起 `agent.network.sockets.query`，包含 UUID request_id 和 peers。仅对通过授权的对端请求置 true。Agent 用 `agent.network.sockets.result` 从 seq 0 连续回复 owners、sockets、end。每帧含信封最多 65536 字节，最多 1024 行。进程引用与该连接的进程采集代次相同。套接字行依次为协议号、本地 IP、端口、内核状态、对端 IP、对端端口、当前与最大监听队列、所有者下标列表。peers 为 false 时对端 IP 为 null，端口位只传有无对端的 0 或 1。end 表明失败来源、归属权限、部分归属、截断和耗时。连接替换或超时丢弃未完成数据，不重放。详见 `network-socket-envelope`。

`/devices/:id/network/listeners`、`/listeners/:ref`、`/connections/{summary,ports,processes,peers}` 返回 `network-sockets`。明细须指定 snapshot。列表可传 page、limit、protocol、port、scope、family、state、sort、desc。监听搜索 q 仅匹配可见字段。同端口汇总不能认定唯一监听进程。Agent 快照内存保留最多 60 秒、4 份、序列化总量 16 MiB。读取审计仅记录视图。

### 即时诊断与时间线

协商 `X-Farhelm-Network-Diagnostics: v1`。POST `/devices/:id/network/diagnostics` 接受 `network-diagnostic-request`。kind 为 probe 时 target 是已启用配置的十进制下标字符串 0–4，为 health 时是已启用 TCP 或 HTTP 检查 UUID。必须携带对应 revision。服务端和 Agent 分别从当前配置解析，不传递 URL、端口、正文或凭据。一次请求一个目标，每设备同时一项。`agent.network.diagnostics.query/result` 使用 `network-diagnostic-envelope`。普通 TLS 校验与 HTTP 请求分别建连，HTTP 耗时含新连接时间。IP 字面量跳过 DNS。TLS 校验成功后可附加叶证书到期毫秒时间戳 `expires_at`，不上传证书。HTTP 响应和业务预期分开判断。未测阶段没有数据。即时结果独立于周期健康阈值。

15 秒无确认、中断或服务重启记 unknown，不重试。GET 同路径和 `/:run` 取最近 7 天脱敏结果，见 `network-diagnostics`。GET `/network/timeline` 可按 source 过滤，最多 100 条。已有探测、断线按原保留策略读取。新增业务状态、Agent 或 SSH 路径、管理员映射变化保留 30 天。服务请求按服务及审计可见范围裁剪。见 `network-timeline`。时间线仍只开放 Web 会话。

### SSH 网络采集

纯 SSH 设备显式 POST `/devices/:id/network/collect`，请求体 `{"v":1}`，返回 `network-sockets` 统计。固定 Linux 命令仅传本地端点、状态、对端是否已设置和有限的可见 PID 关联。无对端详情、进程实例跳转或主动诊断。快照按连接配置与路由版本隔离，5 分钟过期。网卡仍走既有 SSH 资源快照。GET 不登录目标，Agent 不自动切换至 SSH。

## v0.3.7 告警授权

`alerts.read` 要求 `devices.read`、设备范围以及对应的来源查看权限。`alerts.handle` 与 `alerts.manage` 都需要 `alerts.read`。Token 只能操作授权设备内可见来源的告警、规则和维护窗口。全局和分组规则及其窗口、全局维护窗口仅允许有效范围为 `*` 且所属用户当前仍为管理员的 Token。

告警 API 使用 `/api/v1` 前缀和 `v:1`。GET `/alerts` 与 `/devices/:id/alerts` 可传 history、device、group、kind、severity、ack、muted、fresh、q、page、limit、duration（秒）、range、disposition。趋势下钻传 event（opened 或 recovered）及半开区间 from、to（毫秒），替代当前和历史的默认分区，产生统计含其后已结束的记录。GET `/alerts/overview` 的 range 支持 24h、7d、30d，offset 为浏览器 getTimezoneOffset 分钟。GET `/alerts/:id` 和 `/alerts/:id/events` 可用 before 向前取最多 100 条时间线。记录按设备、类型和对象合并，级别升级重置确认，状态 active、observing 为活动，recovered 单独表示恢复，target_removed 和 rule_changed 为结束。fresh 为证据有效性。检查项及规则版本切换不继承旧的连续样本。

具备 `alerts.handle` 可 POST `/alerts/:id/acknowledge`、`/comments`、`/resolve`、`/silence`，提交 revision、note（备注必填）和静默的 ends_at。手动解决记录为 resolved，结束当前告警，不计入自动恢复。后续新样本可重新触发。批量 POST `/alerts/batch/acknowledge` 或 `/alerts/batch/silence` 用 items 传至多 100 个 id 和 revision，任一冲突回滚。`/alert-options`、`/alert-rules`、`/alert-silences` 按授权列出选项、规则和窗口，规则 POST 或 PUT 传 rule，DELETE 传 revision。维护窗口 POST 传 scope、target、starts_at、ends_at 和 reason。scope 为 device 或 rule 时须给出目标 ID，all 时省略 target 或传空字符串。DELETE 提前结束。仅网页登录支持个人通知，GET `/notifications` 支持 after、before，POST `/notifications/read` 使用 id 或 through 标记个人已读。管理审计仅记录操作及对象引用，不写入备注或探测正文。

当 `X-Farhelm-Services: v1` 和 `X-Farhelm-Service-Watch: v1` 均已协商时，平台可复用 `agent.services.query/result` 下发 `kind=watch`，包含 1–32 个互异的规范单元名 units。Agent 以固定参数一次读取，输出 watch 数组，逐项返回 unit、state（active、failed、inactive、changing、unknown）和可为空的 restarts。先核对请求 ID、连接、单位顺序和规则版本。最长 6 秒，平台约每 30 秒一轮，同设备不重叠。不支持 systemd、缺项、别名、一次性或临时服务不作为已停止证据。无新能力时不下发。

### v0.3.8 平台运行状态

`GET /api/v1/settings/platform-status?minutes=60` 仅管理员交互登录可用，禁止缓存，每用户每分钟最多 30 次。窗口为 1、5、60 或 1440 分钟。响应见 [platform-status](contracts/v1/platform-status.schema.json)。进程内统计重启归零。只报告路由模板和总量，省略请求参数、身份和内容。

`latest` 为最近约 5 秒采样，启动首轮前为 null。`timeline` 每分钟取 CPU 核数、常驻内存和循环指标峰值，业务帧字节和 HTTP 请求数取总和。路由分位数为近似桶上界，最多取最近 60 个自然分钟，含当前分钟。错误为 5xx，限流另计。文件字节按可用的 Content-Length 累计。空间读取失败为 null。历史库按对象样本计数，`rows` 包括排队和已发送待确认，`unconfirmed` 表示 Worker 退出时结果未知。以上数据不作为任务或审计回执。

普通 Agent 心跳继续按内存接收时间判断在线和超时。上线及版本变化立即持久化，日常的 `last_seen` 约每 30 秒分批写回，正常断开时刷新。异常退出会影响最后在线时间的展示精度。重启后仅凭新的已认证连接显示在线。任务、审计和权限校验不使用该检查点。

## Host configuration snapshot

GET `/api/v1/devices/:id/host-config` accepts a user session or API token and no query parameters. Require device scope, `devices.read`, `metrics.read` and a non-revoked device. Limit each actor to 120 reads per minute, set `Cache-Control: no-store` and audit `host_config.read` with actor and device IDs and empty detail `{}`. Revalidate the caller and the live connection after the read. SSH-only, offline and online unsupported devices return HTTP 409 `HOST_CONFIG_AGENT_REQUIRED`, `AGENT_OFFLINE` and `HOST_CONFIG_AGENT_UPDATE_REQUIRED`, respectively. Revocation returns 409 `DEVICE_REVOKED`.

The authenticated Agent negotiates `X-Farhelm-Host-Config: v1` only during the control WebSocket upgrade. The server sends [server.host_config.read](contracts/v1/host-config-envelope.schema.json) with body `{request_id}` only on that connection. Match [agent.host_config.result](contracts/v1/host-config-envelope.schema.json) body `{request_id,data}` by UUID on the same socket. Allow four in-flight requests per socket (429 `HOST_CONFIG_BUSY`), six seconds on the Agent and eight on the server. Failure data is exactly `{error}` with `HOST_CONFIG_TIMEOUT` (504) or `HOST_CONFIG_READ_FAILED` (502). Reject malformed snapshots with 502 `INVALID_HOST_CONFIG_DATA`. Neither configuration header uses a slot in the 16-entry hello capability array. Neither read starts a task, writes configuration or requests elevated privileges.

A successful [response](contracts/v1/host-config-response.schema.json) adds only `v: 1` to the following three objects. All fields are required. Null means unavailable.

- `hostname` contains `current` from the kernel and nullable `static_name` from the first usable line of /etc/hostname, each up to 253 UTF-8 bytes.
- `time` contains `server_time_ms` (Agent Unix milliseconds), nullable `timezone` (localtime zoneinfo link, then /etc/timezone, then TZ) and signed `utc_offset_seconds`. The nullable booleans `ntp_synchronized` and `ntp_enabled` come from a two-second timedatectl show probe. Configuration files provide nullable `ntp_service` (chrony, ntpd or systemd-timesyncd) and up to 16 distinct `ntp_servers`. These configuration hints do not prove the service is running or that a particular peer is in use.
- `swap` includes `total_bytes`, `free_bytes`, `used_bytes`, nullable `swappiness` (0–200), nullable `root_available_bytes` (statvfs available blocks on /) and up to 32 `entries` from /proc/swaps. Each entry contains `filename` (up to 512 UTF-8 bytes), `kind` (file or partition), `size_bytes`, `used_bytes` and signed `priority`. Convert Linux KiB to bytes.

## Docker Engine management (M1)

Use the authenticated Agent control connection. The optional WebSocket upgrade headers `X-Farhelm-Docker-Read: v1` and `X-Farhelm-Docker-Manage: v1` negotiate independent capabilities without increasing the 16-entry hello limit. Only an execution-enabled non-root Agent offers management. An online Agent missing the required header yields HTTP 409 `DOCKER_AGENT_UPDATE_REQUIRED`. Offline devices return `AGENT_OFFLINE`. SSH-only devices return `DOCKER_AGENT_REQUIRED`. There is no SSH fallback, automatic group grant, sudo, socket permission change or TCP Engine connection.

All routes under `/api/v1/devices/:id/docker/` require a current user session or API token, device scope and `devices.read`. Only the built-in administrator receives both Docker permissions by default. Custom role grants are independent. API token grants require `docker.read` alongside `docker.manage` and `devices.read` alongside `docker.read` (400 `TOKEN_PERMISSION_DEPENDENCY`). Check the intersection with the owner's current permissions and device scope, including on retries and bundle retrieval. All published container and stack mutations require `Idempotency-Key`. Token requests and business audit entries include `api_token_id`. Responses use `Cache-Control: no-store`. The server limits each actor to 120 reads and 30 mutations per minute.

### Read queries

Each GET requires `docker.read` and writes a `docker.read` audit record containing the query kind and target where applicable. Keep filters, log text and environment values out of the audit trail. Recheck access and socket identity after every asynchronous read. Pair [agent.docker.query](contracts/v1/docker-query.schema.json) and [agent.docker.result](contracts/v1/docker-result.schema.json) by request UUID on that socket only. Allow four outstanding queries, an eight-second Agent deadline and a ten-second server deadline. Each Engine response is limited to 4 MiB. Each control message is limited to 64 KiB including framing. Oversized inventories return `DOCKER_OUTPUT_LIMIT` without silently dropping rows.

The [GET response](contracts/v1/docker-response.schema.json) includes `v: 1`, `device_id` and the fields below. HTTP timestamps are Unix milliseconds or null where unavailable. Engine RFC 3339 timestamps in inspect and volume results are normalized on the server.

| GET suffix | Query kind | Additional response fields and parameters |
| --- | --- | --- |
| `daemon-config` | `daemon_config` | Read-only daemon.json snapshot. Requires the separate Docker configuration header described below. |
| `environment` | `environment` | `status` is available, not_installed, permission_denied or unreachable. Includes nullable socket_mode, engine_version, api_version and compose_version. The Agent reports the effective Compose root in `stacks_dir` for every status (1–4096 characters, nullable or absent for older Agents). Successful probes include container_count, running_count and image_count. |
| `containers` | `containers` | `items` includes stopped containers. Optional q searches ID, name, image and Compose labels case-insensitively. state and project are exact filters. Ports are display strings. managed means both Compose project and service labels are present. |
| `containers/:containerId` | `detail` | Container fields plus mounts (type, source, destination, rw), networks (names), restart_policy, started_at and env (KEY=value strings). |
| `containers/:containerId/logs` | `logs` | `text` and `truncated`. tail defaults to 200 (1–2000). since is an optional Unix timestamp in **seconds**. timestamps accepts true or false and defaults to false. |
| `images` | `images` | `items` with id, repo_tags, size in bytes, created_at and containers (-1 when unavailable). |
| `networks` | `networks` | `items` with id, name, driver, scope, internal, subnets and container_count. |
| `volumes` | `volumes` | `items` with name, driver, mountpoint, created_at and scope. |

GET `/api/v1/devices/:id/docker/daemon-config` accepts no parameters. Audit only `docker.read` with `{"kind":"daemon_config"}`. Require the independent `X-Farhelm-Docker-Config: v1` upgrade header before sending the exact query `{"kind":"daemon_config"}`. An online Agent without it returns 409 `DOCKER_CONFIG_AGENT_UPDATE_REQUIRED` even if it advertises Docker reads. The endpoint uses the usual Docker permissions, SSH-only and offline errors. A running Engine is optional.

Read only /etc/docker/daemon.json or the Agent account's rootless file under XDG_CONFIG_HOME/docker/daemon.json or HOME/.config/docker/daemon.json. Prefer an existing user file, then the configured user path for a rootless Unix socket or rootless Engine. Refuse symlinks, redirected parent paths, multiple hard links and non-regular files. Read at most 64 KiB plus an overflow check. Never take a file path from a query. Both peers mask credential-bearing URLs and sensitive values recursively. If malformed text appears sensitive, withhold the entire text. Never use masked content as a replacement configuration.

The response contains `v: 1`, `device_id`, `path`, `exists`, `readable`, `content`, `valid_json`, `size_bytes`, `masked` and `error`. A readable file returns UTF-8 text, a boolean indicating a JSON object, the original byte count, the masking flag and null error. A missing file returns exists false, readable true, size 0 and null content, valid_json and error. An unreadable file returns exists true, readable false, null content, valid_json and size, and one of `DOCKER_CONFIG_PERMISSION_DENIED`, `DOCKER_CONFIG_TOO_LARGE`, `DOCKER_CONFIG_UNSAFE_PATH`, `DOCKER_CONFIG_INVALID_UTF8` or `DOCKER_CONFIG_READ_FAILED`. Both missing and unreadable states return HTTP 200 and masked false.

When JSON escaping or framing would exceed 64 KiB, send up to eight ordered `agent.docker.result` prefixes on the same request UUID. Each prefix data object contains only zero-based `index` and nonempty `config_chunk` (up to 8192 UTF-8 bytes). The final data object contains the usual eight fields with the remaining text in `content`. Concatenate once before validation and masking, cap the combined text at 64 KiB, and retain the original deadline. Reject invalid projections or chunk order with 502 `INVALID_DOCKER_DATA`. A query-level error remains the single-field object `{error}`.

Probe a local unix:// DOCKER_HOST, /var/run/docker.sock, then docker.sock in XDG_RUNTIME_DIR or /run/user/&lt;uid&gt;. Use fixed Engine routes over HTTP/1.1. Compose detection runs only `docker compose version --short` with a two-second timeout. Both Agent and server mask values as `******` when a variable name contains PASSWORD, SECRET, TOKEN, KEY, PASS, PWD, CREDENTIAL, AUTH, PRIVATE, COOKIE, DSN, connection-string or database/cache/broker URL/URI markers ignoring ASCII case, or when a value contains URI userinfo (`scheme://user:pass@host`), embedded credential parameters (`password=`, `pwd=`, `secret=`, `token=`, etc.), `Bearer`/`Basic` authorization headers, or PEM private key blocks. Other values and arbitrary log text can still be sensitive. Inspect Config.Tty first and use the inspected ID for logs. TTY bytes are raw. Otherwise concatenate stdout and stderr payloads in order after validating the eight-byte headers and big-endian payload lengths. Keep the newest 48 KiB of UTF-8 text or less if JSON escaping requires it.

### Container tasks

POST `containers/:containerId/actions` requires `docker.manage`, a 1–128 character Idempotency-Key and a [versioned body](contracts/v1/docker-action.schema.json) with operation start, stop, restart or remove. Only remove accepts boolean force (default false). DELETE always sends v=0 to retain volumes. Container names and IDs match `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$`. Use the full ID when available. The response contains v, task_id and status. Same-actor replays return the existing task even offline. Reusing a key for another request returns `IDEMPOTENCY_CONFLICT`.

Persist the [docker.container assignment](contracts/v1/docker-control.schema.json), canonical payload hash, idempotency record and docker.requested audit atomically before delivery. Retry delivery only to the original authorized socket until acceptance or the 30-second admission deadline. The Agent journals intent, accepted and started before its single Engine attempt. Duplicate assignments never repeat the effect. A [finished receipt](contracts/v1/docker-outcome.schema.json) reports docker_result done (SUCCEEDED), failed or not_sent (FAILED), or unknown (UNKNOWN with incomplete audit). Keep ordered receipts until durable event.ack. Recover unfinished Agent intents as UNKNOWN. Loss of the original socket, server restart or an unresolved attempt after 70 seconds yields docker.unconfirmed and UNKNOWN. Late ordered receipts may resolve this projection. Never redispatch from the exec queue or automatically retry an Engine mutation. Existing task history permissions and device scope govern GET /api/v1/tasks and GET /api/v1/tasks/:id. Cancellation and output uploads are unsupported.

### Compose stacks and private registries

Use the same session, device scope, rate limits and no-store policy as container management. Read stored definitions while the Agent is offline. An execution-enabled, non-root Agent negotiates Compose independently via `docker_compose` in `agent.hello.capabilities` or the equivalent `X-Farhelm-Docker-Compose: v1` upgrade header. The header keeps supervised Agents within the 16-entry v1 hello limit. A live connection without either signal returns 409 `DOCKER_COMPOSE_AGENT_UPDATE_REQUIRED` on writes. There is no fallback to exec, SSH or container control.

#### Application templates

Templates are shared starting configurations for managed Compose stacks. They use the same session, rate limits, no-store headers and Docker permissions as registries. No Agent connection is needed for catalog operations. All JSON requests and responses carry `v: 1`.

- GET `/api/v1/docker/templates` requires `docker.read` and returns [items](contracts/v1/docker-template-response.schema.json) with YAML, parameters and advisory Compose warnings. Optional filters are `source` (builtin or custom), `category` (web, database, storage, monitoring or custom) and `q` (case-insensitive substring of name, slug or description). GET `/:templateId` returns a single `template`. Only global device scope allows reading or referencing custom templates. Token access to the catalog is read-only. Built-ins have IDs of the form `builtin:<slug>` and custom IDs are UUIDs. Reads audit `docker.read`.
- POST a [definition](contracts/v1/docker-template-request.schema.json) to the collection or PUT a replacement at `/:id` with its current revision. Both return `template`. DELETE `/:id` accepts an optional revision and returns `ok`. Template writes require interactive login, `docker.manage` and either administrator role or global device scope. Built-ins are read-only (403). Duplicate slugs and stale revisions return 409. Each write and its `docker.template.changed` audit (ID and operation only) commit together.
- Slugs follow stack naming rules. Version defaults to 1.0.0, description to empty and params to an empty list. Use up to 256 unique environment keys (128 KiB serialized parameters) and nonblank YAML up to 256 KiB. Definitions and defaults are readable by all catalog readers. Keep secrets out of YAML. Secret and sensitive-key defaults must be empty. Only secret parameters support generation. The client generates fresh values locally and sends them as stack environment entries. Compose interpolates variables on the device.
- To deploy, POST the editable YAML and environment to the usual device stack collection with both `template_id` and `template_version`. The server checks the source on initial creation (404 if missing, 409 if the version changed). This pair records origin only. Replaying an accepted request, editing, rollback and removal of stacks remain independent of the catalog. Template edits and deletion never change existing stacks or Agent messages.

#### Management API

All JSON bodies and responses carry `v: 1`. GET requires `docker.read`. Writes require `docker.manage`. The server audits metadata only, using `docker.read`, `docker.template.changed`, `docker.registry.changed`, `docker.stack.requested`, `docker.stack.unconfirmed` and the existing task receipt actions. Never include raw definitions, environment values, registry passwords or command output in these audit events.

- GET `/api/v1/docker/registries` returns [public metadata](contracts/v1/docker-registry-response.schema.json) in `items`. Scoped readers may only list or reference registries used by current or historical stacks on authorized devices. Registry writes require interactive login and administrator role or global device scope. POST accepts a [registry](contracts/v1/docker-registry.schema.json) with name, server_address (host with optional port), username and secret. PUT `/:id` also requires the current revision. Omitted or empty secret retains the encrypted value. Both return `registry` with `has_secret`. DELETE `/:id` returns `ok`, or 409 `DOCKER_REGISTRY_IN_USE` for a current reference. Historical snapshots retain registry IDs. Restoring a removed ID fails with `DOCKER_REGISTRY_NOT_FOUND`.
- GET `/api/v1/docker/stacks?device_id=&q=` and GET `/api/v1/devices/:id/docker/stacks?q=` return visible summaries in `items` with device_name and warnings. Search matches stack name, description or device name. The following paths are relative to the device stack collection.
- GET `/:stackId` returns `stack` with compose_yaml, env, registry_ids and newest-first revisions. GET `/:stackId/revisions/:rev` returns `revision` with the historical configuration. Every secret or sensitive key returns an empty value and a boolean has_value. Only environment entries and registry secrets are encrypted. YAML, descriptions and revision notes are visible to readers. Use environment references for sensitive data.
- POST creates revision 1 and requests deploy. The stack name matches `^[a-z0-9][a-z0-9_-]{0,62}$` and is unique per device. PUT `/:stackId` checks revision and applies the supplied compose_yaml, description, env, registry_ids and note. Omitted env retains all entries. An explicit array replaces the list. Send `{ "key": "TOKEN", "keep": true }` to retain an existing secret. POST `/:stackId/rollback` copies target_revision's YAML, encrypted environment and registry IDs, with an optional new note. Updates and rollbacks append a revision and request deploy. Registry authentication uses the current credentials at dispatch.
- POST `/:stackId/actions` accepts deploy, pull_up, restart, stop or down. Only down accepts remove_volumes or delete_stack, both false by default. delete_stack requests remove_files and deletes the stack and revisions only on confirmed success of the latest task. Late results never overwrite newer task state.

All [stack writes](contracts/v1/docker-stack-request.schema.json) require a 1–128 character Idempotency-Key and accept timeout_ms from 1,000 to 3,600,000 (default 300,000). The [response](contracts/v1/docker-stack-response.schema.json) contains stack, task_id, status and warnings. Same actor and key with identical input returns the original task and its current status, including after restart. The current stack is null after deletion. A different request returns 409 IDEMPOTENCY_CONFLICT. Each stack allows one pending task. Warnings about privileged mode, host networking or PID sharing, root binds and public database ports are advisory. YAML validity is determined by Compose.

#### Delivery and execution

Atomically store the stack mutation, revision if applicable, [docker.compose assignment](contracts/v1/docker-compose.schema.json), idempotency record and audit before delivery. The assignment carries only metadata and the canonical payload hash. For deploy and pull_up it also carries bundle_sha256. Retain a randomized [bundle](contracts/v1/docker-bundle.schema.json) only in memory until first use, connection loss or the 30-second admission deadline. HTTPS GET `/api/agent/tasks/:task_id/docker-bundle` requires the owning device's current bearer token, the original live connection and the operator's still-valid authorization. Consume once before sending. Verify SHA-256 of the exact UTF-8 response bytes before parsing or writing. Limit the response to 2 MiB, YAML to 256 KiB, the serialized environment list to 128 KiB with at most 256 keys and registry credentials to 16 entries. Neither task_json nor the Agent journal contains the bundle.

Journal the immutable intent and ordered accepted/started events before fetching. The Agent-wide `FLEET_STACKS_DIR` defaults to `<FLEET_STATE_DIR>/stacks` when unset or empty. An override must be an absolute, non-root path without control characters or `..` components. Its parent must already exist and the path must not traverse symlinks. File management excludes the effective Compose tree even when browsing a parent root. Changing it does not migrate existing stacks. Use private, non-symlink directories (0700) for the root and each `<stack_name>/` beneath it, with atomic 0600 replacements for compose.yaml and .env. Run fixed argv `docker compose -p <stack_name> -f compose.yaml` in that directory using the local Docker Unix socket. Deploy runs `up -d --remove-orphans`. Pull_up first runs `pull` and proceeds only on success. Restart and stop use their respective verb. Down appends `-v` only for remove_volumes. Successful remove_files unlinks both managed files and removes the directory if empty, preserving relative bind data. For private registries pass DOCKER_CONFIG only to the child, pointing at a disposable 0700 directory with a 0600 config.json. Drop it on all exits and sweep interrupted authentication directories at startup.

Use the existing [task result](contracts/v1/result.schema.json), HTTPS artifact PUT and durable event.ack flow with a combined 1 MiB output limit. A failed preflight can report FAILED with SPAWN_FAILED, cleanup not_started and null streams. Keep raw output out of receipts. Retry delivery only on the original authorized socket before acceptance. Never retry a command. Timeout, interrupted execution, loss of the original connection, server restart or a missing result after admission plus timeout and 30 seconds of receipt grace yield UNKNOWN with incomplete audit. Late ordered receipts can reconcile the server projection. Explicit cancellation is unsupported.

## 业务证书中心

管理入口为 `/api/v1/cert-center`，与平台自身的 HTTPS 证书配置相互独立。所有接口返回 `Cache-Control: no-store`。网页访问限管理员。仅管理员名下具备 `devices.read` 的 API Token 可访问 GET `/certificates`、`/certificates/:id`、`/sites`，与网页管理员共用每用户每分钟 180 次读取限额。非管理员名下的 Token 返回 `403 ADMIN_REQUIRED`。Token 读取 DNS 服务商返回 `403 API_TOKEN_ENDPOINT_DENIED`，写操作返回 `403 INTERACTIVE_LOGIN_REQUIRED`。

有效设备范围为 `*` 时可读取全部证书和站点。指定设备列表时，证书须通过分发目标或 HTTPS 站点关联至少一台范围内设备。分发数量、状态和明细仅包含范围内目标，范围外证书详情返回 `404 CERT_NOT_FOUND`。站点和网关均按有效设备范围过滤，显式传入范围外的 `device_id` 返回 `403 DEVICE_SCOPE_DENIED`。

使用 HTTPS 提交敏感信息。每个 JSON [请求](contracts/v1/cert-center-request.schema.json)和[响应](contracts/v1/cert-center-response.schema.json)均带 `v: 1`。成功返回 HTTP 200，错误返回 `{v:1,error}`。PUT 和 DELETE 的 JSON 请求体必须带当前对象的 `revision`。触发请求只传 `{v:1,revision}`，单个目标使用分发目标版本，签发和全部分发使用证书版本。版本过期返回 `409 REVISION_CONFLICT`。签发、分发异步执行，客户端应轮询证书详情并使用最新版本。

### DNS 服务商与证书

| 路径 | 请求和响应 |
| --- | --- |
| GET `/dns-providers` | 返回 `items`，每项含 `id,name,provider,credential_summary,revision,created_at,updated_at` |
| POST `/dns-providers`、PUT `/dns-providers/:id` | 创建传 `name,provider,credentials`。编辑可省略未变字段。仅改名或 `keep_credentials:true` 保留凭据，换服务商须提交完整新凭据。返回 `provider` |
| DELETE `/dns-providers/:id` | 被引用时返回 `409 DNS_PROVIDER_IN_USE`，否则返回 `{v:1}` |
| GET `/certificates?q=&status=&source=` | 返回 `items`，按名称或域名子串、状态、来源筛选。列表不含 PEM |
| GET `/certificates/:id` | 返回 `certificate`，在列表字段上增加公开链 `cert_pem` 和 `deployments` |
| POST `/certificates`、PUT `/certificates/:id` | 创建传 `name,source` 及相应来源字段。编辑可更新名称、到期阈值和对应来源的可变字段。返回 `certificate` 详情 |
| POST `/certificates/:id/issue` | 立即签发或续签 ACME 证书，返回 `certificate` 详情。首次为 `issuing`，已有证书时为 `renewing` |
| DELETE `/certificates/:id` | 仍有关联站点（含禁用站点）时返回 `409 CERT_SITE_IN_USE`。否则删除证书及其分发配置，返回 `{v:1}`。已分发的文件留在设备上 |

服务商凭据仅可写。Cloudflare 使用 `cloudflare` 与 `{api_token}`，阿里云使用 `aliyun` 与 `{access_key_id,access_key_secret}`，腾讯云 DNSPod 使用 `tencent` 与 `{secret_id,secret_key}`。凭据应能查询托管域和增删 TXT。服务商名称去重，名称均为 1–80 字。服务端用 Credentials 的 AES-256-GCM 加密保存 DNS 凭据、账户私钥和叶证书私钥，分别绑定 `dns-provider:<id>`、`acme-account:<id>`、`managed-cert:<id>`。业务接口和审计均不返回这些值或其密文。

- `manual` 必须同时提交 `cert_pem,key_pem`，更新时也须成对替换。每项至多 256 KiB。证书链从叶证书开始，核验链中相邻签名和私钥 SPKI 匹配。私钥采用未加密 PEM。域名提取自 DNS SAN 及有效域名 CN。该校验不保证客户端信任链或吊销状态。
- `acme_dns` 必填 `domains,dns_provider_id,acme_email`。1–32 个不重复的 ASCII 域名，可用 Punycode 及最左侧的 `*.`。域名及来源在创建后固定，编辑可改服务商、邮箱及 `auto_renew`。首次默认 `issue_now:true`，传 false 后保留 `pending`，直到手动签发。自动续签默认开启，手动证书始终关闭。两种来源均支持 `renew_before_days`，范围 7–60，默认 30。
- 使用 Let's Encrypt 生产目录，签发时同意服务条款。每张证书独立保存 ECDSA 账户密钥，每次申请生成新的叶密钥。选择最长匹配的托管域。根域和通配符可同时使用 `_acme-challenge` 下不同的 TXT，默认等待 15 秒后验证。按创建返回的记录 ID 逐条清理，清理失败报告 `DNS_CLEANUP_FAILED`，应检查 DNS 控制台有无遗留记录。进程被强制终止或上游未返回创建结果时无法保证清理。
- 证书列表字段为 `id,name,source,domains,dns_provider_id,acme_email,auto_renew,renew_before_days,status,subject,issuer,fingerprint,valid_from,expires_at,days_remaining,last_error,last_attempt_at,next_attempt_at,retry_allowed_at,deployment_count,deployment_status,revision,created_at,updated_at`。时间均为 Unix 毫秒，指纹为叶证书 DER 的 SHA-256 小写十六进制。尚无证书时 PEM、有效期、指纹和剩余天数为 null。展示状态为 `pending|issuing|renewing|valid|expiring|expired|error`，临期含阈值当天，剩余天数向上取整。续签失败保留旧链及其过期时间。
- 后台按分钟扫描已到续签窗口且未退避的 ACME 证书，也重试失败的首次签发。失败退避从 15 分钟开始倍增，上限 24 小时，CA 限流退避 24 小时。自动和手动重试均遵守 `retry_allowed_at`。成功后下次自动签发最早为 12 小时后。服务重启时将未完成的请求标为 `ACME_INTERRUPTED` 或 `CERT_DEPLOY_INTERRUPTED`，保留既有任务的回执与歧义处理。

### 分发与重载

以下路径相对于 `/api/v1/cert-center/certificates/:id`。

| 路径 | 请求和响应 |
| --- | --- |
| POST `/deployments`、PUT `/deployments/:deploymentId` | 创建传 `device_id` 及可选配置。可传 `root_id`，省略时自动选择在线 Agent 的内置根。编辑可只传变更字段，省略根时保留原值。返回 `deployment`。保存配置后可立即调用分发接口 |
| DELETE `/deployments/:deploymentId` | 移除配置，保留设备文件，返回 `{v:1}` |
| POST `/deployments/:deploymentId/deploy`、POST `/deploy` | 立即分发单个或全部目标，包含关闭自动分发的目标。返回 `certificate` 详情 |

配置含 `target_dir`（内置根省略时使用 `var/lib/farhelm-certs/<cert_id>`，自定义根默认空串，显式空串表示所选根目录）、`cert_filename`（默认 `fullchain.pem`）、`key_filename`（默认 `privkey.pem`）、`auto_deploy`（默认 true）、`reload_kind`（默认 `none`）、`reload_target,reload_action`。目录仅允许相对路径，拒绝绝对路径、空段、点段、双点、反斜杠、冒号、美元符号、控制字符及受保护路径。文件名以字母或数字开头，仅允许 ASCII 字母、数字、点、下划线和短横线，最多 255 字节，不得含双点或互相重复。同设备的分发文件按绝对路径去重，覆盖内置根与自定义根指向同一目录的情况。

- 目标的返回值还含 `id,cert_id,last_status,last_deployed_at,last_cert_fingerprint,last_error,last_task_id,revision,created_at,updated_at`。状态为 `idle|deploying|succeeded|partial|failed`。证书列表的 `deployment_status` 依次优先展示 deploying、failed、partial、idle、succeeded，无目标时为 idle。
- 复用 GET `/api/v1/devices/:id/files/roots` 的 `roots`，筛选 actions 同时具有 `read,write,upload,permissions` 的根。离线管理员可用 `files/settings` 查看根及授权。分发再次检查当前管理员权限、根所属设备、根授权和版本、原连接、Agent 文件变更能力及升级状态。自动分发使用最后保存目标的管理员当时仍有效的授权。删除文件根同步删除目标配置。签发、续签和手动替换成功后，串行分发到开启 `auto_deploy` 的目标。
- `--manage-local` 在 Agent 状态目录外新建 `/var/lib/farhelm-certs`，属主为本机 Agent 账号及其主组，权限 0700。其他设备需选择该账号可写、符合文件系统边界的目录。老 Agent 仍使用显式自定义根和原文件变更流程，省略根需要支持新握手头的在线 Agent。
- 同时协商 `X-Farhelm-File-Root: v1` 和 `X-Farhelm-File-Changes: v1` 后，证书中心按需用 stat、mkdir 创建目录。私钥与证书链分别 stage，再用仅限 [Agent 查询](contracts/v1/file-query.schema.json) 的 `{op:"replace",certificate:"key"|"chain",path,stage,size,digest}` 执行 prepare、apply。通用文件变更接口拒绝 `certificate`。PEM 经一次性 HTTPS 交换，每份最多 256 KiB。Agent 校验目标、类型、已有文件身份和一次性授权，原子创建或轮换，回读摘要并核实私钥 0600、证书链 0644。通用文件接口继续拦截 PEM 和私钥，专用写入不产生可浏览的历史快照。每步等待持久化回执。两个文件各自原子替换，跨文件不保证原子性，中途失败不重载。
- `none` 的目标和动作均为 null。容器从 GET `/api/v1/devices/:id/docker/containers` 的 `items[].id` 选择，传 `docker_container`。服务栈从同设备 `docker/stacks` 的 `items[].id` 选择，传 `docker_stack`。两者仅支持 `restart`，分别投递 `docker.container` 和 `docker.compose`。系统服务用 `services?operable=true` 的 `items[].unit`，再查 `services/:unit` 的 `actions`，传 `systemd_service` 和 `reload` 或 `restart`。执行时按当前服务权限及 Agent 详情重新检查，预检后投递 `service.control`。
- 落盘失败为 failed。落盘完成并成功投递重载任务或无需重载为 succeeded。重载投递失败、任务失败或结果未知为 partial。通过 `last_task_id` 查任务最终回执，迟到的成功回执可消除 `CERT_RELOAD_UNKNOWN`，不会重发已落盘的文件。
- 内置模板 `builtin:caddy` 保持不变。`builtin:caddy-proxy` 使用支持内联 configs.content 的 Compose，将宿主机 `SSL_DIR` 只读挂载到 `/etc/caddy/certs`。先分发默认证书文件，再用 `DOMAIN,UPSTREAM,BIND_ADDRESS,HTTP_PORT,HTTPS_PORT,SSL_DIR` 部署服务栈。默认监听 127.0.0.1 的 8081 和 8443。公网部署按需改为 0.0.0.0 和 80、443。

### HTTPS 站点与设备共享网关

以下路径相对于 `/api/v1/cert-center`。每台设备共用一个名为 `farhelm-https-gateway` 的 Compose 栈，所有域名共享同一组监听端口。创建站点的[请求示例](contracts/v1/fixtures/valid/cert-center-site-create.json)和[响应示例](contracts/v1/fixtures/valid/cert-center-site.json)均不含私钥或 PEM。

| 路径 | 请求和响应 |
| --- | --- |
| GET `/sites?device_id=&cert_id=&q=` | 返回 `{v:1,items,gateways}`。设备过滤作用于两组数据。证书过滤和大小写不敏感的域名、上游、设备名、证书名子串匹配仅作用于站点。无站点的网关仍可查询 |
| POST `/sites` | 必填 `device_id,cert_id,domain,upstream`。可传 `enabled`（默认 true）和 `gateway:{root_id?,certs_subdir?,bind_address?,http_port?,https_port?}`。首次省略 `gateway` 或 `root_id` 时自动探测并选择内置根。返回 `{v:1,site,gateway,deployment,task_id}` |
| PUT `/sites/:id` | 传站点 `revision` 和需要变更的 `domain,cert_id,upstream,enabled`。设备固定。返回同创建 |
| DELETE `/sites/:id` | 传 `{v:1,revision}`，使用站点版本。返回 `{v:1,task_id,gateway_synced}`。设备离线时只删除记录，返回 `task_id:null,gateway_synced:false`，设备上的旧配置可能仍在服务。上线后需查最新网关版本并同步 |
| PUT `/gateways/:deviceId` | 传网关 `revision` 和需要变更的 `bind_address,http_port,https_port`，重新部署该设备全部启用站点。返回 `{v:1,gateway,task_id}` |
| POST `/gateways/:deviceId/sync` | 传 `{v:1,revision}`，使用网关版本。按证书去重，重新落盘启用站点的证书，补齐缺失目标，重建已删除的托管栈或更新现有栈，返回 `{v:1,gateway,task_id}` |

- `site` 和 `items[]` 含 `id,device_id,device_name,cert_id,cert_name,cert_status,deployment_id,deployment_status,domain,upstream,enabled,gateway_stack_id,revision,created_at,updated_at`。证书和分发状态沿用证书中心定义。手动删除分发目标后其 ID 和状态均为 null。托管栈被删除后其 ID 为 null。
- `gateway` 和 `gateways[]` 含 `device_id,stack_id,root_id,root_path,certs_subdir,certs_host_dir,bind_address,http_port,https_port,site_count,revision,created_at,updated_at`。数量包括禁用站点。新站点和新网关的版本均从 1 开始。每次变更站点或更新、同步网关都会增加网关版本，操作后使用返回值或刷新列表。
- `domain` 为设备内唯一的小写 ASCII 精确主机名，最长 253 字符，拒绝 IP、通配符、端口和路径。需有证书链和私钥，且域名被精确覆盖或仅最左一段匹配 `*.`。例如 `*.example.com` 覆盖 `a.example.com`，不覆盖 `example.com` 和 `a.b.example.com`。手动替换证书也须继续覆盖关联站点。
- `upstream` 是端口字符串，或 `host:port`（可加 `http://`、`https://`）。仅接受 ASCII 主机名、IPv4 或方括号内的 IPv6 和 1–65535 端口。拒绝空白、路径、查询、凭据及配置指令。单独端口、`localhost`、`127.0.0.1` 均使用 `host.docker.internal`，保留显式协议。上游需能从容器经宿主机网关访问。
- 网关默认在 `0.0.0.0` 发布 HTTP 80 和 HTTPS 443。绑定地址须为无方括号的 IP，两端口为不同的 1–65535 整数。首次可传相对路径 `certs_subdir`，内置根默认 `var/lib/farhelm-certs/farhelm-gateway`，自定义根默认 `farhelm-gateway`。已有网关可省略 `gateway`。指定不同地址或端口会影响整台设备，根目录和证书子目录不可另换。根目录必须位于该设备，当前管理员具备 `read,write,upload,permissions`。路径沿用分发目录的限制，禁止 `..`、Compose 短挂载语法的 `:`、`$`、控制字符和受保护路径。删除根目录会级联删除网关和站点记录，不会停掉设备上的栈。
- 写入复用文件变更及 Docker 管理授权，要求 Agent 在线且支持两项能力，离线删除除外。创建和编辑会在 `<certs_host_dir>/<cert_id>` 创建或复用标准文件名的目标。等待文件任务持久化回执后，站点、网关、重载绑定、栈版本、Compose 任务和审计一起提交。失败时不提交站点变更，清理本次新建的临时目标，已写文件可能保留。换证或删除站点保留旧分发目标及其设备文件。
- 栈内 `caddy-gateway` 使用 `caddy:2-alpine` 和 `host.docker.internal:host-gateway`，只读挂载 `certs_host_dir` 到 `/etc/caddy/certs`。按域名排序生成内联 `configs.content`，重定向保留 URI，HTTPS 非 443 时带发布端口。无启用站点时 HTTP 返回 404，配置不引用证书文件。服务标签 `io.farhelm.gateway.revision` 随网关版本变化，使 Compose 能识别仅内联配置发生的变化。更新可能重建共享容器。
- `deployment` 沿用公开分发字段，启用 `auto_deploy`，重载设置为 `docker_stack`、当前 `stack_id` 和 `restart`。站点请求先等文件落盘，再异步部署。返回 `task_id` 表示已持久化任务，`gateway_synced:true` 表示已投递。通过 `GET /api/v1/tasks/:id` 确认最终结果，失败或 `UNKNOWN` 时先核对设备状态再同步。栈有未完成任务时请等待回执后再修改。

站点校验错误为 400 `INVALID_SITE_DOMAIN,CERT_DOMAIN_MISMATCH,INVALID_SITE_UPSTREAM,INVALID_GATEWAY_CONFIG,INVALID_CERT_ROOT,INVALID_COMPOSE_YAML`。找不到站点或网关返回 404 `SITE_NOT_FOUND,GATEWAY_NOT_FOUND`。409 包括 `SITE_DOMAIN_EXISTS,CERT_SITE_IN_USE,CERT_NOT_READY,CERT_BUSY,CERT_PATH_IN_USE,REVISION_CONFLICT,AGENT_OFFLINE,FILE_AGENT_UPDATE_REQUIRED,DOCKER_COMPOSE_AGENT_UPDATE_REQUIRED,DOCKER_STACK_BUSY,DOCKER_STACK_EXISTS`。同名非托管栈不会被接管。文件授权、文件变更、Docker 和限流错误沿用既有错误码。

### 错误和审计

通用校验沿用 `UNSUPPORTED_VERSION,UNKNOWN_FIELD,INVALID_BODY,INVALID_STRING,INVALID_INTEGER`。业务校验失败返回 400，含 `INVALID_NAME,INVALID_DNS_PROVIDER,INVALID_DNS_CREDENTIALS,INVALID_CERT_SOURCE,INVALID_CERT_STATUS,INVALID_CERT_DOMAINS,INVALID_ACME_EMAIL,INVALID_CERT_PEM,INVALID_KEY_PEM,CERT_KEY_MISMATCH,INVALID_CERT_ROOT,INVALID_CERT_FILENAME,INVALID_CERT_RELOAD,FILE_PROTECTED,INVALID_CONTAINER_ID,INVALID_SERVICE_UNIT`。权限不足返回 403，含 `ADMIN_REQUIRED,CERT_ROOT_PERMISSION_DENIED`。找不到对象返回 404，含 `DNS_PROVIDER_NOT_FOUND,CERT_NOT_FOUND,CERT_DEPLOYMENT_NOT_FOUND,DEVICE_NOT_FOUND,DOCKER_STACK_NOT_FOUND`。冲突返回 409，含 `REVISION_CONFLICT,DNS_PROVIDER_NAME_EXISTS,DNS_PROVIDER_IN_USE,CERT_BUSY,CERT_RETRY_LATER,CERT_NOT_ACME,CERT_NOT_READY,CERT_NO_DEPLOYMENTS,CERT_PATH_IN_USE,DEVICE_REVOKED,FILE_AGENT_REQUIRED`。限流返回 429 `RATE_LIMIT`。

异步 `last_error` 只保存错误码。签发可能返回 `DNS_ZONE_NOT_FOUND,DNS_REQUEST_FAILED,DNS_CLEANUP_FAILED,ACME_CHALLENGE_FAILED,ACME_REQUEST_FAILED,ACME_RATE_LIMITED,ACME_CERT_INVALID,ACME_INTERRUPTED`。分发可能返回既有设备、文件、Docker、服务错误码，以及 `CERT_ROOT_PERMISSION_DENIED,SERVICE_PERMISSION_DENIED,CERT_WRITE_FAILED,CERT_RELOAD_NOT_SENT,CERT_RELOAD_FAILED,CERT_RELOAD_UNKNOWN,CERT_DEPLOY_INTERRUPTED`。客户端应保留未知错误码用于排查。

[审计](contracts/v1/audit.schema.json)中的 `cert_center.dns_provider_changed`、`cert_center.certificate_changed`、`cert_center.deployment_changed` 分别记录 `provider_id`、`cert_id`、`cert_id+deployment_id` 与 `operation=create|update|delete`。`cert_center.certificate_issued` 记录 `cert_id,status=issuing|renewing|succeeded|error`。`cert_center.deployed` 记录 `cert_id,deployment_id,status=deploying|succeeded|partial|failed`。沿用设备与任务审计关联，不写入 PEM、DNS 凭据、挑战值或上游响应。

`cert_center.site_changed` 记录 `site_id,cert_id,device_id,domain,operation=create|update|delete`。`cert_center.gateway_changed` 记录 `device_id,stack_id,operation=update|sync`。两者在审计顶层关联设备和 Compose 任务，离线删除的任务 ID 为 null。
