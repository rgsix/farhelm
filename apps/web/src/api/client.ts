export class ApiError extends Error {
  readonly status: number;
  constructor(
    message: string,
    status = 0,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

type RequestOptions = {
  method?: string;
  body?: unknown;
  idempotencyKey?: string;
  binary?: Blob;
  manifest?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/** No localStorage, cookies, URL tokens, or automatic mutation retries. */
export class ApiClient {
  private token: string | null = null;
  onUnauthorized?: () => void;
  setToken(token: string | null) {
    this.token = token;
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.fetch(path, options);
    if (
      !(response.headers.get("content-type") ?? "").includes("application/json")
    ) {
      throw new ApiError(
        "API 返回了非 JSON 内容，请检查服务端与同源代理配置",
        response.status,
      );
    }
    return (await response.json()) as T;
  }

  async upload<T>(path: string, file: File, manifest: unknown): Promise<T> {
    return this.request<T>(path, { method: "PUT", binary: file, manifest });
  }

  async output(
    path: string,
    limit = 1_048_576,
    options: RequestOptions = {},
  ): Promise<Uint8Array<ArrayBuffer>> {
    const response = await this.fetch(path, options);
    const declared = Number(response.headers.get("content-length"));
    if (declared > limit) {
      await response.body?.cancel();
      throw new ApiError("输出对象超过协议上限");
    }
    if (!response.body) throw new ApiError("输出响应为空");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > limit) {
          await reader.cancel();
          throw new ApiError("输出对象超过协议上限");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  private async fetch(
    path: string,
    options: RequestOptions,
  ): Promise<Response> {
    if (!path.startsWith("/") || path.startsWith("//"))
      throw new ApiError("无效 API 路径");
    const headers = new Headers({
      Accept: "application/json, application/octet-stream",
    });
    const timeout = AbortSignal.timeout(
      options.timeoutMs ?? (options.binary ? 120000 : 15000),
    );
    const requestToken = this.token;
    if (requestToken) headers.set("Authorization", `Bearer ${requestToken}`);
    if (options.body !== undefined)
      headers.set("Content-Type", "application/json");
    if (options.binary) {
      headers.set("Content-Type", "application/octet-stream");
      if (options.manifest !== undefined)
        headers.set("X-Agent-Manifest", JSON.stringify(options.manifest));
    }
    if (options.idempotencyKey)
      headers.set("Idempotency-Key", options.idempotencyKey);
    let response: Response;
    try {
      response = await fetch(`/api/v1${path}`, {
        method: options.method ?? "GET",
        headers,
        body:
          options.binary ??
          (options.body === undefined
            ? undefined
            : JSON.stringify(options.body)),
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: options.signal
          ? AbortSignal.any([options.signal, timeout])
          : timeout,
      });
    } catch {
      throw new ApiError(
        "无法连接 API，或请求超时。命令可能已提交，请使用同一请求重试确认",
      );
    }
    if (!response.ok) {
      let reason = "";
      let blockingActor = "";
      try {
        const body = await response.json();
        if (
          body.error === "SCRIPT_BUSY" &&
          typeof body.active_run?.actor_username === "string"
        )
          blockingActor = body.active_run.actor_username;
        reason =
          typeof body.error === "string"
            ? body.error
            : typeof body.message === "string"
              ? body.message
              : "";
      } catch {
        /* Untrusted error body is optional. */
      }
      // Upgrade confirmation can reject the second factor or password on a valid session.
      const confirmationRejected =
        path === "/system/upgrade" &&
        options.method === "POST" &&
        (reason === "INVALID_CREDENTIALS" || reason === "INVALID_TOTP_CODE");
      // A late response from a previous login must not clear a newer session.
      if (
        response.status === 401 &&
        !confirmationRejected &&
        requestToken &&
        requestToken === this.token
      )
        this.onUnauthorized?.();
      const retryAfterSeconds = Number(response.headers.get("retry-after"));
      const upgradeHints: Record<string, string> = {
        FILE_HTTPS_REQUIRED:
          "此文件操作需要 HTTPS，请通过 HTTPS 管理入口重新访问。",
        FILE_OWNER: "当前 Agent 账号无权修改此对象或所属组",
        FILE_VAULT_MOUNT: "目标与备份区不在同一挂载点，请配置同盘私有存储",
        FILE_VAULT_UNSAFE: "备份区必须由 Agent 账号独占，目录权限为 0700",
        FILE_ATTRIBUTES: "无法无损保留权限、ACL 或扩展属性，已阻止修改",
        FILE_QUOTA: "备份配额不足，请先清理过期内容",
        FILE_CANCELLED: "已取消提交",
        FILE_CONFIRM_NAME: "请输入目标名称确认操作",
        FILE_LOCKED: "请先解除备份锁定",
        FILE_PROTECTED: "此路径受保护，不能访问",
        FILE_OVERLAP: "目录与已有授权范围重叠，或已达到目录上限",
        FILE_NOT_FOUND: "文件或目录不存在，请刷新",
        FILE_WRITE_UNAVAILABLE:
          "Agent 账号不能在此目录安全上传，请检查写权限及文件系统支持",
        FILE_ACCESS_DENIED: "主机拒绝访问，请核对 Agent 账号权限",
        FILE_UNSUPPORTED: "主机无法提供安全的文件访问能力",
        FILE_AGENT_UPDATE_REQUIRED:
          "请升级到支持该文件操作的 Agent，检查执行开关、Linux 内核和代理握手头",
        FILE_CHANGED: "文件、目录或授权已变化，请刷新后再试",
        FILE_POLICY_RESTORES_DEFAULT:
          "该变更会清空部分成员的最后一条目录限制，使其恢复默认访问服务器根目录（/），请确认后再保存",
        FILE_BUSY: "设备繁忙或并发已满，请稍后再试",
        FILE_FORMAT: "无法安全预览此格式，请选择 UTF-8 文本或支持的图片",
        FILE_EXISTS: "已有同名文件，未覆盖原文件",
        FILE_NO_SPACE: "写入失败，请检查剩余空间、inode 和配额",
        FILE_LIMIT: "文件或请求超过限制",
        FILE_INTEGRITY: "文件大小或校验值不符，已中止",
        FILE_UNKNOWN: "提交结果待确认，请先核实原任务",
        TERMINAL_CREATION_COOLDOWN:
          Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0
            ? `禁止频繁创建和关闭连接会话。请在 ${retryAfterSeconds} 秒后重试。`
            : "禁止频繁创建和关闭连接会话。请稍后重试。",
        INVALID_TOTP_CODE: "验证码无效或已使用，请等待新动态码或检查恢复码。",
        MFA_CHALLENGE_EXPIRED: "两步验证已失效，请重新登录。",
        TOTP_SETUP_EXPIRED: "绑定请求已过期，请重新获取密钥。",
        TOTP_ALREADY_ENABLED: "两步验证已开启，请重新打开设置。",
        TOTP_NOT_ENABLED: "两步验证尚未开启，请刷新后重试。",
        CURRENT_PASSWORD_INCORRECT: "当前密码不正确，请重新输入。",
        PASSWORD_CHANGE_REQUIRED:
          "请先在网页完成首次密码修改，再使用平台功能或 SSH 入口。",
        DEPLOYMENT_REVISION_CONFLICT:
          "运行设置已被其他管理员修改，请刷新后重新编辑。",
        SCRIPT_BUSY: blockingActor
          ? `此操作已被 ${blockingActor} 的任务占用，请查看按钮上的执行信息。`
          : "此操作正在执行或等待核对。",
        SCRIPT_REVIEW_NOT_ALLOWED: "只能解除结果待核对的任务，请刷新执行状态。",
        SCRIPT_AGENT_TIMEOUT_UNSUPPORTED:
          "此设备需要升级 Agent 才能执行不限时或超过 60 分钟的操作。",
        SCRIPT_AGENT_UPDATE_REQUIRED: "此设备需要升级到支持逐行交互的 Agent。",
        SCRIPT_INPUT_CLOSED: "此任务已经停止接收输入。",
        SCRIPT_LINE_NOT_ACCEPTED: "这行回答未发送，任务状态或回答序号已改变。",
        SCRIPT_IO_UNAVAILABLE: "设备输入通道暂不可用。",
        INVALID_SCRIPT_LINE: "每次只能发送一行，最多 1024 字节。",
        SCRIPT_CHANGED: "按钮配置已改变，请刷新操作台再试。",
        SCRIPT_MANAGE_DENIED: "当前账号没有这台设备的操作台配置权限。",
        SCRIPT_ACCESS_DENIED: "当前账号没有此按钮的执行权限。",
        SCRIPT_NAME_EXISTS: "本设备已经有同名按钮。",
        INVALID_DEVICE_SCRIPT: "请填写按钮名称和脚本，脚本最多 8192 字节。",
        SCRIPT_LIMIT: "每台设备最多配置 64 个操作按钮。",
        SCRIPT_SSH_LIMIT: "SSH 脚本正在执行的数量已达上限。",
        DEPLOYMENT_ACTIVE_TASKS: "有尚未结束的命令任务，请等待完成后再切换。",
        DEPLOYMENT_ACTIVE_TERMINALS:
          "有活跃终端，请先正常退出终端，再刷新并应用设置。",
        DEPLOYMENT_APPLYING: "运行设置正在切换或等待确认，请稍后重试。",
        DEPLOYMENT_HTTPS_NOT_READY: "没有可用的 HTTPS 证书，原配置已保留。",
        DEPLOYMENT_CERTIFICATE_HOST_MISMATCH:
          "HTTPS 证书不包含当前入口地址，请使用证书对应的域名。",
        DEPLOYMENT_WEB_NOT_READY: "未找到网页文件，请先部署前端构建产物。",
        DEPLOYMENT_CONFIG_NOT_READY:
          "部署条件不满足，请检查监听配置；关闭全部网页与 Agent 通道时必须保留 SSH 入口。",
        AGENT_HTTPS_REQUIRED: "Agent 请连接独立 HTTPS 入口；网页可使用 HTTP。",
        AGENT_ENDPOINT_SYNC_REQUIRED:
          "仍有 Agent 使用旧网页入口，请先在 Agent 接入设置中同步独立 HTTPS 地址。",
        CONFIRM_WEB_DISABLE_REQUIRED: "请先保存恢复命令并确认关闭网页管理。",
        INVALID_HISTORY_QUERY: "历史筛选条件无效，请核对时间范围和状态。",
        INVALID_HISTORY_CURSOR: "历史分页已失效，请返回首页重新查询。",
        DEVICE_GROUP_SIZE_LIMIT:
          "每个设备组最多包含 1000 台设备，请缩小选择范围。",
        EMPTY_TAG_SELECTION: "请选择设备和标签。",
        TASK_OWNER_REQUIRED:
          "只能取消本人创建的任务；管理员可取消其他人的任务。",
        SERVICE_PERMISSION_DEPENDENCY:
          "查看日志或操作服务需先授予查看服务权限。",
        SERVICE_AGENT_UPDATE_REQUIRED:
          "当前 Agent 暂不支持服务管理，请升级到 v0.3.3 或更高版本。",
        SERVICE_SNAPSHOT_EXPIRED: "服务快照已过期，请刷新列表。",
        SSH_SNAPSHOT_REQUIRED: "请先手动采集最新 SSH 快照。",
        SERVICE_BUSY: "服务正在处理其他请求，请稍后刷新。",
        SERVICE_TIMEOUT: "读取服务超时，请稍后重试。",
        SERVICE_READ_FAILED:
          "无法读取服务，请检查 systemd、系统总线和运行账号权限。",
        SYSTEMD_UNAVAILABLE: "此设备未运行受支持的 systemd 或缺少相关工具。",
        SERVICE_NOT_FOUND: "服务不存在或已被移除。",
        SERVICE_CHANGED: "服务、配置或授权已变化，请刷新后重新确认。",
        SERVICE_POLICY_RESTORES_DEFAULT:
          "该变更会清空部分成员的最后一条服务限制，使其恢复默认服务控制范围，请确认后再保存。",
        SERVICE_PROTECTED: "该服务受保护或无法核实当前身份。",
        SERVICE_LOG_DENIED: "没有读取此服务日志所需的授权或主机权限。",
        SERVICE_LOG_UNAVAILABLE: "当前设备不支持服务日志。",
        SERVICE_CURSOR_EXPIRED: "日志已轮转、实例变化或游标过期，请重新查询。",
        SERVICE_OUTPUT_LIMIT: "服务数据超过单次读取上限。",
        SERVICE_CONTROL_UNAVAILABLE: "当前连接不支持服务操作，或设备正在升级。",
        SERVICE_CONFIRMATION_EXPIRED: "服务操作确认已过期，请重新核验。",
        PROCESS_PERMISSION_DEPENDENCY:
          "请按查看进程、请求结束、强制结束的顺序授予权限。",
        PROCESS_AGENT_UPDATE_REQUIRED:
          "当前 Agent 不支持进程快照，请升级 Agent。",
        PROCESS_READ_FAILED: "读取失败，请检查 Linux /proc 的可见范围。",
        AGENT_OFFLINE: "Agent 离线，请等待设备重新上线。",
        PROCESS_CONTROL_UNAVAILABLE:
          "当前 Agent 无法安全操作进程，可能正在升级或未启用执行。",
        PROCESS_PROTECTED: "进程受保护或运行账号不匹配。",
        PROCESS_TARGET_CHANGED: "进程身份已变化或安全核验未通过，未发送信号。",
        PROCESS_CONFIRMATION_EXPIRED: "本次确认已失效，请重新核验。",
        PROCESS_TERM_REQUIRED: "请先核实正常结束后的进程状态。",
        PROCESS_PID_MISMATCH: "输入的 PID 与选中进程不一致。",
        PROCESS_BUSY: "进程采集繁忙，请稍后重试。",
        PROCESS_TIMEOUT: "进程采集超时，请重新刷新。",
        SNAPSHOT_EXPIRED: "进程快照已过期，请重新采集。",
        PROCESS_GONE: "原进程已退出或实例已变化。",
        PAGE_TOO_LARGE: "当前页超过通信上限，请减少每页条数。",
        TASK_READ_PERMISSION_REQUIRED: "请先授予查看本人任务权限。",
        AUDIT_READ_PERMISSION_REQUIRED: "请先授予查看本人操作审计权限。",
        RECORDING_READ_PERMISSION_REQUIRED:
          "查看他人会话与录制需要先授予查看本人会话与录制。",
        INVALID_PASSWORD_POLICY:
          "密码至少 8 个字符，必须同时包含英文字母和数字。",
        ACCESS_NAME_EXISTS: "该账号、角色或用户组名称已存在",
        ACCESS_REVISION_CONFLICT:
          "ACCESS_REVISION_CONFLICT：配置已被其他操作修改，请刷新后重新编辑",
        LAST_ADMIN_REQUIRED: "必须保留至少一个启用的管理员账号",
        SELF_ADMIN_REQUIRED: "不能停用当前账号或移除自己的管理员权限",
        BUILTIN_ROLE_READ_ONLY: "内置角色不可修改或删除，请创建自定义角色",
        ROLE_IN_USE: "角色仍被用户或用户组使用，请先取消分配",
        UNKNOWN_ACCESS_REFERENCE: "所选角色、用户组或设备已不存在，请刷新列表",
        INVALID_USERNAME:
          "账号只能包含字母、数字、点、下划线、@ 和短横线，并以字母或数字开头",
        DEVICE_READ_PERMISSION_REQUIRED: "请同时选择查看设备权限",
        METRICS_BUSY: "同时采集的设备已达上限，请稍后再试。",
        METRICS_COLLECTION_TIMEOUT: "资源采集超时，请检查 SSH 连接。",
        METRICS_OUTPUT_LIMIT: "采集结果超过资源快照大小限制。",
        METRICS_COLLECTION_FAILED:
          "资源采集失败，请检查设备的 Linux 系统信息和读取权限。",
        SSH_HOST_KEY_MISMATCH: "SSH 主机指纹不匹配，请核对接入配置。",
        SSH_AUTH_FAILED: "SSH 认证失败，请检查接入凭据。",
        SSH_CONNECT_FAILED: "无法连接设备 SSH。",
        SSH_NETWORK_ENDPOINT_REQUIRED: "缺少当前网络策略需要的 SSH 地址。",
        SSH_NOT_CONFIGURED: "设备尚未配置 SSH 接入。",
        DEVICE_CONNECTION_CHANGED: "接入配置已变化，请刷新后重试。",
        ACCESS_ENTRY_LIMIT: "已达到用户、角色或用户组数量上限",

        AGENT_RELEASE_CONFLICT:
          "该版本和架构已有不同的安装包，请使用新的版本号",
        AGENT_PACKAGE_SIZE: "安装包大小与版本清单不一致",
        AGENT_PACKAGE_ARCH: "请选择版本清单对应架构的 Linux Agent 安装包",
        AGENT_PACKAGE_DIGEST: "安装包校验失败，请重新选择与清单配套的文件",
        AGENT_PACKAGE_PROTOCOL: "安装包不支持当前升级协议",
        INVALID_AGENT_MANIFEST: "版本清单不是有效的 JSON 文件",
        AGENT_UPLOAD_BUSY: "有其他安装包正在上传，请稍后重试",
        AGENT_UPGRADE_IN_PROGRESS:
          "设备正在升级，现有操作结束后自动切换，请稍后重试",
        AGENT_UPGRADE_NOT_SUPPORTED:
          "所选设备尚不支持远程升级，请先更新基础程序",
        AGENT_RELEASE_CHANGED: "发布版本已更新，请刷新升级状态后重新选择",
        AGENT_DOWNGRADE_NOT_ALLOWED: "设备版本高于已发布版本，不能降级",
      };
      if (upgradeHints[reason])
        throw new ApiError(upgradeHints[reason], response.status, reason);
      const hints: Record<number, string> = {
        401: "登录已失效或凭据错误",
        403: "无权进行此操作",
        404: "资源不存在或无权查看",
        409: "请求冲突，请核对原任务",
        429: "请求过于频繁，请稍后重试",
      };
      throw new ApiError(
        `${hints[response.status] ?? `API 请求失败 (${response.status})`}${reason ? `：${reason.slice(0, 240)}` : ""}`,
        response.status,
        reason || undefined,
      );
    }
    return response;
  }
}
export const api = new ApiClient();
