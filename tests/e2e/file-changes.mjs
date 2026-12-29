import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { assertValid } from "../contracts/validate.mjs";

export async function verifyChanges({
  base,
  call,
  put,
  root_id,
  waitFor,
  docker,
  name,
  db,
  server,
}) {
  const scope = { v: 1, root_id, revision: 3 },
    path = "settings.yml";
  const sum = (b) => createHash("sha256").update(b).digest("hex");
  const host = (...args) => docker("exec", name, ...args);
  const stat = async (path) =>
    (await call(base + "/stat", { v: 1, root_id, path })).entry;
  const prepare = (plan) =>
    call(base + "/operations/prepare", {
      ...scope,
      plan: assertValid("file-plan", plan),
    });
  const commit = async (pin, confirm, expected = "SUCCEEDED") => {
    const body = {
      v: 1,
      id: pin.id,
      confirmation: pin.confirmation,
      ...(confirm ? { confirm } : {}),
    };
    const key = randomUUID();
    const url = base + "/operations";
    assert.equal((await call(url, body, 200, key)).id, pin.id);
    assert.equal((await call(url, body, 200, key)).id, pin.id);
    const result = await waitFor(async () => {
      const row = await call(url + "/" + pin.id);
      return (
        ["SUCCEEDED", "FAILED", "UNKNOWN", "CANCELLED"].includes(row.status) &&
        row
      );
    });
    assert.equal(
      result.status,
      expected,
      result.operation + " " + result.error,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM events WHERE task_id=?").get(pin.id).n,
      3,
    );
    assertValid(
      "file-change",
      JSON.parse(
        db.prepare("SELECT task_json FROM tasks WHERE id=?").get(pin.id)
          .task_json,
      ),
    );
    return pin.id;
  };
  const run = async (plan) =>
    commit(await prepare(plan), plan.path.split("/").pop());
  const history = async (trash = false) =>
    (await call(base + (trash ? "/trash" : "/versions"), scope)).records;
  const stage = async (text, op = "edit") => {
    const data = Buffer.from(text),
      size = data.length,
      digest = sum(data);
    const { id } = await call(base + "/edits/stage", {
      ...scope,
      op,
      size,
      sha256: digest,
    });
    for (let i = 0; i === 0 || i * 1048576 < size; i++)
      await put(
        "/edits/stage/" + id + "/" + i,
        data.subarray(i * 1048576, (i + 1) * 1048576),
      );
    return { op, stage: id, size, digest };
  };
  const open = async () =>
    call(base + "/edits/open", {
      ...scope,
      path,
      version: (await stat(path)).version,
    });
  for (let n = 0; n < 3; n++) {
    const empty = await stage("");
    await call(base + "/edits/stage/" + empty.stage + "/discard", { v: 1 });
  }
  const stop = await prepare({ op: "create", path: "cancelled.conf" });
  const url = base + "/operations";
  docker("pause", name);
  try {
    const running = await call(
      url,
      { v: 1, id: stop.id, confirmation: stop.confirmation },
      200,
      randomUUID(),
    );
    assert.equal(running.can_cancel, true);
    assert.equal(
      (await call(url + "/" + stop.id + "/cancel", { v: 1 })).can_cancel,
      false,
    );
  } finally {
    docker("unpause", name);
  }
  await waitFor(
    async () => (await call(url + "/" + stop.id)).status === "CANCELLED",
  );
  assert.equal(
    (await call(base + "/stat", { v: 1, root_id, path: "cancelled.conf" }, 409))
      .error,
    "FILE_NOT_FOUND",
  );
  await run({ op: "create", path });
  await put("/binding", { ...scope, path, unit: "orders.service" });
  assert.deepEqual(
    (await call(base + "/bindings", { v: 1, unit: "orders.service" })).paths,
    ["/tmp/files/settings.yml"],
  );
  const blank = await open();
  assert.equal(blank.unit, "orders.service");
  assert.equal(blank.content, "");
  const text = "\ufeffport: 8080\r\n";
  await run({
    ...(await stage(text)),
    path,
    original: blank.sha256,
    version: blank.version,
  });
  const old = await open();
  assert.equal(old.content, text);
  await call(
    base + "/operations/prepare",
    { ...scope, plan: { op: "trash", path, version: blank.version } },
    409,
  );
  const plan = {
    ...(await stage("port: 9000")),
    path,
    original: old.sha256,
    version: old.version,
  };
  const pinned = await prepare(plan);
  host("sh", "-ec", "echo external >/tmp/files/settings.yml");
  await commit(pinned, null, "FAILED");
  assert.equal((await open()).content, "external\n");
  const current = await open();
  server.testHooks?.dropNextAck("finished");
  const edit = await run({
    ...(await stage("port: 9001")),
    path,
    original: current.sha256,
    version: current.version,
  });
  const found = (await history()).find((r) => r.id === edit);
  assert.equal(found.sha256, current.sha256);
  const preview = await call(base + "/versions/" + edit + "/preview", scope);
  assert.equal(preview.content, current.content);
  await run({
    op: "restore",
    path,
    record: edit,
    version: (await stat(path)).version,
    trash: false,
  });
  assert.equal((await open()).content, current.content);
  const manual = await run({
    op: "backup",
    path,
    name: "上线前",
    locked: true,
    version: (await stat(path)).version,
  });
  await call(
    base + "/operations/prepare",
    { ...scope, plan: { op: "purge", path, record: manual, trash: false } },
    409,
  );
  await run({ op: "unlock", path, record: manual, trash: false });
  await run({ op: "purge", path, record: manual, trash: false });
  const originalMode = (await stat(path)).mode;
  const mode = await run({
    op: "chmod",
    path,
    version: (await stat(path)).version,
    mode: 0o640,
  });
  assert.equal((await stat(path)).mode, 0o640);
  await run({
    op: "restore",
    path,
    record: mode,
    version: (await stat(path)).version,
    trash: false,
    with_permissions: true,
  });
  assert.equal((await stat(path)).mode, originalMode);
  const wide = await prepare({
    op: "chmod",
    path,
    version: (await stat(path)).version,
    mode: 511,
  });
  await call(
    base + "/operations",
    { v: 1, id: wide.id, confirmation: wide.confirmation },
    400,
    randomUUID(),
  );
  assert.equal((await stat(path)).mode, originalMode);
  const { groups } = await call(base + "/storage", scope);
  await run({
    op: "chgrp",
    path,
    version: (await stat(path)).version,
    gid: groups[0],
  });
  await run({ op: "mkdir", path: "configs" });
  await run({ op: "mkdir", path: "release" });
  await run({
    op: "copy",
    path,
    version: (await stat(path)).version,
    to: "configs/a.yml",
  });
  await run({
    op: "rename",
    path: "configs/a.yml",
    version: (await stat("configs/a.yml")).version,
    to: "configs/b.yml",
  });
  await run({
    op: "move",
    path: "configs/b.yml",
    version: (await stat("configs/b.yml")).version,
    to: "release/b.yml",
  });
  const large = Buffer.alloc(1048598, 65);
  await run({
    ...(await stage(large, "replace")),
    path: "release/b.yml",
    version: (await stat("release/b.yml")).version,
  });
  assert.equal((await stat("release/b.yml")).size, large.length);
  const archive = await run({
    op: "backup",
    path: "release",
    version: (await stat("release")).version,
  });
  await run({ op: "restore", path: "configs2", record: archive, trash: false });
  assert.equal((await stat("configs2/b.yml")).size, large.length);
  const del = await run({
    op: "trash",
    path: "configs2",
    version: (await stat("configs2")).version,
  });
  assert.ok((await history(true)).some((r) => r.id === del));
  await run({ op: "untrash", path: "configs2", record: del, trash: true });
  assert.equal((await stat("configs2/b.yml")).size, large.length);
  assert.equal((await history(true)).length, 0);
  await call(
    base + "/operations/prepare",
    { ...scope, plan: { op: "trash", path: "../x", version: old.version } },
    400,
  );
  await call(
    base + "/operations/prepare",
    { ...scope, plan: { op: "chmod", path, mode: 4095, version: old.version } },
    400,
  );
  const audit = JSON.stringify(
    db
      .prepare("SELECT detail_json FROM audit WHERE action='file.change'")
      .all(),
  );
  assert.ok(!audit.includes("port: 9001"));
  console.log(
    "durable mutations, UTF-8 BOM, conflicts, version rollback, chmod/chgrp, staged overwrite, directory backup and trash passed",
  );
}
