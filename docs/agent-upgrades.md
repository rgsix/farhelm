# Agent 批量升级

管理员进入前端「Agent 升级」，选择设备（或全选）、设置同时升级数量，点击「升级所选设备」。页面显示各架构已发布版本、设备当前版本、在线状态及逐台升级记录，每 3 秒刷新。SSH 接入设备不参与 Agent 升级。

设备列表可按「全部设备 / 未分组 / 指定设备组」筛选；设备组沿用设备页面的可选标签。「全选当前可升级设备」只选择筛选内符合目标版本条件的 Agent，离线但支持升级的设备也可选择。切换分组保留已选设备并显示筛选外数量，便于合并多个组；取消全选只取消当前筛选内的选择，也可用「清空选择」全部取消。设备组成员变化不会自动增加本批设备，提交使用具体设备 ID。全选最多补足本批 100 台名额，超过时显示部分选中和分批提示。

每批最多 100 台，并发数为 1–5 台（默认 2），平台所有批次合计最多同时升级 5 台。离线且曾报告升级能力的设备可排队，上线后自动接收；未开始的任务排队超过 24 小时失败，可重新发起。网络丢失导致提交结果不明确时，前端以同一批次 ID 核对，不产生重复任务。

## 前端管理安装包

管理员在「Agent 升级 → 升级包管理」选择本地的 **Agent Linux 安装包**和配套 **JSON 版本清单**，点击「上传安装包」。版本、架构、大小和 SHA-256 自动读取；无需登录平台服务器或手动放置文件。构建仍使用 `npm run build:agent:installers`，可以在构建机或 CI 生成，再把输出的二进制和同名 `.json` 文件下载到本地上传。支持 ARM64（aarch64）和 x86_64，每包最多 64 MiB。

平台校验清单、大小、ELF 架构、升级协议和 SHA-256 后保存，整个过程不会在平台上执行上传的二进制。Agent 下载后还会在目标 Linux 上验证 `--build-info` 与清单一致，并执行已有的试运行和回退流程。版本清单须与同次构建的二进制配套；不接受压缩包或任意下载 URL。

版本库持久保存多个版本。选择「目标版本」后，再勾选设备、设置并发数并提交批量升级；缺少对应架构、当前版本更高或已在升级的设备不可选择。上传或刷新列表不会悄悄改变已选择的目标版本。

- 同一版本和架构固定为一个 SHA-256，不允许用另一份文件覆盖。发布不同构建需提高版本号；相同文件重复上传不会产生重复版本或自动重新启用已停用包。
- 管理员可以「停用 / 启用」安装包。停用后不能用于新的升级或安装，已经创建的升级批次和未过期的安装命令仍固定使用原包。停用不删除文件和记录。
- 新生成的安装命令按架构使用版本库中最高的可用版本。某架构全部停用后，新命令不再提供该架构。上传、兼容导入、启用和停用均写入审计。
- 包和数据库元数据分别保存在平台 `objects/agent-releases/<sha256>` 与 `agent_releases` 表中，纳入现有离线备份。文件先完整落盘，再提交数据库和审计；重启后保留。上传结果不确定时，可重传同一文件确认。
- 版本使用 `major.minor.patch` 三段数字，每段最多六位；禁止降级。现有 `FLEET_AGENT_DIST_DIR` 中配套的有效二进制和清单会兼容导入版本库，新上传的包不依赖该目录。无清单的历史安装包只保留原安装兼容路径。

## 升级行为

