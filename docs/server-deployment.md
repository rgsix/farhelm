# 服务端部署：一键安装与 Docker Compose

两种方式都包含构建后的 Vue 网页、API、Agent 接入和 SSH 统一入口。Farhelm 直接提供 HTTP/HTTPS 网页、API 和独立 Agent HTTPS，无需安装 Nginx、单独启动 Vite 或安装 Rust。默认启用 Agent + SSH、HTTPS、平台私有 CA 自动签发/续签。启用 Agent 接入时，Server 默认在后台准备两个 Linux 架构的安装包。

部署前选择客户端可达的域名或 IP，例如 `10.10.0.10`；不要照抄示例地址。EasyTier 由部署者单独安装，地址和网络策略在系统设置配置。

## Agent 安装包自动准备与离线运行

Server 启动约 2 秒后检查 GitHub 上 `rgsix/farhelm` 的最新正式 Release，此后每 6 小时检查一次。缺少 x86_64 或 aarch64 安装包时，管理员打开安装选项或版本列表也可提前触发检查。**同步只向控制台版本库添加安装包，不会推送升级或重启已接入的设备。** 新安装命令使用对应架构最高的可用版本，已有命令仍使用原来的摘要。

如需配置出口，只允许通过 HTTPS 访问 `api.github.com`、`github.com`、`objects.githubusercontent.com` 和 `release-assets.githubusercontent.com`。Server 核对 `SHA256SUMS`、清单版本、架构和协议，再校验 ELF、实际字节数与 SHA-256。已有同版本或更高版本的架构会跳过，包括本地自编译和已停用的包。下载失败不影响启动、健康检查或已有包。普通失败按 15 分钟、1 小时、6 小时退避，403/429 按 `Retry-After` 或等待 6 小时。管理员可从 [版本库接口](../PROTOCOL.md#agent-安装包版本库扩展) 查看状态和手动重试。

**关闭联网同步**时，将 Server 环境变量设为 `FLEET_AGENT_AUTO_SYNC=0`。自动检查、按需补齐和手动同步都不会访问 GitHub。本地目录导入和「Agent 升级 → 升级包管理」中的手动上传仍可用。

- 原生安装可使用 `sudo FLEET_AGENT_AUTO_SYNC=0 bash install.sh --source . --agent-binary ./farhelm-agent-linux-x86_64`。首次构建仍需准备 Node.js 和 npm 依赖。已安装的服务请编辑 `/etc/farhelm/server.env`，再执行 `sudo systemctl restart farhelm`。
- Compose 在 `services.server.environment` 中设置 `FLEET_AGENT_AUTO_SYNC: "0"`，再执行 `docker compose up -d --wait` 重新创建服务。要恢复同步，移除该变量或设为 `1` 后重启服务或重建容器。

原生安装使用 `--manage-local` 或 `--agent-binary FILE` 时，以及原生升级成功替换本机 Agent 后，安装器会以非 root 的 `farhelm` 身份读取可信二进制的 `--build-info`，计算实际摘要和大小，把 `farhelm-agent-linux-<架构>` 及同名 `.json` 发布到 `/var/lib/farhelm/agent-dist/`。单独使用 `--agent-binary` 只导入安装包，不创建本机 Agent 服务。无法执行或构建信息无效时跳过导入。Server 启动、发现新清单或读取列表时会校验并导入目录里的包。同版本不同摘要的包发生冲突时保留已入库的版本。

## 方式一：Linux 一键安装

支持使用 systemd 的现代 glibc Linux，x86_64 / ARM64，建议 Debian 12+ / Ubuntu 22.04+。安装器自动准备必要命令、下载并校验 Node.js 24.21.0，使用普通 `farhelm` 用户构建前后端，配置 systemd 并执行健康检查。需要下载 GitHub 源码、Node.js 和 npm 依赖；不修改系统默认 Node，不需要预先安装 npm 或 Rust。

当前 GitHub 仓库公开。复制下面的一条命令安装 v0.3.10，将 IP 改成自己的。命令使用 `--web-http` 启用 HTTP 网页和 HTTPS Agent。

```bash
( installer="$(mktemp)" && trap 'rm -f "$installer"' EXIT && curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' https://raw.githubusercontent.com/rgsix/farhelm/v0.3.10/install.sh -o "$installer" && bash "$installer" --ref v0.3.10 --host 10.10.0.10 --web-http )
```

不加 `--web-http` 时网页默认 HTTPS。私有仓库部署仍可先执行 `gh auth login`，通过 GitHub CLI 下载对应版本安装脚本。脚本在提权前读取当前用户的 gh 凭据，通过临时 0600 文件传给安装过程；不把访问令牌放进命令参数、服务配置或日志。也支持 `GH_TOKEN` / `GITHUB_TOKEN` / `--token-file`。私有仓库不支持匿名 curl 安装；不会为部署而修改仓库可见性。

已经下载源码时，不需要 GitHub 登录：

```bash
sudo bash install.sh --source . --host 10.10.0.10
```

安装完成后：

```bash
sudo systemctl status farhelm
sudo cat /var/lib/farhelm/bootstrap-admin.json
sudo journalctl -u farhelm -f
```

- 网页：默认 `https://10.10.0.10:8443`，使用 `--web-http` 时为 `http://10.10.0.10:8443`；Agent 始终为 `https://10.10.0.10:8444`，SSH 网关为 `10.10.0.10:2222`。
- 初始管理员默认 `admin`，随机密码保存在上面的 0600 文件中，不输出到服务日志。登录后可修改密码；文件保存的是初始凭据，修改密码后它不会更新，可自行安全删除。
- CA 公共证书：`/var/lib/farhelm/ca.crt`。网页选择 HTTPS 时，通过可信运维渠道复制到管理员电脑并信任一次；HTTP 网页无需浏览器信任 CA。不要复制 CA 私钥。新 Agent 的安装命令自动携带 CA。后续服务端证书续签不需要再次信任。
- 服务端程序及独立 Node：`/opt/farhelm/current`、`/opt/farhelm/runtime`。
- 环境配置：`/etc/farhelm/server.env`；持久化数据：`/var/lib/farhelm`。
- 已完成的安装再次执行会保留现状，不覆盖数据、不重置密码、不重启服务。升级请使用下方的 `farhelm-upgrade`。

可选参数：

```bash
# 修改网页/SSH 网关端口；绑定低端口时仅给服务授予端口绑定能力
sudo bash install.sh --source . --host farhelm.example.com --web-port 443 --agent-port 8444 --ssh-port 2222

# HTTP 网页 + HTTPS Agent，Agent 的 CA 仍自动签发和续签
sudo bash install.sh --source . --host 10.10.0.10 --web-http

# 设备只通过 SSH 接入，保留 HTTP 网页管理，不生成 HTTPS 证书
sudo bash install.sh --source . --host 10.10.0.10 --ssh-only-http
```

未传 `--host` 时使用本机检测到的第一个 IP，无法检测时为 localhost；多网卡、NAT 或 VPN 场景应明确指定地址。内部 ACME HTTP 验证监听使用 8080，不可与网页、Agent 或 SSH 网关端口重叠。安装器不会修改防火墙规则。

原生自启通过 `systemctl enable --now farhelm` 配置。源码下载和构建临时目录自动清理，前端 node_modules、npm 缓存和服务端开发依赖不会留在安装目录。安装失败不删除已经生成的数据；若已生成服务配置，可先查日志，再用 `systemctl restart farhelm` 恢复，不要删除数据库重新安装。

### 原生升级与回滚

适用于由 `install.sh` 安装、使用标准数据目录的 Linux systemd 部署。先结束活跃终端，确认磁盘有空间保存新构建、旧程序、离线备份和恢复副本。升级期间会短暂停服，数据量越大，备份耗时越长。请使用可信的源码、分支和 Agent 文件。

新安装会提供 `/usr/local/bin/farhelm-upgrade`。**旧安装没有此命令时**，在包含本功能的新版源码根目录执行一次 `sudo bash install.sh --upgrade --source .`。以后在任意目录选择一条命令即可。

```bash
sudo farhelm-upgrade                         # 默认 main
sudo farhelm-upgrade --ref main              # 也可以指定发布标签
sudo farhelm-upgrade --source /srv/farhelm   # 本地源码，与 --ref 互斥
sudo farhelm-upgrade --ref main --token-file /root/github-token
sudo farhelm-upgrade --agent-binary ./farhelm-agent-linux-x86_64
```

1. 升级器以 `farhelm` 账号在 `/opt/farhelm/.upgrade.*` 下载、检查 Node.js 24 并构建 Server 和 Web。需要更换运行时时先核对官方 SHA-256。下载、校验或构建失败会清理暂存目录，运行中的服务不受影响。
2. 构建成功后停止 `farhelm.service`。随带的 Node.js 使用 SQLite 备份接口保存主库和存在的历史库，复制设备身份、账号、2FA、密钥、证书、录制等数据及 `server.env` 副本，生成 `backup-manifest.json`。无需安装 Python。备份失败会重新启动原服务。
3. 新程序切换到 `/opt/farhelm/current`，原程序保留在 `previous`。新版启动失败或 30 秒内未通过健康检查时，自动停服，校验并恢复升级前快照和程序，重启旧版并复查健康。命令仍返回失败，可用 `sudo journalctl -u farhelm` 排查。命令行升级可补齐或显式关闭网页更新开关，保留其他环境配置。回滚不覆盖当前 `/etc/farhelm/server.env`。
4. 如果通过 `--manage-local` 安装了本机 Agent，可显式传 `--agent-binary`。使用 `--source` 时也会查找源码根目录或 `.dev/agent-dist/` 中的 `farhelm-agent-linux-x86_64`、`farhelm-agent-linux-aarch64` 以及 `agent/target/release/farhelm-agent`，只使用匹配架构的 Linux 文件。Server 健康后才会替换并重启本机 Agent。Agent 启动失败会恢复旧二进制并重启，Server 保持新版。没有匹配文件则维持 Agent 运行，可稍后在网页「Agent 升级」推送。

快照保存在 `/var/lib/farhelm/backups/pre-upgrade-<UTC时间>-<随机后缀>`，目录为 `farhelm` 所有、权限 0700，默认保留最近五份。备份含敏感信息，请另做受控的异机备份。可选的 `--skip-backup` 仍会创建用于失败恢复的临时快照，成功后删除该快照，**此后无法手动回滚本次升级**。

**手动回滚只支持上一版 Server，会丢弃上次升级以来的新增数据和设置**。如需保留这些变更，请先单独[备份](runbooks/recovery.md)。执行 `sudo farhelm-upgrade --rollback` 或 `sudo bash install.sh --rollback`。脚本在停服前检查 `previous` 和 `/opt/farhelm/rollback.json` 指向的配套快照，校验清单和各文件 SHA-256，恢复后验证服务健康。手动回滚不会降级本机 Agent。

### 网页触发更新

原生安装默认写入 `FLEET_WEB_UPGRADE_ENABLED=1`，并启用 `farhelm-upgrade.path`。首次安装或命令行升级时加 `--no-web-upgrade` 会写入 `0`，保留单元文件并关闭监听。Compose 和普通开发环境默认只可检查版本。使用受信任的 HTTPS 管理入口提交更新，先结束活跃终端并保留异机备份。

已有机器使用本版 `farhelm-upgrade` 或 `install.sh --upgrade` 时会自动补齐缺失的开关和单元。升级器尊重显式的 `0` 和管理员对任一单元的 mask。**若机器上仍是未提供 `--from-web-request` 的旧升级器**，请从可信的新版源码目录运行一次 `sudo bash install.sh --upgrade --source .`，旧命令只会重新安装自身。网页升级不会用下载包里的脚本替换 root 入口。

管理员须交互登录并再次输入当前密码。启用 2FA 后还要输入新的六位动态验证码，不能用恢复码或 API Token。网页只接受 `rgsix/farhelm` 最新且高于已安装版本的正式 Release 标签 `vX.Y.Z`，不支持分支、预发布、指定 URL、本地路径、跳过备份或更新 Agent。需要从主机访问 GitHub API、源码下载服务和 npm 仓库。私有源或自定义版本仍可由主机管理员使用命令行升级。

服务端先写审计，再以 `farhelm` 身份把状态和请求依次发布到 `/var/lib/farhelm/web-upgrade/`。目录权限为 0700，文件权限为 0600。root 管理的 `farhelm-upgrade.path` 发现 `request.json` 后，独立启动一次性服务 `farhelm-upgrade.service`，只执行固定的 `/usr/local/bin/farhelm-upgrade --from-web-request`。服务账号没有 sudo，`farhelm.service` 保留原沙箱。能以该账号在数据目录写文件的进程也能发出触发请求，请保护该账号和数据目录。升级器会独立校验文件属主、类型、尺寸、字段和时间，复核 GitHub 指定标签与最新正式版，并校验包内版本。解析、下载、构建、备份和状态写入均由非 root 账号执行。

检查任务可用以下命令。排队超过 45 秒时先检查监听器。请求超过 5 分钟失效，可重新提交。构建后服务会短暂中断，启动失败时自动恢复。快照不包含 `web-upgrade/`，以免恢复旧请求。若状态为 `failed` 且提示恢复未完成，先检查日志和备份，切勿连续重试。

```bash
sudo systemctl status farhelm-upgrade.path farhelm-upgrade.service
sudo journalctl -u farhelm-upgrade.service -u farhelm.service -n 100
sudo cat /var/lib/farhelm/web-upgrade/status.json
```

**关闭**时先确认没有正在执行的升级，执行 `sudo systemctl disable --now farhelm-upgrade.path`，用 `sudoedit /etc/farhelm/server.env` 将开关设为 `FLEET_WEB_UPGRADE_ENABLED=0`，再执行 `sudo systemctl restart farhelm`。关闭监听不会中断已经启动的升级。

**恢复**前检查是否有未处理请求。仅在确实要恢复时解除管理员设置的 mask，并确认两个单元文件存在。若缺失，从可信源码执行上面的命令行升级。将开关设为 `FLEET_WEB_UPGRADE_ENABLED=1`，执行 `sudo systemctl restart farhelm` 和 `sudo systemctl enable --now farhelm-upgrade.path`。监听器会立即处理已有请求。

### 单机开箱纳管

使用包含本功能的源码和同一版本的安装脚本。上方固定版本的发布命令仅用于纯控制端。以下示例都在源码根目录执行，请替换主机地址。

| 部署方式 | 一行安装命令 | 登录后 |
| --- | --- | --- |
| 纯控制端（默认） | `sudo bash install.sh --source . --host 10.10.0.10` | 按需添加远端设备，不改动本机 Agent、账号和 Docker 权限 |
| 单机开箱纳管 | `sudo bash install.sh --source . --host 10.10.0.10 --manage-local` | 本机 Agent 已注册并上线，在设备列表中选择本机即可管理 |

单机模式需要匹配宿主机架构的 Linux Agent。可用 `--agent-binary FILE` 提供可信预编译文件，省去 Rust 构建。未提供时，安装器依次查找 `/var/lib/farhelm/agent-dist/farhelm-agent-linux-{x86_64,aarch64}`、该目录的 `farhelm-agent`、源码中的 `agent/target/release/farhelm-agent`。有系统级 Cargo 时会尝试以非 root 账号构建。也可先自行执行 `cargo build --manifest-path agent/Cargo.toml --release --locked`。缺少二进制时 Server 仍保留并运行，可补齐文件后带 `--manage-local --agent-binary FILE` 重试。

例如，使用 ARM64 预编译文件、自定义显示名称和新建的栈目录：

```bash
sudo bash install.sh --source . --host 10.10.0.10 --manage-local --agent-binary ./farhelm-agent-linux-aarch64 --local-device-name node-1 --local-agent-user farhelm-agent --local-stacks-dir /srv/farhelm-stacks
```

- 名称默认取 `hostname -s`，不可用时取 `local-host`。运行账号默认新建 `farhelm-agent`，须与 `farhelm` 服务账号分离。Agent 和命令共享该 UID，只向可信人员授予执行权限。登录后建议立即启用双因素认证（2FA）。
- `--local-stacks-dir` 指定新的私有目录（0700），必须是绝对路径，不能是根目录或包含 `..`。父目录需由 root 控制、允许 Agent 穿越且不经过符号链接。省略时使用 Agent 状态目录下的 `stacks`。
- **仅在确有需要时追加 `--local-agent-docker`。** 安装器会提示风险，仅在宿主机已有 `docker` 组时加入该组。访问 Rootful Docker 套接字可取得宿主机 root 权限，包括访问控制端数据。指定栈目录不会授予 Docker 权限。
- 可搭配 `--web-http`，不能搭配 `--ssh-only-http`。单机模式为私有证书加签 `127.0.0.1`，本机 Agent 固定通过回环地址连接独立 HTTPS 端口，校验 CA 和 IP，其他设备仍使用原来的平台地址。更换证书时须保留该 SAN 和受信任的 CA，切换公网证书前请先规划本机 Agent 的地址与信任迁移。
- 安装器等待 Server 健康后，由 `farhelm` 签发有效期 10 分钟的一次性令牌。Agent 完成 Ed25519 注册并上线后，安装器清除 `/run` 中的临时凭据、重启 Agent 并确认私钥认证成功。`/etc/farhelm/agent.env` 不含令牌，`/etc/farhelm/agent-ca.crt` 仅含 CA 公共证书，身份保存在 `/var/lib/farhelm-agent`。
- 已有 Agent 单元、配置或身份时停止安装，不自动覆盖。用 `sudo systemctl status farhelm-agent` 和 `sudo journalctl -u farhelm-agent` 排查，保留身份和日志。已有纯控制端可使用下方网页安装流程纳管宿主机。

## 方式二：Docker Compose

主机安装 Docker Engine 和 Compose v2，Linux 上启用 Docker 开机启动。首次需要联网拉取基础镜像和 npm 依赖；镜像构建时完成前后端编译，运行时无需再安装依赖。

```bash
# 也可下载 Release 源码包后进入解压目录
git clone --branch v0.3.10 https://github.com/rgsix/farhelm.git
cd farhelm/deploy
cp compose.env.example .env
```

以下 Compose 命令均在 `deploy/` 目录执行，使用该目录的 `compose.yml` 和 `.env`。编辑 `.env` 的 `FARHELM_PUBLIC_HOST` 为客户端可达的域名/IP，然后执行：

```bash
docker compose up -d --build --wait
```

项目的 Compose 默认使用 Linux 宿主机网络。网页、Agent HTTPS、SSH 网关直接监听 `deploy/.env` 配置的地址（`FARHELM_BIND_ADDRESS`）和端口（`FARHELM_WEB_PORT`、`FARHELM_AGENT_PORT`、`FARHELM_SSH_PORT`），默认分别为 8443、8444、2222。端口须空闲；修改后再次执行上述 `up` 命令使环境变量生效。若调整已部署设备使用的 Agent 对外地址，按下方迁移说明同步已有设备。

从仓库根目录操作时，显式指定 `--env-file deploy/.env -f deploy/compose.yml`，例如 `docker compose --env-file deploy/.env -f deploy/compose.yml up -d --build --wait`。从旧版根目录布局迁移时，将原根目录 `.env` 移到 `deploy/.env`；固定项目名 `farhelm` 和数据卷名保持不变，使用过 `-p` 的部署继续沿用原项目名。

```bash
# 查看初始随机密码（不会出现在 docker compose logs）
docker compose exec server cat /var/lib/farhelm/bootstrap-admin.json

# 网页使用 HTTPS 时导出 CA 公共证书，在管理员电脑首次信任
docker compose cp server:/var/lib/farhelm/ca.crt ./farhelm-ca.crt

# 状态及日志
docker compose ps
docker compose logs -f server
```

**纳管 Compose 宿主机**。登录后选择「添加设备 → Agent 接入」，确认对应架构的安装包已就绪，填写独立非 root 账号（如 `farhelm-agent`）和宿主机可达、证书覆盖的 Agent HTTPS 地址。在宿主机的 Bash 中执行生成的一次性命令，确认设备在线。无需向 Server 容器挂载 Docker 套接字或宿主机目录。详见 [Agent 一键安装](agent-installation.md)。

从桥接模式迁移时，移除自定义 Compose 覆盖里的 `ports` 和桥接网络配置，并在宿主机防火墙上放行需要访问的端口。网页端口映射直接绑定宿主机 IP，无需重新创建容器；原桥接网络内的服务名需换成宿主机可达的地址。

Compose 使用非 root 用户、只读容器根文件系统、命名数据卷和 `restart: unless-stopped`。Docker 随开机启动后，容器会按重启策略自动恢复；手动停止的容器不会自行恢复，需再执行 `docker compose up -d`。[Docker 重启策略说明](https://docs.docker.com/engine/containers/start-containers-automatically/)

健康检查分别检查网页的实际 HTTP/HTTPS 和 Agent HTTPS；两者关闭时检查本地管理套接字状态，HTTPS 校验证书；网页开关和协议从前端更改后无需改健康检查脚本。`up --wait` 等待健康状态，而非只等待容器进程创建。

HTTP 网页 + HTTPS Agent：首次启动前在 `deploy/.env` 设置：

```env
FARHELM_PUBLIC_HOST=10.10.0.10
FARHELM_WEB_PORT=8443
FARHELM_AGENT_PORT=8444
FARHELM_SSH_PORT=2222
FLEET_DEVICE_ACCESS=agent-ssh
FLEET_WEB_PROTOCOL=http
```

启动后访问 `http://10.10.0.10:8443`；Agent 使用 `https://10.10.0.10:8444`，安装命令自动携带 CA。浏览器不需要信任该 CA，Agent 的证书校验、后台自动续签和热加载继续运行。HTTP 网页不加密登录与终端流量，适用于受控内网或 VPN；跨不可信网络管理时选择 HTTPS。

| 入口               | 默认对外端口 | 用途                                                      |
| ------------------ | ------------ | --------------------------------------------------------- |
| 网页 HTTP 或 HTTPS | 8443         | 登录、管理 API、网页终端、录制回放                        |
| Agent HTTPS / WSS  | 8444         | 安装下载、注册、认证、控制和任务传输；不提供管理 API      |
| SSH 网关           | 2222         | 平台账号认证、设备选择、终端及录制；使用持久 SSH 主机密钥 |

端口号不会随网页 HTTP/HTTPS 切换而改变。仅开放网页端口不足以连接 Agent，目标设备必须能访问独立 Agent 端口。

HTTP + 设备仅 SSH 模式：首次启动前在 `.env` 设置：

```env
FLEET_DEVICE_ACCESS=ssh-only
FLEET_WEB_PROTOCOL=http
```

此时网页使用 `http://地址:8443`（也可修改 `FARHELM_WEB_PORT`），不会初始化 CA。数据卷已经初始化后，设备接入方式、网页开关和 HTTP/HTTPS 由「系统设置」维护；修改环境变量不会覆盖已保存设置，也不会重置管理员。

## 文件管理入口

v0.3.4 的[文件预览与传输](files.md#部署与主机范围)要求管理页使用 HTTPS。先升级平台，再升级目标 Linux Agent。Agent 通过现有 HTTPS 入口主动交换文件数据，无需为每台设备开放新端口。已有反向代理需检查正文缓冲、自动重试和图片预览的安全策略，参见 [Nginx 示例](../deploy/examples/nginx/farhelm.conf)。

## 公网证书与端口

默认私有 CA 可立即在内网使用。需要浏览器公共信任时，在「系统设置 → HTTPS 证书」切换公网自动申请并配置域名/IP、邮箱及验证方式。先按[证书迁移说明](private-certificates.md)处理已有 Agent 的信任；不要直接把入口换成 Agent 尚不信任的证书。

- HTTP-01：公网 80 必须到达验证监听器。Compose 可启用附加配置，让验证监听器直接使用宿主机的 80 端口；如已有前置转发，可用 `FARHELM_ACME_HTTP_PORT` 指定其实际目标端口：

  ```bash
  docker compose -f compose.yml -f compose.acme.yml up -d --build --wait
  ```

- TLS-ALPN-01：公网 443 必须到达平台 TLS 入口。启用 Agent 时设置 `FARHELM_AGENT_PORT=443`，或配置 TCP 转发至 Agent TLS 端口；仅 SSH + HTTPS 网页时转发至网页 TLS 端口。
- 网页/API 与 Agent 使用独立端口，HTTPS 证书由平台签发并同步热加载到两个监听器；续签不重启 Agent 或终端。已有外部代理的特殊部署可参考 [可选代理示例](../deploy/examples/nginx/README.md)。

详细步骤见[公网证书部署](production-certificates.md)。公开验证所需的公网端口与平台内部监听端口是两个概念。

## 数据、备份和更新

数据目录/卷包含设备、账号权限、SQLite 数据库、录制、上传的 Agent 包、SSH 主机密钥、加密凭据以及 CA 私钥，必须整体保留。**同一个数据目录只能运行一个平台实例。** 本安装入口只初始化新目录或继续自身未完成的初始化；不会自动接管其他部署的非空目录。

- 原生：保留 `/var/lib/farhelm`、`/etc/farhelm/server.env`；升级源码/程序时不要覆盖这些目录。
- Compose：默认卷为 `farhelm_farhelm-data`（使用 `-p` 会改变项目前缀）。普通 `docker compose down` 保留卷；**`down -v` 会删除数据，不用于更新**。更新源码后 `docker compose up -d --build --wait` 会重建容器并继续使用原卷。
- 备份时先停止平台，使用 `python3 scripts/backup.py /var/lib/farhelm /备份目录/新备份 --server-stopped`（在源码根目录执行），或完整备份停止后的数据卷。脚本会生成 SQLite 快照并保存 CA、证书、密钥、安装与运行配置，详细恢复步骤见[备份说明](runbooks/recovery.md)。
- 软件升级/容器重建会重启进程并中断正在使用的终端；证书日常续签仍使用现有热加载机制。两者不可混同。
- 当前不会自动清理已有录制和 Agent 发布版本；安装临时文件会清理，Docker 旧镜像/构建缓存按部署方策略清理，避免误删数据卷。

## 验证

`npm run test:server:upgrade` 检查升级、备份校验、失败恢复、本机 Agent 替换，以及网页更新的开关迁移、文件安全和版本限制。

`npm run test:server:backup` 检查备份后重新初始化入口、HTTPS 启动、账号与历史录制、原 CA 签发能力及失败清理。`npm run test:server:bootstrap` 检查首次初始化、初始密码策略、CA 与账号持久化、HTTP 无证书启动、异常目录保护和中断恢复。`npm run test:server:compose` 使用隔离 Compose 项目和真实 sshd 检查网页/API、SSH 入口、终端录制及容器重建后的持久化；会清理测试项目和临时卷，不接触默认部署。

`npm run test:server:bootstrap` 也会验证本机纳管的令牌、私有证书、Ed25519 注册、在线状态和参数校验。

原生安装可用 `npm run test:server:native` 在一次性 Debian systemd 容器中复现：下载 Node、非 root 构建、实际安装、重启自启、连接录制、重复安装不重启及缓存清理。该测试容器为运行 systemd 使用 privileged，仅用于隔离测试，正式 Compose 不使用 privileged。测试依赖本机 Node 24+、项目 npm 依赖和 `farhelm-sshd-test:local` 测试镜像（可从 `tests/e2e/ssh-target/Dockerfile` 构建）。

该测试还会在升级服务的挂载命名空间内用本地 Release 替身验证自动触发、构建、离线备份及故障回滚，再用新容器验证 `--no-web-upgrade`。测试仍需从网络下载 Node 和 npm 依赖。Docker 默认地址池耗尽时，可设置 `FARHELM_TEST_NATIVE_SUBNET` 为一个未占用的私有 CIDR，仅用于本次测试的临时网络。

如需同时验证真实 Agent，可在上述集成测试命令前设置 `FARHELM_TEST_AGENT_BIN=/绝对路径/farhelm-agent-linux-aarch64`（或与 Docker 主机架构匹配的 x86_64 包）。直接复用发布包，不重建 Rust 缓存。

2026-10-17 在 ARM64 Linux 容器实际验证：原生 systemd 安装和重启自启、Compose HTTPS / HTTP 首次启动和重建、网页静态资源及登录、真实 sshd 的网页终端与 SSH 网关录制、CA / SSH 主机密钥 / 管理员 / 设备 / 历史录制保留，以及发布版 Agent 的 HTTPS 信任和 PTY 录制。x86_64 安装路径已实现，未进行本次 x86_64 系统级验收；公网 CA 正式签发仍需在实际域名或公网 IP 环境验证。

## 已有部署迁移

**升级到 [v0.3.10](releases/v0.3.10.md) 前请先备份。** 原生部署可使用[一键升级与自动回滚](#原生升级与回滚)。先停服并[备份原部署](runbooks/recovery.md)，在隔离环境用数据副本启动新版，核对迁移、账号授权、设备身份与审计。迁移涉及新增权限、资源历史、告警统计、Docker 服务栈、2FA、业务证书中心与审计归属索引。平台验证通过后再分批更新 Agent。

### 历史版本

先将平台升级到 v0.2.24，即可使用终端存储保护、任务有效期检查、SSH 结果重试和完整录制导出。平台也能确认旧 Agent 在时钟回拨时留下的回执。将 Agent 升级到 v0.2.24 后，新回执会在设备本地处理时钟回拨。

升级平台到 v0.2.23 后，已有 Token 按所属账号当前的普通连接授权和 Token 的权限、设备范围检查。任务回执独立重试及命令启动失败日志需要将相关 Agent 升级到 v0.2.23。

已运行 v0.2.21 的平台可直接将目标设备的 Agent 升到 v0.2.22，修复任务产物上传受限时的控制连接断开。要在「API Token」页面下载新版 Farhelm API Skill，将平台升到 v0.2.22。

v0.2.21 先升级平台，再上传对应架构的 Agent 二进制及同名 JSON 清单完成 Agent 升级。新建终端支持配置最长连接时长及断网后 60 秒内恢复原 Shell；恢复需要平台与 Agent 均更新，不能恢复进程重启或用户到平台的 SSH 断线。要在 Agent 设备的操作台逐行回答，或运行超过 60 分钟或不限时的脚本，需要 v0.2.19 或更新的 Agent。纯 SSH 设备更新平台即可使用。从 v0.2.17 升级时会保留设备转发开关；因撤权或关闭转发而暂停的映射须由管理员重新保存。来自 v0.2.16 或更早版本的设备默认关闭转发。要继续使用 SSH 转发或[网页端口映射](tcp-mappings.md)，请按需在设备「接入配置 → TCP 转发」中开启。Agent 出口需要 0.2.16 或更新版本；要区分目标 TCP 拒绝与超时，平台和 Agent 均需升级到 0.2.18。SSH 出口要求目标 sshd 允许 TCP 转发。网页映射须配置来源 IP/CIDR，并在宿主机防火墙中放行所需端口。升级前结束活跃终端、停服备份完整数据目录，并保留 CA、SSH 主机密钥、凭据加密密钥及 Agent 完整状态目录。平台迁移仅执行一次，按原 sudo 权限、终端权限、设备范围和普通连接授权的交集保留用户在对应设备的 sudo 权限；保留原角色来源。可在「访问控制 → 设备访问授权」调整个人／用户组／角色授权，个人禁止优先。管理员默认具备设备 sudo 授权，个人显式禁止和设备提权开关仍生效；普通用户须单独授权，删除迁移规则不会在重启时恢复。

本版要求 Agent 支持每会话 sudo 限制；旧 Agent 无法落实时明确要求升级，不自动降级放行。纯 SSH／备用 SSH 的受限终端需要 Linux `/usr/bin/setpriv` 与 `/proc` 校验；无法确认限制时拒绝连接。普通 Agent 会话不受备用 SSH 的 root 身份配置影响，实际走 root SSH 时必须有该设备的 sudo 授权。设备提权开关仍是上限，已获授权会话保留密码代填、手工认证和免密 sudo；不修改 sudoers 或网络配置。共享 Linux UID 的终端进程限制不等于完整安全隔离，详见[授权边界](access-control.md#sudo-迁移与执行边界)。

连接限额默认保持每用户 4、每设备默认 4、平台终端总数 32、SSH 总数 64、单 IP SSH 16；可在系统设置调整。每台设备默认继承，也可在「接入配置 → 终端限额」覆盖为 1–128。提高设备上限需新版 Agent；单用户与平台总量仍同时约束，降低值不主动断开已有会话。旧账号、加密凭据、普通连接授权、命令历史及回放保留；无需重新注册设备。

v0.2.14 先升级平台，再上传对应架构的 Agent 二进制和同名 JSON 清单。网页、Farhelm SSH 和 API 只允许普通连接，旧 root 快捷连接、附加账号连接及配置 API 已移除；授权界面仅管理普通连接。旧账号、凭据、规则、命令历史及录制原样保留，不合并为普通连接授权，历史查询和回放继续沿用原权限。

本版 Agent 增加 Bash 命令采集；升级后新建会话才能建立命令历史，旧会话不回填。SSH 目标的 Bash／Zsh 无需安装 Agent 即可采集。查询时间必填、单次最多 7 天，支持用户与命令模糊搜索和定位回放。未保存 sudo 密码时不会自动代填；代填仍需用户权限、设备提权开关和支持能力，系统免密 sudo 不需保存密码。EasyTier 可配置 CLI、RPC 和容器，采集只报告有证据的出口，不改网络配置或自动提权。升级前结束活跃终端，停服备份完整数据目录，保留数据库、证书、SSH 主机密钥和凭据加密密钥。

v0.2.13 保留原有登录账号、加密凭据、用户／用户组／角色授权、设备范围和录制。升级服务端前结束终端并停服备份完整数据目录，保留 CA、SSH 主机密钥和加密密钥。先升级平台，再上传本次对应架构的 Agent 二进制与 JSON 清单，从「Agent 升级」更新设备。旧 Agent 的普通连接继续兼容；Agent 0.2.11 上线后，可在「设备 → 更多 → 接入配置 → 默认登录账号 → 终端提权」修改开关，配置重连、重启后保留。修改前需结束该设备的 Agent 终端。旧安装的开关默认沿用原配置，不自动启用提权。普通终端自动代填 sudo 密码需要平台与 Agent 均为 0.2.12，并沿用设备开关、默认登录账号授权和 `terminal.sudo` 权限；保存密码后重新连接普通终端即可。升级包不会自动授予 Linux sudo 权限，也不会改写 sudoers。

v0.2.13 的 Agent 磁盘总占用采集需要同步升级 Agent；SSH 设备无需安装 Agent。查看设备详情时按需采集并使用共享缓存，定时采集默认每 24 小时，可在详情页改为 12、8、2 或 1 小时。

以下为 v0.2.8 起独立接入口的迁移步骤：

v0.2.8 更新服务端和网页，Agent 仍使用 v0.2.7，协议兼容；已有 Agent 无需为本次分离升级或重新注册。升级程序会重启服务，应先结束终端并停服备份，再保留原数据目录启动新版本。

1. 保留网页端口，另开放 Agent HTTPS 端口（默认 8444）；Compose 使用新版 `deploy/compose.yml`，原生部署检查 `FLEET_AGENT_PORT`。旧 HTTPS 网页入口暂时兼容 Agent。
2. 在「系统设置 → Agent 接入设置」点击「使用独立 Agent 地址并同步」，或填写实际可达的 `https://主机:Agent端口`。同步需等待活跃任务和终端结束，核对逐台同步结果及设备在线状态。NAT/外部代理应使用对外端口，并设置 `FLEET_AGENT_PUBLIC_PORT`；Compose 对应 `FARHELM_AGENT_PORT`。
3. 启用 VPN 网络策略时，同步更新策略中的平台 HTTPS 地址；确认离线设备的配置和旧安装命令也已安排迁移。
4. 在「系统设置 → 平台运行方式」保持「Agent 和 SSH」与网页开启，只将网页协议改为 HTTP，点击「保存并应用」。
5. **另开标签页**访问提示的 `http://主机:原网页端口`，登录后在两分钟内点击「确认保留此配置」。未确认或新入口失败会恢复原配置。确认后的选择写入 `deployment.json`，重启后继续使用；不需要修改环境变量。
6. 验证网页登录、设备在线、新建终端、SSH 入口和录制回放。Agent 地址仍须为 HTTPS；HTTP 管理入口会拒绝 Agent 接入。

在线 Agent 还在旧网页入口时，系统阻止切 HTTP 或关闭网页；离线 Agent 和已复制的旧安装命令不会因此自动改变地址，需保留旧入口至迁移完成。网页协议切换与回退不会关闭已经建立的终端连接，切换后从新地址登录继续管理；浏览器主动刷新/退出会按既有规则处理其终端，因此要保留活跃终端页面，用另一个标签页确认。外部代理或上级域名的 HSTS 强制 HTTPS 时，先调整对应入口，否则等待自动回退。改变设备接入方式或首次加载 TLS 仍需无活跃任务/终端再重载。

`npm run test:split-listeners` 在隔离环境使用真实 Linux Agent，验证 HTTP 网页 + HTTPS Agent、两种网页协议下的自动续签、持续 Web/SSH PTY、完整录制和入口隔离。默认复用 `.dev/agent-dist/farhelm-agent-linux-aarch64` 与 `farhelm-agent-dev:local`，可用 `FARHELM_TEST_AGENT_BIN` / `FARHELM_TEST_AGENT_IMAGE` 指定兼容的非 root Linux 测试镜像和二进制。
