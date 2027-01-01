#!/usr/bin/env python3
"""Farhelm API and terminal client; secrets are read inside the process."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import ssl
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

TERMINAL = {"SUCCEEDED", "FAILED", "TIMED_OUT", "CANCELLED", "EXPIRED", "UNKNOWN"}
MAX_RESPONSE = 16 * 1024 * 1024


class ClientError(Exception):
    pass


BLOCK = 1024 * 1024
DEVICE = r"/devices/[^/]+"
KEYED_POST = re.compile(
    r"/commands|" + DEVICE + r"/(?:services/[^/]+/control|processes/[^/]+/terminate"
    r"|docker/containers/[^/]+/actions|docker/stacks(?:/[^/]+/(?:actions|rollback))?"
    r"|files/operations)"
)
CHUNK_PUT = re.compile(DEVICE + r"/files/(?:transfers/[^/]+/chunks|edits/stage/[^/]+)/[0-9]+")


def check_key(method, path, body, key):
    required = (
        (method == "POST" and KEYED_POST.fullmatch(path))
        or (method == "PUT" and re.fullmatch(DEVICE + r"/docker/stacks/[^/]+", path))
        or (method == "POST" and re.fullmatch(DEVICE + r"/files/transfers", path)
            and isinstance(body, dict) and body.get("direction") == "upload")
    )
    if required and not key:
        raise ClientError("此操作必须提供 --idempotency-key；结果未知时先核实原请求")
    if key is not None:
        if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", key):
            raise ClientError("幂等键只允许字母、数字及 _.:-，长度 1–128")
        if required and re.match(DEVICE + r"/files/", path) and len(key) < 8:
            raise ClientError("文件操作 --idempotency-key 至少需要 8 个字符")


def esc(value):
    if not value or value in (".", ".."):
        raise ClientError("资源 ID 不能为空或相对路径")
    return urllib.parse.quote(value, safe="")


def local_bytes(path, limit):
    try:
        with Path(path).expanduser().open("rb") as stream:
            data = stream.read(limit + 1)
    except OSError:
        raise ClientError("无法读取本地输入文件") from None
    if len(data) > limit:
        raise ClientError(f"输入文件超过 {limit} 字节")
    return data


def utf8(data):
    try:
        return data.decode("utf-8")
    except UnicodeError:
        raise ClientError("输入文件必须为 UTF-8") from None


def relative_route(path):
    # Decode literals without splitting a percent-encoded ID into new segments.
    return "/".join(urllib.parse.unquote(s).replace("/", "%2F") for s in path.split("/"))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ClientError("平台返回重定向；请核实 FARHELM_URL，凭据未转发到新地址")


class Client:
    def __init__(self):
        self.base = os.environ.get("FARHELM_URL", "").rstrip("/")
        parsed = urllib.parse.urlsplit(self.base)
        if (parsed.scheme not in {"http", "https"} or not parsed.hostname
                or parsed.username is not None or parsed.password is not None
                or parsed.query or parsed.fragment or self.base.endswith("/api/v1")
                or any(ord(c) < 33 for c in self.base)):
            raise ClientError("FARHELM_URL 应填写平台网页地址，不包含账号、查询参数或 /api/v1")
        secret_file = os.environ.get("FARHELM_API_TOKEN_FILE")
        try:
            if secret_file:
                with Path(secret_file).expanduser().open(encoding="utf-8") as stream:
                    self.secret = stream.read(4096).strip()
            else:
                self.secret = os.environ.get("FARHELM_API_TOKEN", "").strip()
        except (OSError, UnicodeError):
            raise ClientError("无法读取 FARHELM_API_TOKEN_FILE") from None
        if not re.fullmatch(r"fh_api_[A-Za-z0-9_-]{43}", self.secret):
            raise ClientError("请配置有效的 FARHELM_API_TOKEN_FILE 或 FARHELM_API_TOKEN")
        try:
            self.context = ssl.create_default_context(cafile=os.environ.get("FARHELM_CA_FILE") or None)
        except (OSError, ssl.SSLError):
            raise ClientError("无法加载 FARHELM_CA_FILE") from None
        self.opener = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=self.context))

    def request(self, method, path, body=None, key=None, raw=False, timeout=30):
        parsed = urllib.parse.urlsplit(path)
        if (not path.startswith("/") or path.startswith("//") or parsed.scheme
                or parsed.netloc or parsed.fragment or "\\" in path
                or any(ord(c) < 32 for c in path)
                or any(p in {".", ".."} for p in urllib.parse.unquote(parsed.path).split("/"))):
            raise ClientError("接口路径必须是 /devices 等相对 API 路径")
        route = relative_route(parsed.path)
        check_key(method, route, body, key)
        if (re.fullmatch(DEVICE + r"/files/(?!roots$|list$|stat$|storage$).+", route)
                and urllib.parse.urlsplit(self.base).scheme != "https"):
            raise ClientError("文件内容和变更需要 HTTPS")
        headers = {"Authorization": "Bearer " + self.secret, "Accept": "application/json, application/octet-stream", "User-Agent": "Farhelm-Skill/1"}
        if key:
            headers["Idempotency-Key"] = key
        encoded = None
        if isinstance(body, bytes):
            encoded = body
            headers["Content-Type"] = "application/octet-stream"
        elif body is not None:
            encoded = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + "/api/v1" + path, data=encoded, headers=headers, method=method)
        try:
            with self.opener.open(req, timeout=timeout) as response:
                data = response.read(MAX_RESPONSE + 1)
                if len(data) > MAX_RESPONSE:
                    raise ClientError("响应过大，请缩小查询或分页读取")
                if raw:
                    return data
                if response.headers.get_content_type() != "application/json":
                    raise ClientError("返回非 JSON 内容，请核实网页入口及 API 代理配置")
                return json.loads(data)
        except urllib.error.HTTPError as e:
            code = "REQUEST_FAILED"
            try:
                value = json.loads(e.read(4096)).get("error", "")
                if isinstance(value, str) and re.fullmatch(r"[A-Z0-9_]{1,100}", value):
                    code = value
            except (ValueError, AttributeError):
                pass
            message = f"HTTP {e.code}: {code}"
            if e.code == 429 and code == "TERMINAL_CREATION_COOLDOWN":
                retry_after = e.headers.get("Retry-After", "")
                wait = (
                    f"请在 {retry_after} 秒后重试。"
                    if re.fullmatch(r"[1-9][0-9]{0,2}", retry_after)
                    else "请稍后重试。"
                )
                message += f"。禁止频繁创建和关闭连接会话。{wait}"
            raise ClientError(message) from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise ClientError("网络或证书校验失败；写操作结果可能未知，请核实后再操作，勿盲目重试") from None
        except (ValueError, UnicodeError):
            raise ClientError("响应不是有效 JSON") from None


# A single table drives the positional IDs and paths of the read commands.
DOCKER = "/devices/{device}/docker/"
READS = {
    "host-config": "/devices/{device}/host-config",
    "docker-env": DOCKER + "environment",
    "docker-containers": DOCKER + "containers",
    "docker-container": DOCKER + "containers/{container_id}",
    "docker-logs": DOCKER + "containers/{container_id}/logs",
    "docker-images": DOCKER + "images",
    "docker-networks": DOCKER + "networks",
    "docker-volumes": DOCKER + "volumes",
    "docker-daemon-config": DOCKER + "daemon-config",
    "docker-registries": "/docker/registries",
    "docker-templates": "/docker/templates",
    "docker-template": "/docker/templates/{template_id}",
    "docker-stacks": "/docker/stacks",
    "docker-stack": DOCKER + "stacks/{stack_id}",
    "certs": "/cert-center/certificates",
    "cert": "/cert-center/certificates/{cert_id}",
    "https-sites": "/cert-center/sites",
}


def operations(sub):
    reads = {}
    for name, path in READS.items():
        cmd = reads[name] = sub.add_parser(name)
        for field in re.findall(r"{(\w+)}", path):
            cmd.add_argument(field)
    for name in ("docker-containers", "docker-templates", "docker-stacks", "certs", "https-sites"):
        reads[name].add_argument("--q")
    reads["docker-containers"].add_argument("--state")
    reads["docker-containers"].add_argument("--project")
    logs = reads["docker-logs"]
    logs.add_argument("--tail", type=int, choices=range(1, 2001), default=200, metavar="1..2000")
    logs.add_argument("--since", type=int, help="Unix 时间戳（秒）")
    logs.add_argument("--timestamps", action="store_const", const="true")
    reads["docker-templates"].add_argument("--category", choices=("web", "database", "storage", "monitoring", "custom"))
    reads["docker-templates"].add_argument("--source", choices=("builtin", "custom"))
    reads["docker-stack"].add_argument("--revision", type=int)
    reads["docker-stacks"].add_argument("--device", dest="device_id")
    reads["https-sites"].add_argument("--device", dest="device_id")
    reads["https-sites"].add_argument("--cert", dest="cert_id")
    reads["certs"].add_argument("--source", choices=("manual", "acme_dns"))
    reads["certs"].add_argument("--status", choices=("pending", "valid", "issuing", "renewing", "expiring", "expired", "error"))

    def device_command(name, keyed=True):
        cmd = sub.add_parser(name)
        cmd.add_argument("device")
        if keyed:
            cmd.add_argument("--idempotency-key", required=True)
        return cmd

    container = device_command("docker-container-action")
    container.add_argument("container_id")
    container.add_argument("--operation", required=True, choices=("start", "stop", "restart", "remove"))
    container.add_argument("--force", action="store_true")
    for mode in ("deploy", "update", "action", "rollback"):
        stack = device_command("docker-stack-" + mode)
        if mode == "deploy":
            stack.add_argument("--name", required=True)
        else:
            stack.add_argument("stack_id")
            stack.add_argument("--revision", required=True, type=int, help="当前栈的 revision")
        if mode in ("deploy", "update"):
            stack.add_argument("--compose-file", required=mode == "deploy")
            stack.add_argument("--description")
            stack.add_argument("--registry-id", action="extend", nargs="+")
            stack.add_argument("--env-file", help="非敏感 KEY=VALUE 文件")
            stack.add_argument("--secret-env-file", help="敏感 KEY=VALUE 文件")
            if mode == "update":
                stack.add_argument("--keep-secret", action="append", metavar="KEY")
        elif mode == "action":
            stack.add_argument("--operation", required=True, choices=("deploy", "pull_up", "restart", "stop", "down"))
            stack.add_argument("--remove-volumes", action="store_true")
            stack.add_argument("--delete-stack", action="store_true")
        else:
            stack.add_argument("--target-revision", type=int, required=True)

    service = device_command("service-action")
    service.add_argument("unit")
    service.add_argument("--operation", required=True, choices=("start", "stop", "restart", "reload"))
    service.add_argument("--revision", required=True, help="服务详情返回的版本摘要")
    service.add_argument("--reason", required=True)
    service.add_argument("--confirm-unit", help="停止时再次输入完整单元名")
    process = device_command("process-terminate")
    process.add_argument("ref")
    process.add_argument("--signal", choices=("Term", "Kill"), default="Term")
    process.add_argument("--previous", help="Kill 需要前次 Term 任务 ID")
    process.add_argument("--confirm-pid", type=int)
    process.add_argument("--reason", required=True)
    alert = sub.add_parser("alert-action")
    alert.add_argument("id")
    alert.add_argument("--operation", required=True, choices=("acknowledge", "comments", "resolve", "silence"))
    alert.add_argument("--revision", required=True, type=int)
    alert.add_argument("--note")
    alert.add_argument("--ends-at", type=int, help="静默结束时间（Unix 毫秒）")
    net = device_command("network-diagnostics", keyed=False)
    net.add_argument("--run", help="查询指定诊断 ID")
    net.add_argument("--kind", choices=("probe", "health"))
    net.add_argument("--target")
    net.add_argument("--revision", type=int)
    for name in ("file-download", "file-write"):
        edit = name == "file-write"
        file = device_command(name, keyed=edit)
        file.add_argument("--root", required=True)
        file.add_argument("--path", required=True)
        file.add_argument("--revision", type=int, required=edit, help="目录授权版本")
        file.add_argument("--version", required=edit, help="文件版本摘要")
        if edit:
            file.add_argument("--content-file", required=True, help="覆盖已有文件的 UTF-8 文本")
        else:
            file.add_argument("--output", required=True, help="本地新文件，不覆盖已有文件")


def read_resource(client, args):
    fields = vars(args).copy()
    path = READS[fields.pop("command")]
    ids = {name: esc(fields.pop(name)) for name in re.findall(r"{(\w+)}", path)}
    path = path.format(**ids)
    revision = fields.pop("revision", None)
    if revision is not None:
        path += "/revisions/" + str(revision)
    query = urllib.parse.urlencode({k: v for k, v in fields.items() if v is not None})
    return client.request("GET", path + ("?" + query if query else ""))


# Mirror compose-config.ts so common credentials never silently enter the plain file.
SENSITIVE_KEY = re.compile(
    r"PASS|PWD|SECRET|TOKEN|KEY|CREDENTIAL|AUTH|PRIVATE|COOKIE|DSN|CONN(?:ECTION)?_?STR(?:ING)?"
    r"|(?:DATABASE|DB|REDIS|MONGO(?:DB)?|POSTGRES(?:QL)?|PG|MYSQL|MARIADB|AMQP|RABBITMQ|BROKER|JDBC|SQLALCHEMY)_(?:URL|URI)", re.I)
SENSITIVE_VALUE = re.compile(
    r"://[^/\s@]+@|(?:^|[;&?\s])(?:password|passwd|pwd|secret|token|access_token|api_key|apikey|auth)=[^\s;&]+"
    r"|^\s*(?:bearer|basic)\s+\S+|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----", re.I)


def stack_env(args):
    items = {}

    def add(key, **fields):
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", key) or key in items:
            raise ClientError("环境变量名错误或重复，请核对文件和 --keep-secret")
        items[key] = {"key": key, **fields}

    for filename, secret in ((args.env_file, False), (args.secret_env_file, True)):
        if filename is None:
            continue
        for line in utf8(local_bytes(filename, BLOCK)).split("\n"):
            line = line.removesuffix("\r")
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            key, sep, value = line.partition("=")
            if not sep or "\0" in value or "\r" in value:
                raise ClientError("环境文件每行需要一个 KEY=VALUE")
            if not secret and (SENSITIVE_KEY.search(key) or SENSITIVE_VALUE.search(value)):
                raise ClientError("敏感环境变量必须放入 --secret-env-file")
            add(key, value=value, secret=secret)
    for key in getattr(args, "keep_secret", None) or []:
        add(key, keep=True, secret=True)
    if not items:
        raise ClientError("环境变量列表为空，拒绝意外清空栈配置")
    return list(items.values())


def docker_write(client, args):
    base = DOCKER.format(device=esc(args.device))
    body = {"v": 1}
    method = "POST"
    if args.command == "docker-container-action":
        path = base + "containers/" + esc(args.container_id) + "/actions"
        body["operation"] = args.operation
        if args.force:
            if args.operation != "remove":
                raise ClientError("--force 仅适用于 remove")
            body["force"] = True
    else:
        path = base + "stacks"
        if args.command != "docker-stack-deploy":
            path += "/" + esc(args.stack_id)
        if args.command in ("docker-stack-deploy", "docker-stack-update"):
            if args.command == "docker-stack-update":
                method = "PUT"
                body["revision"] = args.revision
            else:
                body["name"] = args.name
            if args.compose_file is not None:
                body["compose_yaml"] = utf8(local_bytes(args.compose_file, 256 * 1024))
            if args.description is not None:
                body["description"] = args.description
            if args.registry_id:
                body["registry_ids"] = args.registry_id
            # Omission preserves all env. When supplied the server replaces the whole list.
            if args.env_file is not None or args.secret_env_file is not None or getattr(args, "keep_secret", None):
                body["env"] = stack_env(args)
        else:
            # actions/rollback reject revision in the JSON body. Check it just before POST.
            if args.command == "docker-stack-rollback":
                suffix = "/rollback"
                body["target_revision"] = args.target_revision
            else:
                suffix = "/actions"
                body["operation"] = args.operation
                for field in ("remove_volumes", "delete_stack"):
                    if getattr(args, field):
                        if args.operation != "down":
                            raise ClientError("仅 down 可以删除卷或服务栈")
                        body[field] = True
            if client.request("GET", path)["stack"]["revision"] != args.revision:
                raise ClientError("栈版本已变化，请重新检查后再操作")
            path += suffix
    return client.request(method, path, body, args.idempotency_key)


def valid_unit(unit):
    return ".." not in unit and re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_@.:-]{0,191}\.service", unit)


def control(client, args):
    base = "/devices/" + esc(args.device)
    submit = {"v": 1, "reason": args.reason}
    if args.command == "service-action":
        if not valid_unit(args.unit):
            raise ClientError("需要完整、精确的 .service 单元名")
        path = base + "/services/" + esc(args.unit)
        if args.operation == "stop":
            if args.confirm_unit != args.unit:
                raise ClientError("停止服务需要 --confirm-unit 再次指定同一单元")
            submit["confirm_unit"] = args.unit
        elif args.confirm_unit is not None:
            raise ClientError("--confirm-unit 仅适用于 stop")
        prepare = {"v": 1, "operation": args.operation, "revision": args.revision}
        submit["operation"] = args.operation
        action = "/control"
    else:
        if not re.fullmatch(r"[a-f0-9]{32}", args.ref):
            raise ClientError("需要 32 位小写十六进制实例引用")
        path = base + "/processes/" + esc(args.ref)
        prepare = {"v": 1, "signal": args.signal}
        submit["signal"] = args.signal
        if args.signal == "Kill":
            if not args.previous or not args.confirm_pid:
                raise ClientError("Kill 必须指定 --previous 和 --confirm-pid")
            prepare["previous"] = args.previous
            submit["confirm_pid"] = args.confirm_pid
        elif args.previous is not None or args.confirm_pid is not None:
            raise ClientError("--previous 和 --confirm-pid 仅适用于 Kill")
        action = "/terminate"
    check_key("POST", path + action, submit, args.idempotency_key)
    pin = client.request("POST", path + "/prepare", prepare)
    if args.command == "service-action":
        if pin["operation"] != args.operation or pin["unit"] != args.unit:
            raise ClientError("服务预检目标不一致")
    elif (pin["signal"] != args.signal or pin["row"]["ref"] != args.ref
          or (args.signal == "Kill" and pin["row"]["pid"] != args.confirm_pid)):
        raise ClientError("进程预检目标不一致")
    submit["confirmation"] = pin["confirmation"]
    return submit_once(client, path + action, submit, args.idempotency_key, pin["task_id"])


def submit_once(client, path, body, key, identifier):
    try:
        return client.request("POST", path, body, key)
    except ClientError as error:
        raise ClientError(f"{error}；请核实预检 ID {identifier} 的状态，勿重复提交") from None


def alert_action(client, args):
    body = {"v": 1, "revision": args.revision}
    if args.operation == "comments" and not (args.note or "").strip():
        raise ClientError("comments 需要 --note")
    if args.note is not None:
        body["note"] = args.note
    if (args.operation == "silence") != (args.ends_at is not None):
        raise ClientError("仅 silence 必须提供 --ends-at（Unix 毫秒）")
    if args.ends_at is not None:
        body["ends_at"] = args.ends_at
    return client.request("POST", "/alerts/" + esc(args.id) + "/" + args.operation, body)


def diagnostics(client, args):
    path = "/devices/" + esc(args.device) + "/network/diagnostics"
    if args.kind is None and args.target is None and args.revision is None:
        return client.request("GET", path + ("/" + esc(args.run) if args.run is not None else ""))
    if args.run is not None or not args.kind or not args.target or not args.revision:
        raise ClientError("发起诊断需同时指定 --kind、--target、--revision，不能指定 --run")
    return client.request("POST", path, {"v": 1, "kind": args.kind, "target": args.target, "revision": args.revision})


def file_download(client, args):
    path = "/devices/" + esc(args.device) + "/files"
    target = Path(args.output).expanduser()
    if os.path.lexists(target):
        raise ClientError("下载目标已存在，拒绝覆盖")
    body = {"v": 1, "root_id": args.root, "path": args.path}
    entry = client.request("POST", path + "/stat", body)["entry"]
    if args.version is not None and entry["version"] != args.version:
        raise ClientError("文件已变化，请重新检查版本")
    size = entry["size"]
    if not 0 <= size <= 512 * BLOCK:
        raise ClientError("文件超出下载范围")
    body.update(direction="download", version=entry["version"], size=size)
    if args.revision is not None:
        body["revision"] = args.revision
    # Link a private file into place only after verification. Never replace a concurrent writer.
    with tempfile.NamedTemporaryFile(dir=target.parent) as out:
        transfer = client.request("POST", path + "/transfers", body)
        if transfer["status"] != "active" or transfer["size"] != size:
            raise ClientError("下载未能开始")
        url = path + "/transfers/" + esc(transfer["id"])
        digest = hashlib.sha256()
        for offset in range(0, size, BLOCK):
            data = client.request("GET", url + "/chunks/" + str(offset // BLOCK), raw=True)
            if len(data) != min(BLOCK, size - offset):
                raise ClientError("下载分块长度不一致")
            out.write(data)
            digest.update(data)
        out.flush()
        result = client.request("POST", url + "/commit", {"v": 1, "sha256": digest.hexdigest()})
        if result["status"] != "done" or result["sha256"] != digest.hexdigest():
            raise ClientError("下载摘要未确认，未保存文件")
        os.link(out.name, target)
        return result


def file_write(client, args):
    path = "/devices/" + esc(args.device) + "/files"
    ops = path + "/operations"
    check_key("POST", ops, None, args.idempotency_key)
    data = local_bytes(args.content_file, BLOCK // 2)
    if "\0" in utf8(data):
        raise ClientError("只能编辑 UTF-8 文本")
    scope = {"v": 1, "root_id": args.root, "revision": args.revision}
    original = client.request("POST", path + "/edits/open", {
        **scope, "path": args.path, "version": args.version,
    })
    if original["version"] != args.version or original["path"] != args.path:
        raise ClientError("文件版本或路径已变化")
    digest = hashlib.sha256(data).hexdigest()
    stage = path + "/edits/stage"
    staged = client.request("POST", stage, {
        **scope, "op": "edit", "size": len(data), "sha256": digest,
    })
    uploaded = client.request("PUT", stage + "/" + esc(staged["id"]) + "/0", data)
    if uploaded["offset"] != len(data):
        raise ClientError("暂存长度不一致")
    plan = {"op": "edit", "path": args.path, "version": args.version, "original": original["sha256"],
            "stage": staged["id"], "size": len(data), "digest": digest}
    pin = client.request("POST", ops + "/prepare", {**scope, "plan": plan}, timeout=135)
    body = {"v": 1, "id": pin["id"], "confirmation": pin["confirmation"]}
    return submit_once(client, ops, body, args.idempotency_key, pin["id"])


def parser():
    p = argparse.ArgumentParser(description="Farhelm API（凭据仅从环境或文件读取）")
    sub = p.add_subparsers(dest="command", required=True)
    operations(sub)
    sub.add_parser("me")
    sub.add_parser("devices")
    listing = sub.add_parser("alerts", help="查询获授权的当前告警或已结束记录")
    for field in ("device", "group", "kind", "q"):
        listing.add_argument("--" + field)
    listing.add_argument("--history", action="store_true")
    listing.add_argument("--disposition", choices=("recovered", "resolved", "rule_changed", "target_removed"))
    listing.add_argument("--severity", choices=("warning", "critical"))
    listing.add_argument("--range", choices=("24h", "7d", "30d", "90d"))
    listing.add_argument("--page", type=int)
    listing.add_argument("--limit", type=int)
    sub.add_parser("alert", help="查询告警详情和最近事件").add_argument("id")
    overview = sub.add_parser("alert-overview", help="查看授权范围内的告警概览")
    overview.add_argument("--range", choices=("24h", "7d", "30d"), default="24h")
    for kind in ("network", "listeners", "connections", "network-history"):
        net = sub.add_parser(kind, help="读取设备网络状态、监听、连接统计或历史")
        net.add_argument("device")
        if kind == "network-history":
            net.add_argument("--range", choices=["15m", "1h", "24h", "7d"], default="1h")
        elif kind in ("listeners", "connections"):
            net.add_argument("--collect-ssh", action="store_true")
            net.add_argument("--port", type=int)
            net.add_argument("--protocol", choices=["tcp", "udp"])
            net.add_argument("--family", choices=["4", "6"])
            net.add_argument("--snapshot")
            net.add_argument("--page", type=int)
            net.add_argument("--limit", type=int, choices=[20, 50, 100])
            if kind == "listeners":
                net.add_argument("--q")
                net.add_argument("--scope", choices=["loopback", "wildcard", "specific"])
            else:
                net.add_argument("--state")
                group = net.add_mutually_exclusive_group()
                group.add_argument("--summary", action="store_true")
                group.add_argument("--processes", action="store_true")
    for kind in ("system", "metrics"):
        info = sub.add_parser(kind, help="查看系统或资源快照")
        info.add_argument("device")
        if kind == "metrics":
            info.add_argument("--collect-ssh", action="store_true", help="在纯 SSH 设备上主动取样一次")
    files = sub.add_parser("files", help="查看获准目录、属性和只读文本")
    files.add_argument("device")
    files.add_argument("--root")
    files.add_argument("--path", default="")
    files.add_argument("--q", default="")
    files.add_argument("--offset", type=int, default=0)
    files.add_argument("--version")
    file_mode = files.add_mutually_exclusive_group()
    file_mode.add_argument("--stat", action="store_true")
    file_mode.add_argument("--preview", choices=("head", "tail", "full"))
    svc = sub.add_parser("services", help="查看系统服务、统计或详情")
    svc.add_argument("device")
    svc.add_argument("--collect-ssh", action="store_true", help="手动采集纯 SSH 服务列表")
    modes = svc.add_mutually_exclusive_group()
    modes.add_argument("--unit")
    modes.add_argument("--summary", action="store_true")
    for key in ("q", "state", "file", "snapshot"):
        svc.add_argument("--" + key)
    svc.add_argument("--favorite", action="store_true")
    svc.add_argument("--sort", choices=["priority", "name", "memory", "restarts"])
    svc.add_argument("--limit", type=int, choices=[20, 50, 100])
    svc.add_argument("--offset", type=int)
    logs = sub.add_parser("service-logs", help="查询一个已授权服务的近期日志")
    logs.add_argument("device")
    logs.add_argument("unit")
    logs.add_argument("--range", choices=["5m", "15m", "1h", "6h", "24h", "boot", "instance", "custom"])
    logs.add_argument("--from", type=int)
    logs.add_argument("--to", type=int)
    logs.add_argument("--priority", type=int, choices=range(8))
    logs.add_argument("--cursor")
    proc = sub.add_parser("processes", help="查询当前进程或按实例查看父子关系")
    proc.add_argument("device")
    proc.add_argument("--collect-ssh", action="store_true", help="手动读取纯 SSH 快照")
    proc.add_argument("--ref", help="进程实例引用")
    for key in ("q", "user", "service", "snapshot"):
        proc.add_argument("--" + key)
    proc.add_argument("--state", choices=list("RSDTZ"))
    proc.add_argument("--sort", choices=["cpu", "rss", "pid", "uptime"])
    proc.add_argument("--limit", type=int, choices=[20, 50, 100])
    proc.add_argument("--offset", type=int)
    history = sub.add_parser("history", help="查看资源历史和区间统计")
    history.add_argument("device")
    history.add_argument("--kind", choices=["host", "mounts", "disks", "interfaces"], default="host")
    history.add_argument("--id", help="明细 API 返回的资源 ID")
    history.add_argument("--range", choices=["15m", "1h", "24h", "7d"])
    history.add_argument("--from", dest="start", type=int)
    history.add_argument("--to", type=int)
    history.add_argument("--step", type=int, help="粒度，单位秒")
    history.add_argument("--metrics", help="逗号分隔的指标名")
    history.add_argument("--summary", action="store_true")
    request = sub.add_parser("request")
    request.add_argument("method", choices=["GET", "POST", "PUT", "DELETE", "PATCH"])
    request.add_argument("path")
    request.add_argument("--body-file", help="JSON 文件，- 表示标准输入；分块 PUT 使用原始文件")
    request.add_argument("--idempotency-key")
    request.add_argument("--raw", action="store_true", help="将二进制响应原样写到标准输出")
    listing = sub.add_parser("list")
    listing.add_argument("kind", choices=["tasks", "audit", "terminal-sessions"])
    listing.add_argument("--device-id")
    listing.add_argument("--cursor")
    listing.add_argument("--limit", type=int, default=50, choices=range(1, 101), metavar="1..100")
    execute = sub.add_parser("exec")
    execute.add_argument("device")
    execute.add_argument("--cwd", required=True)
    execute.add_argument("--idempotency-key", required=True)
    execute.add_argument("--timeout-ms", type=int, default=30000)
    execute.add_argument("--ttl-seconds", type=int, default=300)
    execute.add_argument("--max-output-bytes", type=int, default=1048576)
    terminal = sub.add_parser("terminal", help="通过 WebSocket 打开录制终端")
    terminal.add_argument("device")
    terminal.add_argument("--command", dest="shell_command", help="在录制终端执行一条 Shell 命令并退出")
    terminal.add_argument("--seconds", type=int, choices=range(1, 601), metavar="1..600",
                          help="终端就绪后的等待上限，单命令默认 60 秒")
    wait = sub.add_parser("wait")
    wait.add_argument("task")
    wait.add_argument("--seconds", type=int, default=30, choices=range(1, 601), metavar="1..600")
    output = sub.add_parser("output")
    output.add_argument("task")
    output.add_argument("stream", choices=["stdout", "stderr"])
    recording = sub.add_parser("recording")
    recording.add_argument("session")
    recording.add_argument("--after", type=int, default=0)
    return p


def main(argv=None):
    args_raw = list(sys.argv[1:] if argv is None else argv)
    command_argv = []
    if args_raw and args_raw[0] == "exec" and "--" in args_raw:
        offset = args_raw.index("--")
        command_argv, args_raw = args_raw[offset + 1:], args_raw[:offset]
    p = parser()
    args = p.parse_args(args_raw)
    if args.command == "exec" and not command_argv:
        p.error("exec 需要 -- 后的可执行程序及参数")
    try:
        client = Client()
        if args.command in READS:
            result = read_resource(client, args)
        elif args.command.startswith("docker-"):
            result = docker_write(client, args)
        elif args.command in ("service-action", "process-terminate"):
            result = control(client, args)
        elif args.command == "alert-action":
            result = alert_action(client, args)
        elif args.command == "network-diagnostics":
            result = diagnostics(client, args)
        elif args.command == "file-download":
            result = file_download(client, args)
        elif args.command == "file-write":
            result = file_write(client, args)
        elif args.command in {"me", "devices"}:
            result = client.request("GET", "/" + args.command)
        elif args.command == "alerts":
            fields = {k: getattr(args, k) for k in ("device", "group", "kind", "q", "severity", "range", "page", "limit") if getattr(args, k) is not None}
            if args.disposition:
                fields["disposition"] = args.disposition
            if args.history or args.disposition:
                fields["history"] = 1
            result = client.request("GET", "/alerts" + ("?" + urllib.parse.urlencode(fields) if fields else ""))
        elif args.command == "alert":
            result = client.request("GET", "/alerts/" + esc(args.id))
        elif args.command == "alert-overview":
            result = client.request("GET", "/alerts/overview?range=" + args.range)
        elif args.command in {"system", "metrics"}:
            path = "/devices/" + esc(args.device) + "/" + args.command
            if getattr(args, "collect_ssh", False):
                result = client.request("POST", path + "/collect", {"v": 1})
            else:
                result = client.request("GET", path)
        elif args.command == "files":
            base = "/devices/" + esc(args.device) + "/files"
            if not args.root:
                if args.path or args.stat or args.preview or args.q or args.offset:
                    p.error("请先选择 --root")
                result = client.request("GET", base + "/roots")
            else:
                body = {"v": 1, "root_id": args.root, "path": args.path}
                if args.preview or args.stat:
                    result = client.request("POST", base + "/stat", body)
                    if args.preview:
                        body.update(mode=args.preview, version=args.version or result["entry"]["version"])
                        result = client.request("POST", base + "/preview", body)
                else:
                    if args.offset and not args.version:
                        p.error("翻页需传入目录 --version")
                    body.update(q=args.q, offset=args.offset)
                    if args.version:
                        body.update(version=args.version)
                    result = client.request("POST", base + "/list", body)
        elif args.command in ("services", "service-logs"):
            path = "/devices/" + esc(args.device) + "/services"
            is_logs = args.command == "service-logs"
            if (is_logs or args.unit is not None) and not valid_unit(args.unit):
                p.error("需要完整、精确的 .service 单元名")
            keys = ("range", "from", "to", "priority", "cursor") if is_logs else ("q", "state", "file", "snapshot", "sort", "limit", "offset")
            fields = {k: getattr(args, k) for k in keys if getattr(args, k) is not None}
            if is_logs:
                if "cursor" in fields and len(fields) != 1:
                    p.error("游标已绑定原查询条件")
                path += "/" + esc(args.unit) + "/logs"
            else:
                if args.favorite:
                    fields["favorite"] = "true"
                if args.unit and fields:
                    p.error("--unit 不能配合列表筛选")
                if args.collect_ssh:
                    if args.snapshot:
                        p.error("采集新快照时不能指定旧快照")
                    collected = client.request("POST", path + "/collect", {"v": 1})
                    if not args.unit:
                        fields["snapshot"] = collected["snapshot"]
                if args.unit:
                    path += "/" + esc(args.unit)
                elif args.summary:
                    path += "/summary"
            result = client.request("GET", path + (("?" + urllib.parse.urlencode(fields)) if fields else ""))
        elif args.command in {"network", "listeners", "connections", "network-history"}:
            base = "/devices/" + esc(args.device) + "/network"
            if args.command == "network":
                result = client.request("GET", base + "/overview")
            elif args.command == "network-history":
                result = client.request("GET", base + "/history?range=" + args.range)
            else:
                fields = {k: getattr(args, k) for k in ("port", "protocol", "family", "snapshot", "page", "limit", "q", "scope", "state") if getattr(args, k, None) is not None}
                if args.collect_ssh:
                    if args.snapshot:
                        p.error("采集新快照时不能指定旧快照")
                    fields["snapshot"] = client.request("POST", base + "/collect", {"v": 1})["snapshot"]
                path = base + "/listeners"
                if args.command == "connections":
                    path = base + "/connections/" + ("summary" if args.summary else "processes" if args.processes else "ports")
                result = client.request("GET", path + (("?" + urllib.parse.urlencode(fields)) if fields else ""))
        elif args.command == "processes":
            path = "/devices/" + esc(args.device) + "/processes"
            fields = {k: getattr(args, k) for k in ("q", "user", "service", "state", "snapshot", "sort", "limit", "offset") if getattr(args, k) is not None}
            if args.ref:
                if args.collect_ssh or set(fields) - {"snapshot"} or len(args.ref) != 32 or any(c not in "0123456789abcdef" for c in args.ref):
                    p.error("--ref 需使用 32 位小写十六进制实例引用，仅可配合 --snapshot")
                path += "/" + args.ref
            if args.collect_ssh:
                if "snapshot" in fields:
                    p.error("采集新快照时不能指定旧快照")
                result = client.request("POST", path + "/collect", {"v": 1})
                if fields:
                    fields["snapshot"] = result["snapshot"]
            if not args.collect_ssh or fields:
                result = client.request("GET", path + (("?" + urllib.parse.urlencode(fields)) if fields else ""))
        elif args.command == "history":
            if (args.kind == "host") == bool(args.id):
                p.error("仅查询明细历史时必填 --id")
            path = {"host": "metrics", "mounts": "disk/mounts", "disks": "metrics/disks",
                    "interfaces": "metrics/interfaces"}[args.kind]
            suffix = "history"
            if args.summary:
                if args.kind not in ("host", "interfaces"):
                    p.error("--summary 仅支持整机或网卡")
                suffix = "summary" if args.kind == "host" else "traffic"
            fields = {"id": args.id, "range": args.range, "from": args.start, "to": args.to,
                      "step": args.step, "metrics": args.metrics}
            query = urllib.parse.urlencode({k: v for k, v in fields.items() if v is not None})
            result = client.request("GET", "/devices/" + esc(args.device) + "/" + path + "/" + suffix + "?" + query)
        elif args.command == "request":
            body = None
            if args.method == "PUT" and CHUNK_PUT.fullmatch(relative_route(urllib.parse.urlsplit(args.path).path)):
                if not args.body_file:
                    p.error("分块上传需要 --body-file")
                body = local_bytes(args.body_file, BLOCK)
            elif args.body_file:
                try:
                    body = json.loads(sys.stdin.read() if args.body_file == "-" else Path(args.body_file).read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    raise ClientError("无法读取有效的 JSON 请求文件") from None
            elif args.method != "GET":
                body = {"v": 1}
            result = client.request(args.method, args.path, body, args.idempotency_key, raw=args.raw)
            if args.raw:
                sys.stdout.buffer.write(result)
                return 0
        elif args.command == "list":
            query = {"limit": args.limit}
            if args.device_id:
                query["device_id"] = args.device_id
            if args.cursor:
                query["cursor"] = args.cursor
            result = client.request("GET", "/" + args.kind + "?" + urllib.parse.urlencode(query))
        elif args.command == "exec":
            result = client.request("POST", "/commands", {"v": 1, "device_id": args.device, "argv": command_argv, "cwd": args.cwd, "timeout_ms": args.timeout_ms, "max_output_bytes": args.max_output_bytes, "ttl_seconds": args.ttl_seconds}, args.idempotency_key)
        elif args.command == "terminal":
            from farhelm_terminal import TerminalError, run_terminal

            try:
                return run_terminal(client, args.device, args.shell_command, args.seconds)
            except TerminalError as error:
                raise ClientError(str(error)) from None
            except KeyboardInterrupt:
                return 130
        elif args.command == "wait":
            end = time.monotonic() + args.seconds
            result = None
            while True:
                remaining = end - time.monotonic()
                if remaining <= 0:
                    break
                result = client.request("GET", "/tasks/" + esc(args.task), timeout=max(0.1, min(30, remaining)))
                if result.get("status") in TERMINAL:
                    break
                time.sleep(min(1, max(0, end - time.monotonic())))
        elif args.command == "output":
            sys.stdout.buffer.write(client.request("GET", "/tasks/" + esc(args.task) + "/output/" + args.stream, raw=True))
            return 0
        else:
            result = client.request("GET", "/terminal-sessions/" + esc(args.session) + "/recording?after=" + str(args.after))
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except OSError:
        print("本地文件读写失败，请检查路径和权限", file=sys.stderr)
        return 1
    except (KeyError, TypeError, ValueError):
        print("参数或 API 响应格式不符，请核对版本和操作状态", file=sys.stderr)
        return 1
    except ClientError as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