1. 平台校验管理员身份、设备能力、架构和目标版本，持久保存批次并写入审计。
2. Agent 使用现有身份、HTTPS 和 CA 下载该任务专属的安装包；验证大小、SHA-256、ELF 架构及 `--build-info`。包上限 64 MiB，下载有超时，失败保留原程序。
3. 开始升级后暂停该设备的新 Agent 通道终端和 Exec 命令；已有 Agent 终端、执行任务和待确认事件完成后才切换。若同一设备已配置备用 SSH，Agent 不可用时仍可通过备用 SSH 排查，SSH 会话不随 Agent 升级切换。
4. 与 Agent 同账号运行的守护进程启动新版本。新版本须在 60 秒内完成已认证的平台连接，并在本地持久确认；成功后前端显示「升级完成」。启动失败或未确认会退回之前版本。
5. 网络中断、平台重启等导致结果不明确时显示「结果待确认」，不将超时冒充失败或成功。设备重连会重放持久回执。未核实的升级阻止重复下发；长期失联需先恢复连接。升级记录与操作审计均保留。

运行账号无需 sudo，也无需配置密码。root 所有的基础二进制和环境文件不被升级写入；下载版本保存在 Agent 私有状态目录 `releases/<sha256>`，持久版本选择记录保存在 journal 中。设备身份、地址配置、任务 journal 和录制保持不变。守护进程/服务重启后仍选择已确认版本。

基础守护进程是单独的兼容层，本功能升级其运行的 Agent 工作进程；未来若改变守护协议或需要升级基础守护进程，仍需更新系统安装。新版本必须保持 journal 向后兼容，才能安全回退；不能删除、单独恢复或混用 identity、journal 和 releases。平台备份会包含固定的升级包，Agent 备份应包含完整状态目录。旧包暂不自动清理，需为发布历史预留磁盘空间。

## 旧设备首次启用

此功能从 0.2.0 的基础程序开始支持；更早的 Agent 无法接收二进制升级协议，前端显示「需先更新基础版本」。这些设备需要一次更新基础二进制并重启服务，保留原状态目录、身份、journal、运行账号及环境配置；不能重新运行注册安装器覆盖已有安装。完成后即可在前端批量升级。新安装命令默认安装包含守护进程的版本。

## API 和验证

- `GET /api/v1/agent-upgrades`：管理员读取已发布包、Agent 能力及最新 500 条升级记录。
- `POST /api/v1/agent-upgrades`：管理员提交 `{v:1, request_id:UUID, concurrency:1..5, targets:[{device_id,sha256}]}`；同一操作者及相同请求可重放，变更请求内容返回 409。
- `GET /api/agent/upgrades/:id/package`：仅目标设备的短期身份令牌可下载自己的未终结任务包，24 小时有效。
- `GET /api/v1/agent-releases`：管理员读取所有可用和停用的版本。
- `PUT /api/v1/agent-releases/:sha256`：管理员上传 `application/octet-stream`，`X-Agent-Manifest` 头为构建生成的 JSON 清单。先鉴权，再接收最多 64 MiB 二进制；最多同时接收两个上传，相同内容可安全重传。
- `POST /api/v1/agent-releases/:sha256`：管理员提交 `{v:1, enabled:boolean}`，设置包可用状态。
- 审计动作：`agent.upgrade_requested`、`agent.upgrade_status`、`agent.release_uploaded`、`agent.release_imported`、`agent.release_availability`。

`npm run test:agent:upgrade:groups` 使用独立 HTTPS 服务、隔离数据库和真实浏览器验证设备组筛选、跨组全选、空组与未分组、可升级设备过滤、移动端布局，以及提交后批次中的具体设备 ID。设备和安装包均为离线测试数据，不执行实际 Agent 更新。前端组件测试另覆盖每批 100 台限制、分组成员变化及原批次重试。

### 双架构验收

