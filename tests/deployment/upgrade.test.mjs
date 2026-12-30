import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const upgrade = resolve("deploy/server/upgrade.sh");
const installer = resolve("install.sh");
const helper = resolve("deploy/server/upgrade-backup.mjs");
const read = (path) => readFileSync(path, "utf8");
const run = (file, ...args) =>
  spawnSync("bash", [file, ...args], { encoding: "utf8", timeout: 15000 });
function ok(result) {
  assert.equal(
    result.status,
    0,
    result.stdout + result.stderr + (result.error ?? ""),
  );
}

test("both entry points validate options before accessing systemd", () => {
  for (const file of [installer, upgrade]) ok(run("-n", file));
  assert.match(run(installer, "--help").stdout, /--upgrade/);
  for (const args of [
    ["--ref"],
    ["--ref", "../main"],
    ["--source", "--rollback"],
    ["--ref", "main", "--source", "."],
    ["--agent-binary"],
    ["--token-file"],
    ["--bad"],
    ["--rollback", "--skip-backup"],
    ["--rollback", "--source", "."],
  ]) {
    const result = run(installer, "--upgrade", ...args);
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /Missing value|Invalid|conflicts|Unknown option|used alone/,
    );
  }
  assert.match(
    run(installer, "--rollback", "--ref", "main").stderr,
    /used alone/,
  );
  assert.match(run(installer, "--upgrade", "--help").stdout, /farhelm-upgrade/);
});
test("ShellCheck installer and upgrader", (t) => {
  const result = spawnSync("shellcheck", [installer, upgrade], {
    encoding: "utf8",
  });
  if (result.error?.code === "ENOENT")
    return t.skip(
      "ShellCheck unavailable on host, also run by test:server:native",
    );
  ok(result);
});

function sqlite(path, sql) {
  const db = new DatabaseSync(path);
  try {
    return db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

// Exercise the production shell in a disposable tree. Substitute OS paths,
// privileges and service commands in the test copy only, never via sudo env.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "fh-upgrade-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = join(root, "opt/farhelm"),
    data = join(root, "var/lib/farhelm"),
    config = join(root, "etc/farhelm/server.env"),
    source = join(root, "source"),
    script = join(root, "upgrade.sh"),
    log = join(root, "calls"),
    db = join(data, "fleet.sqlite");
  const put = (path, content = "") => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content, { mode: 0o755 });
  };
  for (const dir of [
    "run/lock",
    "run/systemd/system",
    "opt/farhelm/runtime/bin",
    "source/lib",
    "source/apps/web",
  ])
    mkdirSync(join(root, dir), { recursive: true });
  const runtime = join(prefix, "runtime/bin");
  symlinkSync(process.execPath, join(runtime, "node"));
  put(
    join(runtime, "npm"),
    `#!/bin/bash
echo "npm $*" >> "${log}"
[[ ! -e "${root}/break-build" ]] || exit 1
mkdir -p apps/server/dist apps/web/dist
touch apps/server/dist/index.js apps/web/dist/index.html
`,
  );
  const mocks = `
uname() { if [[ $1 == -m ]]; then echo x86_64; else echo Linux; fi; }
id() { echo 123; }
chown() { :; }
flock() { :; }
runuser() { shift 3; "$@"; }
install() {
  local args=()
  while (($#)); do
    case "$1" in -o|-g) shift 2;; *) args+=("$1"); shift;; esac
  done
  command install "\${args[@]}"
}
systemctl() {
  echo "$*" >> "${log}"
  case "$1" in
    show) echo "path=${prefix}/agent/farhelm-agent ;";;
    restart) ! grep -aq broken "${prefix}/agent/farhelm-agent";;
    start) if [[ -f "${root}/fail-start" ]]; then rm "${root}/fail-start"; return 1; fi;;
  esac
}
sleep() { :; }
`;
  put(
    script,
    read(upgrade)
      .replaceAll(
        /\/(opt\/farhelm|var\/lib\/farhelm|etc\/farhelm|usr\/local\/bin|run\/systemd|run\/lock)/g,
        root + "$&",
      )
      .replace("set -Eeuo pipefail", "set -Eeuo pipefail\n" + mocks)
      .replace("EUID == 0", "1")
      .replace("as_farhelm timeout 30", "as_farhelm")
      .replace("major !== 24 || minor < 21 || ", "")
      .replace("do sleep 1; done", "do exit 1; done"),
  );
  copyFileSync(helper, join(root, "upgrade-backup.mjs"));
  put(config, "FLEET_PORT=8443\n");
  put(join(prefix, "installed"));
  put(join(prefix, "installer-owned"));
  for (const [dir, version] of [
    [join(prefix, "current"), "old"],
    [source, "new"],
  ]) {
    put(join(dir, "apps/server/package.json"), JSON.stringify({ version }));
    put(join(dir, "deploy/server/bootstrap.mjs"));
    put(join(dir, "deploy/server/healthcheck.mjs"));
  }
  put(join(prefix, "current/apps/server/dist/index.js"));
  put(join(prefix, "current/apps/web/dist/index.html"));
  put(join(source, "scripts/backup.py"));
  put(join(data, "certificates/private-ca.json"), "private CA");
  put(join(data, "credentials.key"), "key");
  put(join(data, "installation.json"), '{"v":1,"complete":true}');
  put(join(data, "ca.crt"), "original");
  const store = new DatabaseSync(db);
  store.exec(`CREATE TABLE users(name,totp); INSERT INTO users VALUES ('admin','enabled');
    CREATE TABLE devices(id); INSERT INTO devices VALUES ('local');
    CREATE TABLE private_certificate_authority(id); INSERT INTO private_certificate_authority VALUES (1);`);
  store.close();
  sqlite(join(data, "metrics.sqlite"), "CREATE TABLE retained_metrics(id)");
  function check() {
    assert.deepEqual(sqlite(db, "SELECT * FROM users"), [
      { name: "admin", totp: "enabled" },
    ]);
    assert.deepEqual(sqlite(db, "SELECT * FROM devices"), [{ id: "local" }]);
    assert.equal(read(config), "FLEET_PORT=8443\n");
    assert.equal(read(join(data, "ca.crt")), "original");
    assert.equal(read(join(data, "credentials.key")), "key");
    assert.equal(
      read(join(data, "certificates/private-ca.json")),
      "private CA",
    );
    assert.equal(
      readdirSync(prefix).some((n) => n.startsWith(".upgrade.")),
      false,
    );
  }
  const version = () =>
    JSON.parse(read(join(prefix, "current/apps/server/package.json"))).version;
  const update = (...args) => run(script, "--source", source, ...args);
  const rollback = () => run(script, "--rollback");
  return {
    root,
    prefix,
    source,
    config,
    log,
    put,
    data,
    db,
    version,
    update,
    rollback,
    check,
  };
}

