import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { statfsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { MetricHistory } from "../../apps/server/dist/metric-history.js";
import { defaultRule } from "../../apps/server/dist/alert-rules.js";

// Generate rollup records directly. This tests reading and indexing, not ingestion.
export async function seedHistory(ctx, ids) {
  const { report: r, dataDir } = ctx,
    dense = ctx.options.dense === 1;
  const space = statfsSync(dataDir);
  if (dense && space.bavail * space.bsize < 10 * 1024 ** 3)
    throw Error("dense fixtures need 10 GiB free");
  const bootstrap = new MetricHistory(dataDir);
  await bootstrap.catalog(ids[0], "disks");
  await bootstrap.close();
  const db = new DatabaseSync(join(dataDir, "metrics.sqlite"));
  try {
    // Only the isolated, empty fixture DB is writable here.
    // Build its secondary index once after the bulk load.
    if (dense) db.exec("DROP INDEX expiry");
    const seed =
      db.prepare(`WITH RECURSIVE series(at) AS (SELECT $begin UNION ALL SELECT at+$stride FROM series WHERE at+$stride<$end)
 INSERT INTO samples SELECT $device,$kind,$entity,$grain,at,json_object($metric,json_array(42*$grain,$grain,40,44,at,42,at,$grain/15000,$grain,0,at)) FROM series`);
    const kinds = [["host", "", "cpu_percent", 60000]];
    if (dense)
      kinds.push(
        ["network", "", "curr_estab", 60000],
        ...[0, 1, 2, 3].map((i) => [
          "interfaces",
          "eth" + i,
          "rx_bytes_per_sec",
          300000,
        ]),
        ...[0, 1].map((i) => ["disks", "disk" + i, "read_iops", 300000]),
      );
    r.history_rows = 0;
    r.history_model = dense
      ? "8 objects, one metric per object"
      : "336 CPU rows per device";
    const end = Math.floor(Date.now() / 300000) * 300000;
    for (const [i, device] of ids.entries()) {
      if (ctx.stop()) throw Error("interrupted");
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const [kind, entity, metric, grain] of kinds) {
          r.history_rows += Number(
            seed.run({
              device,
              kind,
              entity,
              metric,
              grain,
              stride: dense ? grain : 1800000,
              begin: end - 604800000,
              end,
            }).changes,
          );
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      if (i % 25 === 0) {
        ctx.record();
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    if (dense) db.exec("CREATE INDEX expiry ON samples(grain,at)");
  } finally {
    db.close();
  }
}
function incidents(ctx, ids) {
  const { db } = ctx.server.store,
    r = ctx.report;
  const past = ctx.options.dense ? 100000 : ids.length * 2;
  const now = Date.now(),
    rules = ["cpu", "memory"].map((kind) => defaultRule(kind));
  const alert =
    db.prepare(`INSERT INTO alerts(id,device_id,kind,subject,label,rule_id,rule_json,severity,first_at,opened_at,last_at,last_bad_at,value,peak,samples,reason,reminded_at,closed_at,disposition)
 VALUES(?,?,?,'','',?,?,'warning',?,?,?,?,94,95,30,'threshold',?,?,?)`);
  const event = db.prepare(
    "INSERT INTO alert_events(alert_id,at,event,note,severity) VALUES(?,?,'opened','','warning')",
  );
  const notification = db.prepare(
    "INSERT INTO alert_notifications(id,at) VALUES(?,?)",
  );
  ctx.server.store.transaction(() => {
    for (let i = 0; i < past + ids.length * 2; i++) {
      const closed = i < past,
        id = "load-" + i,
        device = ids[i % ids.length],
        at = now - 60000 - (i % 10000) * 60000;
      const rule = rules[Math.floor(i / ids.length) % 2];
      alert.run(
        id,
        device,
        rule.kind,
        rule.id,
        JSON.stringify(rule),
        at,
        at,
        at,
        at,
        at,
        closed ? at + 30000 : null,
        closed ? "recovered" : null,
      );
      if (closed) notification.run(event.run(id, at).lastInsertRowid, at);
    }
  });
  r.incidents = { closed: past, active: ids.length * 2, notifications: past };
}
function background(ctx, ids) {
  const { store } = ctx.server,
    { db } = store,
    r = ctx.report,
    now = Date.now();
  const actor = db
    .prepare("SELECT id FROM users WHERE username='admin'")
    .get().id;
  const task = db.prepare(
    "INSERT INTO tasks(id,device_id,actor_id,task_json,payload_hash,status,created_at,updated_at) VALUES(?,?,?,'{}',?,'SUCCEEDED',?,?)",
  );
  const audit = db.prepare(
    "INSERT INTO audit(at,actor_id,device_id,action,detail_json) VALUES(?,?,?,'device.viewed','{}')",
  );
  const role = db.prepare(
    "INSERT INTO access_roles(id,name,description,permissions,created_at,updated_at) VALUES(?,?,'','[\"devices.read\"]',?,?)",
  );
  store.transaction(() => {
    for (let i = 0; i < 10; i++) role.run("r" + i, "role " + i, now, now);
    for (let i = 0; i < 100000; i++)
      task.run("t" + i, ids[i % ids.length], actor, "h" + i, now - i, now - i);
    for (let i = 0; i < 500000; i++)
      audit.run(now - i, actor, ids[i % ids.length]);
  });
  if (r.scenario === "matrix")
    db.prepare(
      "UPDATE access_roles SET permissions=? WHERE id GLOB 'r[0-9]'",
    ).run(JSON.stringify(["devices.read", "alerts.read", "metrics.read"]));
  for (let i = 0; i < 28; i++) {
    const u = store.seedUser({
      username: "loaduser" + i,
      password: ctx.password,
      role: "business",
      deviceScope:
        r.scenario === "matrix" && i < 19 ? "*" : [ids[i % ids.length]],
    });
    db.prepare("INSERT INTO user_roles VALUES(?,?)").run(u.id, "r" + (i % 10));
  }
  r.background = { tasks: 100000, audit: 500000, users: 30, custom_roles: 10 };
}
export async function prepare(ctx) {
  const {
      server: { store },
      report: r,
      call,
      login,
      password,
    } = ctx,
    { db } = store;
  const ids = Array.from(
    { length: r.count },
    (_, i) => "bench-" + String(i).padStart(4, "0"),
  );
  store.transaction(() => {
    const add = db.prepare(
      "INSERT INTO devices(id,public_key,name,created_at) VALUES(?,?,?,?)",
    );
    const group = db.prepare(
      "INSERT INTO device_groups(id,name,description,created_at,updated_at) VALUES(?,?,'',1,1)",
    );
    const member = db.prepare("INSERT INTO device_group_members VALUES(?,?)");
    for (const [i, id] of ids.entries()) {
      if (i < 25) group.run("g" + i, "group " + i);
      add.run(id, id, id, 1000 + i);
      member.run(id, "g" + (i % 25));
    }
  });
  r.groups = Math.min(25, r.count);
  store.seedUser({
    username: "restricted",
    password,
    role: "ops",
    deviceScope: [ids[0]],
  });
  const restricted = await login("restricted");
  const loginAt = Date.now();
  const { secret } = await call("/api-tokens", {
    v: 1,
    name: "load-read",
    permissions: ["devices.read"],
    device_scope: [ids[0]],
    expires_at: Date.now() + 86400000,
  });
  ctx.restricted = async (kind) => {
    const tokens =
      kind === "user"
        ? [restricted]
        : kind === "token"
          ? [secret]
          : [restricted, secret];
    for (const token of tokens) {
      const result = await call(
        "/devices?page=1&limit=50",
        undefined,
        "GET",
        token,
      );
      if (
        result.page.total !== 1 ||
        result.devices.length !== 1 ||
        result.devices[0]?.id !== ids[0]
      )
        throw Error("device scope mismatch");
    }
  };
  if (ctx.options.dense) {
    background(ctx, ids);
    ctx.record();
  }
  if (r.scenario === "alerts" || ctx.options.dense) incidents(ctx, ids);
  if (r.scenario !== "smoke" || ctx.options.dense) await seedHistory(ctx, ids);
  if (r.scenario === "matrix") {
    // A fresh IP may log in 20 times per minute including setup.
    ctx.readers = [];
    for (let i = 0; i < 19; i++) {
      if (i === 18) await sleep(Math.max(0, loginAt + 60500 - Date.now()));
      ctx.readers.push(await login("loaduser" + i));
    }
  }
  return ids;
}
