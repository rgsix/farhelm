"""Run from the repository with python3 -B -m unittest discover -s tests/skill."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tarfile
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from email.message import Message
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SKILL = ROOT / "skills/farhelm-api"
sys.path.insert(0, str(SKILL / "scripts"))
import farhelm


def server_output(expression):
    return subprocess.check_output([
        "node", "--import", "./apps/server/node_modules/tsx/dist/loader.mjs",
        "--input-type=module", "-e",
        "import {openApiDocument,skillArchive} from './apps/server/src/public-api.ts';"
        f"process.stdout.write({expression})",
    ], cwd=ROOT)


class Release(unittest.TestCase):
    def test_packaged_files_match_sources_exactly(self):
        files = ["SKILL.md", "requirements-terminal.txt", "references/api.md",
                 "scripts/farhelm.py", "scripts/farhelm_terminal.py"]
        with tarfile.open(fileobj=io.BytesIO(server_output("skillArchive()")), mode="r:gz") as archive:
            self.assertCountEqual(archive.getnames(), ["farhelm-api/" + f for f in files])
            for name in files:
                item = archive.getmember("farhelm-api/" + name)
                self.assertTrue(item.isfile())
                self.assertEqual(archive.extractfile(item).read(), (SKILL / name).read_bytes())

    def test_key_rules_match_every_openapi_operation(self):
        doc = json.loads(server_output("JSON.stringify(openApiDocument())"))
        self.assertEqual(doc["openapi"], "3.1.0")
        self.assertEqual(sum(map(len, doc["paths"].values())), 137)
        reference = (SKILL / "references/api.md").read_text(encoding="utf-8")
        index = reference.split("## 方法与权限索引")[-1].splitlines()
        for template, methods in doc["paths"].items():
            path = re.sub(r"\{[^}]+\}", "id", template.removeprefix("/api/v1"))
            for verb, op in methods.items():
                method = verb.upper()
                header = next((p for p in op["parameters"] if p["name"] == "Idempotency-Key"), None)
                with self.subTest(method=method, path=path):
                    required = "—" if not header else "必填" if header["required"] else "仅上传"
                    grants = " 或 ".join(f"`{p}`" for p in op.get("x-permissions-any-of", []))
                    self.assertIn(f"| `{method} {template[7:]}` | {grants or '有效身份'} | {required} |", index)
                    if not header:
                        farhelm.check_key(method, path, {}, None)
                        continue
                    body = {}
                    if not header["required"]:
                        farhelm.check_key(method, path, {"direction": "download"}, None)
                        body = {"direction": "upload"}
                    minimum = header["schema"]["minLength"]
                    for key in (None, "k" * (minimum - 1), "k" * 129):
                        with self.assertRaises(farhelm.ClientError):
                            farhelm.check_key(method, path, body, key)
                    farhelm.check_key(method, path, body, "k" * minimum)


class ClientTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.token = "fh_api_" + "x" * 43
        env = patch.dict(os.environ, {"FARHELM_URL": "https://test.invalid",
                                     "FARHELM_API_TOKEN": self.token,
                                     "FARHELM_API_TOKEN_FILE": "", "FARHELM_CA_FILE": ""})
        env.start()
        self.addCleanup(env.stop)
        self.calls = []
        self.responses = []
        opener = patch("urllib.request.OpenerDirector.open", side_effect=self.respond)
        opener.start()
        self.addCleanup(opener.stop)

    def respond(self, req, timeout):
        self.assertEqual(req.get_header("Authorization"), "Bearer " + self.token)
        self.assertTrue(req.full_url.startswith("https://test.invalid/api/v1/"))
        body = req.data
        if body is not None and req.get_header("Content-type") == "application/json":
            body = json.loads(body)
        elif body is not None:
            self.assertEqual(req.get_header("Content-type"), "application/octet-stream")
        self.calls.append((req.method, req.selector.removeprefix("/api/v1"), body,
                           req.get_header("Idempotency-key")))
        result = self.responses.pop(0) if self.responses else {"v": 1}
        if isinstance(result, Exception):
            raise result
        raw = isinstance(result, bytes)
        stream = io.BytesIO(result if raw else json.dumps(result).encode())
        stream.headers = Message()
        stream.headers["Content-Type"] = "application/octet-stream" if raw else "application/json"
        return stream

    def invoke(self, command, *extra, code=0):
        self.calls.clear()
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            try:
                rc = farhelm.main(shlex.split(command) + list(map(str, extra)))
            except SystemExit as e:
                rc = e.code
        self.assertEqual(rc, code, err.getvalue())
        for value in [self.token, "private=value", "private-content"]:
            self.assertNotIn(value, out.getvalue() + err.getvalue())
        self.assertFalse(self.responses)
        return err.getvalue()

    def write(self, name, data):
        path = self.tmp / name
        path.write_bytes(data)
        return path

    def test_read_routes_and_filters(self):
        for cmd, path in [
            ("host-config a:b", "/devices/a%3Ab/host-config"),
            ("docker-env d", "/devices/d/docker/environment"),
            ("docker-containers d --q 'a & b' --state running --project web",
             "/devices/d/docker/containers?q=a+%26+b&state=running&project=web"),
            ("docker-container d c", "/devices/d/docker/containers/c"),
            ("docker-logs d c --since 0 --timestamps", "/devices/d/docker/containers/c/logs?tail=200&since=0&timestamps=true"),
            ("docker-images d", "/devices/d/docker/images"),
            ("docker-networks d", "/devices/d/docker/networks"),
            ("docker-volumes d", "/devices/d/docker/volumes"),
            ("docker-daemon-config d", "/devices/d/docker/daemon-config"),
            ("docker-registries", "/docker/registries"),
            ("docker-templates --category web --source builtin --q nginx", "/docker/templates?q=nginx&category=web&source=builtin"),
            ("docker-template builtin:web", "/docker/templates/builtin%3Aweb"),
            ("docker-stacks --device d --q web", "/docker/stacks?q=web&device_id=d"),
            ("docker-stack d s", "/devices/d/docker/stacks/s"),
            ("docker-stack d s --revision 3", "/devices/d/docker/stacks/s/revisions/3"),
            ("certs --q example --source manual --status valid", "/cert-center/certificates?q=example&source=manual&status=valid"),
            ("cert c", "/cert-center/certificates/c"),
            ("https-sites --device d --cert c --q example", "/cert-center/sites?q=example&device_id=d&cert_id=c"),
            ("network-diagnostics d", "/devices/d/network/diagnostics"),
            ("network-diagnostics d --run r", "/devices/d/network/diagnostics/r"),
            ("alerts --disposition resolved", "/alerts?disposition=resolved&history=1"),
        ]:
            with self.subTest(cmd=cmd):
                self.invoke(cmd)
                self.assertEqual(self.calls, [("GET", path, None, None)])

    def test_compose_files_and_updates(self):
        yaml = self.write("stack.yml", b"services: {}\n")
        plain = self.write("plain", b"# lines\nPORT=80\n")
        secrets = self.write("secret", b"PASSWORD=private=value\r\n")
        self.invoke("docker-stack-deploy d --name web --registry-id a b --description test --idempotency-key deploy",
                    "--compose-file", yaml, "--env-file", plain, "--secret-env-file", secrets)
        self.assertEqual(self.calls, [("POST", "/devices/d/docker/stacks",
            {"v": 1, "name": "web", "compose_yaml": "services: {}\n", "description": "test",
             "registry_ids": ["a", "b"], "env": [{"key": "PORT", "value": "80", "secret": False},
             {"key": "PASSWORD", "value": "private=value", "secret": True}]}, "deploy")])
        update = "docker-stack-update d s --revision 7 --idempotency-key update"
        self.invoke(update, "--env-file", plain, "--keep-secret", "PASSWORD")
        self.assertEqual(self.calls, [("PUT", "/devices/d/docker/stacks/s",
            {"v": 1, "revision": 7, "env": [{"key": "PORT", "value": "80", "secret": False},
             {"key": "PASSWORD", "secret": True, "keep": True}]}, "update")])
        self.invoke(update + " --description updated")
        self.assertEqual(self.calls[0][2], {"v": 1, "revision": 7, "description": "updated"})
        for args in [("--env-file", secrets), ("--secret-env-file", secrets, "--keep-secret", "PASSWORD"),
                     ("--secret-env-file", self.write("bad", b"private=value\nbad"))]:
            self.invoke(update, *args, code=1)
            self.assertFalse(self.calls)

    def test_container_and_stack_actions(self):
        self.invoke("docker-container-action d c --operation remove --force --idempotency-key k")
        self.assertEqual(self.calls, [("POST", "/devices/d/docker/containers/c/actions",
                                       {"v": 1, "operation": "remove", "force": True}, "k")])
        path = "/devices/d/docker/stacks/s"
        for command, suffix, fields in [
            ("action d s --operation down --remove-volumes --delete-stack", "/actions",
             {"operation": "down", "remove_volumes": True, "delete_stack": True}),
            ("rollback d s --target-revision 1", "/rollback", {"target_revision": 1}),
        ]:
            cmd = "docker-stack-" + command + " --revision 3 --idempotency-key k"
            self.responses = [{"stack": {"revision": 3}}]
            self.invoke(cmd)
            self.assertEqual(self.calls, [("GET", path, None, None), ("POST", path + suffix, {"v": 1, **fields}, "k")])
            self.responses = [{"stack": {"revision": 4}}]
            self.invoke(cmd, code=1)
            self.assertEqual(len(self.calls), 1)
        self.invoke("docker-stack-action d s --operation stop --remove-volumes --revision 1 --idempotency-key k", code=1)
        self.assertFalse(self.calls)

    def test_control_requires_matching_confirmation(self):
        pin = {"confirmation": "x" * 43, "task_id": "task"}
        unit = "demo.service"
        revision = "a" * 64
        svc = f"service-action d {unit} --operation stop --revision {revision} --reason maintenance --idempotency-key key"
        self.invoke(svc, code=1)
        self.assertFalse(self.calls)
        self.responses = [{**pin, "operation": "stop", "unit": unit}]
        self.invoke(svc, "--confirm-unit", unit)
        path = "/devices/d/services/demo.service"
        self.assertEqual(self.calls, [
            ("POST", path + "/prepare", {"v": 1, "revision": revision, "operation": "stop"}, None),
            ("POST", path + "/control", {"v": 1, "operation": "stop", "reason": "maintenance",
             "confirmation": pin["confirmation"], "confirm_unit": unit}, "key")])
        ref = "b" * 32
        proc = f"process-terminate d {ref} --reason maintenance --idempotency-key key"
        path = "/devices/d/processes/" + ref
        row = {"ref": ref, "pid": 123}
        self.responses = [{**pin, "signal": "Term", "row": row}]
        self.invoke(proc)
        self.assertEqual(self.calls[0][2], {"v": 1, "signal": "Term"})
        self.assertNotIn("confirm_pid", self.calls[1][2])
        kill = proc + " --signal Kill --previous old --confirm-pid 123"
        self.responses = [{**pin, "signal": "Kill", "row": row}]
        self.invoke(kill)
        self.assertEqual(self.calls, [
            ("POST", path + "/prepare", {"v": 1, "signal": "Kill", "previous": "old"}, None),
            ("POST", path + "/terminate", {"v": 1, "signal": "Kill", "reason": "maintenance",
             "confirmation": pin["confirmation"], "confirm_pid": 123}, "key")])
        self.responses = [{**pin, "signal": "Kill", "row": {**row, "pid": 124}}]
        self.invoke(kill, code=1)
        self.assertEqual(len(self.calls), 1)

    def test_alert_and_diagnostics(self):
        for op in ("acknowledge", "comments", "resolve", "silence"):
            extra = " --ends-at 123456" if op == "silence" else ""
            self.invoke(f"alert-action a --revision 2 --operation {op} --note test" + extra)
            body = {"v": 1, "revision": 2, "note": "test"}
            if extra:
                body["ends_at"] = 123456
            self.assertEqual(self.calls, [("POST", "/alerts/a/" + op, body, None)])
        self.invoke("network-diagnostics d --kind probe --target 0 --revision 2")
        self.assertEqual(self.calls, [("POST", "/devices/d/network/diagnostics",
            {"v": 1, "kind": "probe", "target": "0", "revision": 2}, None)])
        self.invoke("network-diagnostics d --kind probe", code=1)
        self.assertFalse(self.calls)

    def test_file_edit_stages_bytes_and_submits_once(self):
        data = b"private-content\n"
        version = "a" * 64
        original = "b" * 64
        content = self.write("edit", data)
        cmd = f"file-write d --root r --revision 2 --path f --version {version} --idempotency-key edit-key"
        responses = [{"path": "f", "version": version, "sha256": original}, {"id": "stage"},
                     {"offset": len(data)}, {"id": "op", "confirmation": "x" * 43}]
        self.responses = responses.copy()
        self.invoke(cmd, "--content-file", content)
        path = "/devices/d/files/"
        scope = {"v": 1, "root_id": "r", "revision": 2}
        digest = hashlib.sha256(data).hexdigest()
        self.assertEqual(self.calls, [
            ("POST", path + "edits/open", {**scope, "path": "f", "version": version}, None),
            ("POST", path + "edits/stage", {**scope, "op": "edit", "size": len(data), "sha256": digest}, None),
            ("PUT", path + "edits/stage/stage/0", data, None),
            ("POST", path + "operations/prepare", {**scope, "plan": {"path": "f", "stage": "stage",
             "version": version, "original": original, "op": "edit", "size": len(data), "digest": digest}}, None),
            ("POST", path + "operations", {"v": 1, "id": "op", "confirmation": "x" * 43}, "edit-key"),
        ])
        self.responses = responses + [TimeoutError()]
        self.assertIn("预检 ID op", self.invoke(cmd, "--content-file", content, code=1))
        self.assertEqual(len(self.calls), 5)
        self.invoke(cmd.replace("edit-key", "short"), "--content-file", content, code=1)
        self.assertFalse(self.calls)

    def test_download_checks_chunks_digest_and_never_overwrites(self):
        out = self.tmp / "out"
        data = b"a" * farhelm.BLOCK + b"end"
        digest = hashlib.sha256(data).hexdigest()
        version = "c" * 64
        cmd = "file-download d --root r --path f --revision 2 --output"
        responses = [{"entry": {"size": len(data), "version": version}},
                     {"id": "t", "status": "active", "size": len(data)}, data[:-3], data[-3:]]
        self.responses = responses + [{"status": "done", "sha256": "wrong"}]
        self.invoke(cmd, out, code=1)
        self.assertFalse(out.exists())
        self.responses = responses + [{"status": "done", "sha256": digest}]
        self.invoke(cmd, out)
        self.assertEqual(out.read_bytes(), data)
        base = "/devices/d/files/transfers"
        self.assertEqual(self.calls[1:], [
            ("POST", base, {"v": 1, "root_id": "r", "path": "f", "direction": "download",
             "revision": 2, "size": len(data), "version": version}, None),
            ("GET", base + "/t/chunks/0", None, None),
            ("GET", base + "/t/chunks/1", None, None),
            ("POST", base + "/t/commit", {"v": 1, "sha256": digest}, None),
        ])
        self.invoke(cmd, out, code=1)
        self.assertFalse(self.calls)

    def test_key_length_depends_on_route_not_device_name(self):
        self.invoke("docker-container-action files c --operation start --idempotency-key k")
        self.assertEqual(self.calls[0][3], "k")
        self.invoke("request POST /devices/d/%66iles/operations --idempotency-key k", code=1)
        self.assertFalse(self.calls)

    def test_request_json_binary_and_key_enforcement(self):
        body = self.write("input", b'{"v":1,"revision":2}')
        for verb in ("DELETE", "PATCH"):
            self.invoke(f"request {verb} /alert-rules/a --body-file", body)
            self.assertEqual(self.calls, [(verb, "/alert-rules/a", {"v": 1, "revision": 2}, None)])
        chunk = "/devices/d/files/transfers/t/chunks/0"
        self.invoke("request PUT " + chunk + " --body-file", self.write("block", b"\x00\xff"))
        self.assertEqual(self.calls, [("PUT", chunk, b"\x00\xff", None)])
        upload = self.write("upload", b'{"v":1,"direction":"upload"}')
        for route in ["POST /commands", "POST /devices/d/services/u/control",
                      "POST /devices/d/processes/r/terminate", "POST /devices/d/docker/stacks?x=y",
                      "PUT /devices/d/docker/stacks/s", "POST /devices/d/files/operations",
                      "POST /devices/d/files/transfers", "POST /devices/d/docker/containers/c/actions"]:
            err = self.invoke("request " + route, "--body-file", upload, code=1)
            self.assertIn("--idempotency-key", err)
            self.assertFalse(self.calls)
        self.invoke("request POST /devices/d/files/transfers --idempotency-key upload-1 --body-file", upload)
        self.assertEqual(self.calls[0][3], "upload-1")
        self.invoke("docker-stack-deploy d --name web --compose-file file", code=2)
        self.assertFalse(self.calls)
        with patch.dict(os.environ, {"FARHELM_URL": "http://test.invalid"}):
            self.invoke("request POST /devices/d/files/edits/open", code=1)
            self.assertFalse(self.calls)
