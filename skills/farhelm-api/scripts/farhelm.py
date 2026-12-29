#!/usr/bin/env python3
"""Farhelm API and terminal client; secrets are read inside the process."""
import argparse
import json
import os
from pathlib import Path
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

TERMINAL = {"SUCCEEDED", "FAILED", "TIMED_OUT", "CANCELLED", "EXPIRED", "UNKNOWN"}
MAX_RESPONSE = 8 * 1024 * 1024


class ClientError(Exception):
    pass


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
        except OSError:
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
        if method == "POST" and parsed.path == "/commands" and not key:
            raise ClientError("创建任务必须提供 --idempotency-key；未知结果使用同一个键核实")
        headers = {"Authorization": "Bearer " + self.secret, "Accept": "application/json, application/octet-stream", "User-Agent": "Farhelm-Skill/1"}
        if key:
            if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", key):
                raise ClientError("幂等键只允许字母、数字及 _.:-，最长 128 个字符")
            headers["Idempotency-Key"] = key
        encoded = None
        if body is not None:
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


def parser():
    p = argparse.ArgumentParser(description="Farhelm API（凭据仅从环境或文件读取）")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("me")
    sub.add_parser("devices")
    listing = sub.add_parser("alerts", help="查询获授权的当前告警或已结束记录")
    for field in ("device", "group", "kind", "q"):
        listing.add_argument("--" + field)
    listing.add_argument("--history", action="store_true")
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
    request.add_argument("method", choices=["GET", "POST", "PUT"])
    request.add_argument("path")
    request.add_argument("--body-file", help="JSON 文件，- 表示标准输入")
    request.add_argument("--idempotency-key")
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
        esc = lambda value: urllib.parse.quote(value, safe="")
        if args.command in {"me", "devices"}:
            result = client.request("GET", "/" + args.command)
        elif args.command == "alerts":
            fields = {k: getattr(args, k) for k in ("device", "group", "kind", "q", "severity", "range", "page", "limit") if getattr(args, k) is not None}
            if args.history:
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
            if (is_logs or args.unit is not None) and (not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_@.:-]{0,191}\.service", args.unit) or ".." in args.unit):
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
            if args.body_file:
                try:
                    body = json.loads(sys.stdin.read() if args.body_file == "-" else Path(args.body_file).read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    raise ClientError("无法读取有效的 JSON 请求文件") from None
            elif args.method != "GET":
                body = {"v": 1}
            result = client.request(args.method, args.path, body, args.idempotency_key)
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
    except ClientError as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