test("download failure keeps the token out of arguments, preserves the running service and cleans staging", (t) => {
  const f = fixture(t);
  const script = join(f.root, "upgrade.sh");
  const file = join(f.root, "token");
  f.put(file, "fixture_token");
  f.put(
    script,
    read(script)
      .replace("as_farhelm curl -q", "mock_curl -q")
      .replace(
        "fetch() {",
        `mock_curl() {
  echo "$*" > "${f.log}"
  grep -q 'Bearer fixture_token' || return 1
  echo "download failed" >&2
  return 22
}
fetch() {`,
      ),
  );
  const result = run(script, "--ref", "release/test", "--token-file", file);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /download failed/);
  assert.match(read(f.log), /tarball\/release\/test/);
  assert.doesNotMatch(
    result.stdout + result.stderr + read(f.log),
    /fixture_token|stop farhelm|start farhelm/,
  );
  f.check();
});

test("build failure never stops service, backup failure restarts unchanged Server", (t) => {
  const f = fixture(t);
  f.put(join(f.root, "break-build"));
  assert.notEqual(f.update().status, 0);
  assert.match(read(f.log), /npm/);
  assert.doesNotMatch(read(f.log), /stop|start/);
  f.check();
  rmSync(join(f.root, "break-build"));
  symlinkSync(f.config, join(f.data, "link"));
  const failed = f.update();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Unsupported data entry/);
  assert.match(read(f.log), /stop farhelm.service[\s\S]*start farhelm.service/);
  assert.equal(f.version(), "old");
  assert.deepEqual(readdirSync(join(f.data, "backups")), []);
  f.check();
});