`npm run test:agent:upgrade` 启动隔离的 HTTPS 服务和浏览器，从同一批次升级 ARM64 和 AMD64，再让两台设备同时尝试故障包。检查离线排队、停用后已排队任务、终端录制、禁止新操作、重启后的版本选择、失败原因、审计和恢复后的命令执行。另在两个新容器中验证上传包安装。结果见 [v0.3.8 本地验收](acceptance/v0.3.8.md#ubuntu-与双架构升级回滚)。

先构建服务端并安装 Playwright Chromium。在旧版和目标版源码目录分别运行 `npm run build:agent:installers`，将两套二进制与配套 JSON 清单存放在不同目录。基线需支持升级，目标版本须更高。默认使用 `farhelm-agent-build:arm64` 和 `farhelm-agent-build:amd64` 镜像。Docker 需要支持两种架构以及从容器访问宿主机的 `host.docker.internal`。

```sh
export FLEET_AGENT_BASELINE_DIST_DIR="$PWD/.test-output/upgrade-baseline"
export FLEET_AGENT_DIST_DIR="$PWD/.dev/agent-dist"
FLEET_TEST_TRIAL_FAILURE=crash FLEET_UPGRADE_REPORT_DIR="$PWD/.test-output/upgrade-crash" \
  npm run test:agent:upgrade
```

- `crash` 为默认故障，工作进程立即退出。设为 `timeout` 时工作进程保持存活，等待守护进程执行 60 秒确认超时。两种模式都要求平台收到 `TRIAL_FAILED`，并确认回退后仍运行原先已确认的包。输出目录含 `agent-upgrade-e2e.json` 和浏览器截图。
- 用 `FLEET_UPGRADE_IMAGE_ARM64` 和 `FLEET_UPGRADE_IMAGE_AMD64` 指定其他 Linux 镜像。镜像需含安装脚本所需命令、Bash、curl、procps、util-linux 及账号管理工具。脚本默认在各自镜像中使用 rustc 的 musl 目标编译 [故障程序](../tests/e2e/upgrade-trial.rs)。
- 运行镜像不含 Rust 时，分别用 `FLEET_TEST_BROKEN_AGENT_BIN_ARM64` 和 `FLEET_TEST_BROKEN_AGENT_BIN_AMD64` 指定预编译的对应故障程序。编译时设置 `TRIAL_VERSION` 为目标补丁号加一的测试版本，`TRIAL_FAILURE` 与本轮故障一致。故障包仅用于隔离验收，切勿放入正式分发目录。

#### 在一次性 Ubuntu 虚拟机验证 systemd

默认两端使用 Docker 后台进程。下面示例在 OrbStack 新建两台隔离虚拟机安装 systemd 服务，测试会重启这两台机器，完成后由示例清理。新装上传包仍用 Docker。只在新建且允许销毁的测试机上写入标记，禁止指向现有服务器。若自行提供虚拟机，测试结束会停止并禁用服务，账号、文件和状态保留在测试机内。

```bash
(
  set -eu
  stamp=$(date +%s)
  arm="fh-v033-verify-v038-arm-$stamp"
  amd="fh-v033-verify-v038-amd-$stamp"
  created=()
  cleanup() {
    for machine in "${created[@]}"; do
      orb delete --force "$machine"
    done
  }
  trap cleanup EXIT
  for arch in arm64 amd64; do
    machine="$arm"
    if [ "$arch" = amd64 ]; then machine="$amd"; fi
    orb create --isolated --user fleet --arch "$arch" --memory 3G --cpus 2 ubuntu:24.04 "$machine"
    created+=("$machine")
    orb run -m "$machine" -w /tmp -u root -- sh -ec '
      test "$(cat /proc/1/comm)" = systemd
      apt-get update
      DEBIAN_FRONTEND=noninteractive apt-get install -y curl procps passwd util-linux
      umask 077
      printf farhelm-test-upgrade >/root/.fh-upgrade-disposable
    '
  done
  FLEET_TEST_UPGRADE_VM_ARM64="$arm" FLEET_TEST_UPGRADE_VM_AMD64="$amd" \
    FLEET_TEST_TRIAL_FAILURE=timeout FLEET_UPGRADE_REPORT_DIR="$PWD/.test-output/upgrade-timeout" \
    npm run test:agent:upgrade
)
```
