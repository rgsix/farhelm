import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, password } from "./cert-center-fixture.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";

const files = "/api/v1/devices/device/files";
const auth = (secret: string) => ({ authorization: "Bearer " + secret });

test("root negotiation, device scope, role defaults, narrower grants and API tokens", async (t) => {
  const { s, db, admin, login, connect, actor } = await fixture(t);
  const { app } = s;
  const roots = async (token: string, status = 200) => {
    const res = await app.inject({
      url: files + "/roots",
      headers: auth(token),
    });
    assert.equal(res.statusCode, status, res.body);
    if (status === 200) assertValid("file-roots", res.json());
    return res.json().roots;
  };
  const put = async (body: object, status = 200) => {
    const res = await app.inject({
      method: "PUT",
      url: files + "/settings",
      headers: auth(admin),
      payload: { v: 1, ...body },
    });
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  };
  const stat = async (token: string, id: string, status: number) => {
    const res = await app.inject({
      method: "POST",
      url: files + "/stat",
      headers: auth(token),
      payload: { v: 1, root_id: id, path: "var" },
    });
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  };
  const old = await connect();
  assert.deepEqual(
    (await roots(admin)).map((r: any) => r.path),
    ["/srv/certs"],
  );
  assert.equal(old.probes.length, 0);
  await old.disconnect();
  const agent = await connect({ systemRoot: true });
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/api-tokens",
    headers: auth(admin),
    payload: {
      v: 1,
      name: "file-reader",
      permissions: ["devices.read", "files.read", "files.preview"],
      device_scope: ["device"],
      expires_at: Date.now() + 3600000,
    },
  });
  assert.equal(created.statusCode, 200);
  const token = created.json().secret;
  assert.deepEqual(await roots(token), []);
  assert.equal(agent.probes.length, 0);
  const [list, again] = await Promise.all([roots(admin), roots(admin)]);
  assert.deepEqual(again, list);
  assert.equal(list.length, 2);
  const [system, custom] = list;
  assert.equal(system.builtin, true);
  assert.equal(system.name, "服务器根目录");
  assert.equal(system.path, "/");
  assert.equal(system.mount, "/");
  assert.equal(system.actions.length, 10);
  assert.equal(custom.builtin, false);
  assert.deepEqual(custom.actions, ["read", "write", "upload", "permissions"]);
  assert.equal((await roots(admin))[0].id, system.id);
  assert.deepEqual(agent.probes, ["/"]);
  assert.equal((await stat(admin, system.id, 200)).entry.name, "var");
  assert.equal(
    db.prepare("SELECT count(*) n FROM file_authorizations").get()!.n,
    0,
  );
  const settings = (
    await app.inject({ url: files + "/settings", headers: auth(admin) })
  ).json();
  assert.ok(settings.roots[0].builtin);
  assert.deepEqual(settings.roots[0].grants, []);
  for (const edit of [
    { id: system.id, revision: 1, remove: true },
    { id: system.id, revision: 1, path: "/other" },
    { revision: 0, path: "/" },
  ])
    assert.equal((await put(edit, 400)).error, "FILE_PROTECTED");
  const cfg = {
    name: "logs",
    revision: 0,
    actions: ["read", "preview", "upload", "write"],
    grants: [],
  };
  assert.equal(
    (await put({ ...cfg, path: "/readonly" }, 409)).error,
    "FILE_WRITE_UNAVAILABLE",
  );
  const logs = await put({ ...cfg, path: "/srv/logs" });
  assert.equal(
    (await put({ ...cfg, path: "/srv/logs/sub" }, 409)).error,
    "FILE_OVERLAP",
  );
  assert.deepEqual(await roots(token), []);
  await stat(token, system.id, 403);
  for (const role of ["business", "auditor"] as const) {
    s.store.seedUser({
      username: role,
      password,
      role,
      deviceScope: ["device"],
    });
    await roots(await login(role), 403);
  }
  const member = s.store.seedUser({
    username: "member",
    password,
    role: "business",
    deviceScope: ["device"],
  });
  db.exec(`INSERT INTO access_roles(id,name,description,permissions,created_at,updated_at)
    VALUES('editor','Editor','','["devices.read","files.read","files.write"]',1,1);
    INSERT INTO access_groups(id,name,description,device_scope,created_at,updated_at)
    VALUES('team','Team','','[]',1,1)`);
  db.prepare("INSERT INTO user_roles VALUES(?,'editor')").run(member.id);
  db.prepare("INSERT INTO group_members VALUES('team',?)").run(member.id);
  const reader = await login("member");
  assert.deepEqual(await roots(reader), [
    { ...system, actions: ["read", "write"] },
  ]);
  await stat(reader, system.id, 200);
  await stat(reader, custom.id, 403);
  const other = await app.inject({
    url: "/api/v1/devices/other/files/roots",
    headers: auth(reader),
  });
  assert.equal(other.statusCode, 403);
  assert.equal(other.json().error, "DEVICE_SCOPE_DENIED");
  let revision = 1;
  for (const [index, [kind, id]] of (
    [
      ["user", member.id],
      ["role", "editor"],
      ["group", "team"],
    ] as const
  ).entries()) {
    await put({
      ...cfg,
      id: logs.id,
      path: "/srv/logs",
      revision: revision++,
      ...(index > 0 ? { confirm_restore_default: true } : {}),
      grants: [
        { kind, id, actions: ["read", "preview"] },
        { kind: "user", id: actor, actions: cfg.actions },
      ],
    });
    assert.deepEqual(
      (await roots(reader)).map((r: any) => [r.id, r.actions]),
      [[logs.id, ["read"]]],
    );
    await stat(reader, system.id, 403);
    assert.deepEqual(
      (await roots(token)).map((r: any) => [r.id, r.actions]),
      [[logs.id, ["read", "preview"]]],
    );
    assert.equal((await roots(admin)).length, 3);
  }
  assert.equal(
    (await put({ ...cfg, id: logs.id, path: "/srv/logs", revision }, 409))
      .error,
    "FILE_POLICY_RESTORES_DEFAULT",
  );
  assert.equal(
    (await put({ id: logs.id, revision, remove: true }, 409)).error,
    "FILE_POLICY_RESTORES_DEFAULT",
  );
  await put({
    ...cfg,
    id: logs.id,
    path: "/srv/logs",
    revision,
    confirm_restore_default: true,
  });
  assert.deepEqual(await roots(reader), [
    { ...system, actions: ["read", "write"] },
  ]);
  assert.deepEqual(await roots(token), []);
  await agent.disconnect();
  const legacy = await connect();
  assert.ok((await roots(admin)).every((r: any) => !r.builtin));
  assert.equal(
    (await stat(admin, system.id, 409)).error,
    "FILE_AGENT_UPDATE_REQUIRED",
  );
  assert.equal(legacy.probes.length, 0);
  await legacy.disconnect();
  const readonly = await connect({ systemRoot: true, changes: false });
  assert.deepEqual((await roots(admin))[0].actions, [
    "read",
    "preview",
    "download",
  ]);
  assert.equal(readonly.probes.length, 0);
  agent.check();
});