test("offline snapshots cover both databases, identities and configuration, keep five and restore manually", (t) => {
  const f = fixture(t);
  for (let i = 1; i <= 6; i++)
    f.put(join(f.data, `backups/pre-upgrade-2020100${i}T100000Z-abcdefgh/old`));
  const result = f.update();
  ok(result);
  assert.match(result.stdout, /Agent 升级/);
  assert.equal(f.version(), "new");
  for (const file of [
    "deploy/server/upgrade.sh",
    "deploy/server/upgrade-backup.mjs",
    "scripts/backup.py",
  ])
    assert.ok(existsSync(join(f.prefix, "current", file)));
  assert.equal(readdirSync(join(f.data, "backups")).length, 5);
  f.check();
  const meta = JSON.parse(read(join(f.prefix, "rollback.json")));
  assert.equal(meta.previous_version, "old");
  const dir = meta.previous_backup_dir;
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(read(join(dir, "server.env")), read(f.config));
  assert.deepEqual(
    sqlite(join(dir, "fleet.sqlite"), "SELECT id FROM devices"),
    [{ id: "local" }],
  );
  assert.ok(existsSync(join(dir, "metrics.sqlite")));
  assert.ok(!existsSync(join(dir, "backups")));
  for (const entry of JSON.parse(read(join(dir, "backup-manifest.json")))) {
    const path = join(dir, entry.path);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(path).size, entry.size);
    assert.equal(
      createHash("sha256").update(readFileSync(path)).digest("hex"),
      entry.sha256,
    );
  }
  sqlite(f.db, "DROP TABLE users");
  f.put(join(f.data, "ca.crt"), "overwritten");
  f.put(join(f.data, "new-state"));
  const before = read(f.log);
  const previousEntry = join(f.prefix, "previous/deploy/server/bootstrap.mjs");
  f.put(previousEntry, "changed");
  assert.match(f.rollback().stderr, /Previous Server integrity/);
  assert.equal(read(f.log), before);
  f.put(previousEntry);
  f.put(join(dir, "ca.crt"), "tampered");
  assert.notEqual(f.rollback().status, 0);
  assert.equal(read(f.log), before);
  f.put(join(dir, "ca.crt"), "original");
  ok(f.rollback());
  assert.equal(f.version(), "old");
  assert.ok(!existsSync(join(f.data, "new-state")));
  f.check();
  assert.notEqual(f.rollback().status, 0);
});

test("failed health after destructive migration restores code, database and keys even with --skip-backup", (t) => {
  const f = fixture(t);
  f.put(
    join(f.source, "deploy/server/healthcheck.mjs"),
    `
    import {DatabaseSync} from 'node:sqlite';
    import {writeFileSync} from 'node:fs';
    const dir=process.env.FLEET_DATA_DIR;
    new DatabaseSync(dir+'/fleet.sqlite').exec('DROP TABLE devices');
    writeFileSync(dir+'/credentials.key','changed');
    writeFileSync(dir+'/migration','changed');
    console.error('migration ran');
    process.exit(1);
  `,
  );
  const result = f.update("--skip-backup");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /migration ran/);
  assert.match(result.stderr, /journalctl -u farhelm/);
  assert.match(result.stdout, /restored and healthy/);
  assert.equal(f.version(), "old");
  assert.ok(!existsSync(join(f.data, "migration")));
  f.check();
});

test("startup failure rolls back, successful temporary snapshot is discarded", (t) => {
  const f = fixture(t);
  f.put(join(f.root, "fail-start"));
  const result = f.update();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /restored and healthy/);
  assert.equal(f.version(), "old");
  f.check();
  const count = readdirSync(join(f.data, "backups")).length;
  ok(f.update("--skip-backup"));
  assert.equal(readdirSync(join(f.data, "backups")).length, count);
  assert.notEqual(f.rollback().status, 0);
  f.check();
});

test("local Linux Agent is replaced atomically and restarted independently, failed binary rolls back", (t) => {
  const f = fixture(t);
  const agent = join(f.prefix, "agent/farhelm-agent"),
    binary = join(f.source, "farhelm-agent-linux-x86_64");
  f.put(agent, "original");
  const elf = Buffer.alloc(80);
  elf.write("7f454c460201", "hex");
  elf.writeUInt16LE(62, 18);
  f.put(binary, elf);
  ok(f.update());
  assert.deepEqual(readFileSync(agent), elf);
  assert.equal(statSync(agent).mode & 0o777, 0o755);
  assert.equal(read(agent + ".previous"), "original");
  f.put(binary, Buffer.concat([elf, Buffer.from("broken")]));
  const failed = f.update("--agent-binary", binary);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Restoring previous binary/);
  assert.equal(read(f.log).match(/restart farhelm-agent.service/g).length, 3);
  assert.deepEqual(readFileSync(agent), elf);
  assert.equal(f.version(), "new");
  f.check();
});
