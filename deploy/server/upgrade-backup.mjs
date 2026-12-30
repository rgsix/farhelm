// Invoked as farhelm. Never source server.env or execute code from a snapshot.
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";

process.umask(0o077);
const [action, data, name, digest] = process.argv.slice(2);
const backups = join(data, "backups");
const snapshot = join(backups, name);
const manifest = "backup-manifest.json";
const config = "server.env";
const pattern = /^pre-upgrade-\d{8}T\d{6}Z-[a-zA-Z0-9]{8}$/;
const databases = ["fleet.sqlite", "metrics.sqlite"];
const transient = /^(fleet|metrics)\.sqlite-(wal|shm|journal)$/;
// A rollback must not replay a queued request or restore an in-flight status.
const reserved = new Set(["backups", "lost+found", "web-upgrade"]);
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const sha = () => createHash("sha256");

function requireFile(path) {
  if (!stat(path)?.isFile()) throw Error(`Missing or unsafe file: ${path}`);
}

function copyTree(from, to) {
  const entry = lstatSync(from);
  if (entry.isDirectory()) {
    mkdirSync(to, { mode: 0o700 });
    for (const item of readdirSync(from))
      copyTree(join(from, item), join(to, item));
  } else if (entry.isFile()) {
    copyFileSync(from, to);
    chmodSync(to, 0o600);
  } else throw Error(`Unsupported data entry: ${from}`);
}

async function inventory(root, dir = "", files = []) {
  for (const item of readdirSync(join(root, dir)).sort()) {
    const path = join(dir, item);
    if (path === manifest) continue;
    const file = join(root, path);
    const entry = lstatSync(file);
    if (entry.isDirectory()) {
      await inventory(root, path, files);
    } else {
      requireFile(file);
      const hash = sha();
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      files.push({ path, size: entry.size, sha256: hash.digest("hex") });
    }
  }
  return files;
}

function checkRestoreSpace(files) {
  const { bavail, bsize } = statfsSync(backups);
  const needed = files.reduce(
    (blocks, file) => blocks + Math.ceil(file.size / bsize),
    0,
  );
  if (bavail < needed)
    throw Error("Insufficient space for a verified restore copy");
}

async function save() {
  const tmp = mkdtempSync(join(backups, ".snapshot-"));
  try {
    for (const file of databases) {
      const path = join(data, file);
      if (file === "metrics.sqlite" && !stat(path)) continue;
      requireFile(path);
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        if (file === "fleet.sqlite") {
          for (const [table, key] of [
            ["device_connections", "credentials.key"],
            ["private_certificate_authority", "certificates/private-ca.json"],
          ]) {
            if (
              db
                .prepare(
                  "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                )
                .get(table) &&
              db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get()
            )
              requireFile(join(data, key));
          }
        }
        await backup(db, join(tmp, file));
        chmodSync(join(tmp, file), 0o600);
      } finally {
        db.close();
      }
    }
    for (const item of readdirSync(data)) {
      if (
        reserved.has(item) ||
        databases.includes(item) ||
        transient.test(item) ||
        item === manifest
      )
        continue;
      if (item === config)
        throw Error("Reserved snapshot name in data directory: server.env");
      const path = join(data, item);
      if (
        ["admin.sock", "deployment.sock"].includes(item) &&
        lstatSync(path).isSocket()
      )
        continue;
      copyTree(path, join(tmp, item));
    }
    writeFileSync(join(tmp, config), readFileSync(0), { mode: 0o600 });
    const files = await inventory(tmp);
    checkRestoreSpace(files);
    const bytes = JSON.stringify(files, null, 2) + "\n";
    writeFileSync(join(tmp, manifest), bytes, { mode: 0o600 });
    if (stat(snapshot)) throw Error("Snapshot already exists");
    renameSync(tmp, snapshot);
    console.log(sha().update(bytes).digest("hex"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function verify(root) {
  if (!stat(root)?.isDirectory()) throw Error("Missing snapshot");
  for (const file of [manifest, config, "fleet.sqlite"])
    requireFile(join(root, file));
  const bytes = readFileSync(join(root, manifest));
  const files = await inventory(root);
  if (
    sha().update(bytes).digest("hex") !== digest ||
    JSON.stringify(files) !== JSON.stringify(JSON.parse(bytes))
  )
    throw Error("Snapshot integrity check failed");
  if (root === snapshot) checkRestoreSpace(files);
}

async function restore() {
  // Verify the actual staged copy before removing even a single live file.
  // Keep backups on their original filesystem, including on a separate data mount.
  const work = mkdtempSync(join(backups, ".restore-"));
  const incoming = join(work, "incoming");
  const outgoing = join(work, "outgoing");
  let keep = false;
  try {
    copyTree(snapshot, incoming);
    await verify(incoming);
    mkdirSync(outgoing, { mode: 0o700 });
    const moved = [],
      installed = [];
    try {
      for (const file of readdirSync(data)) {
        if (reserved.has(file)) continue;
        renameSync(join(data, file), join(outgoing, file));
        moved.push(file);
      }
      for (const file of readdirSync(incoming)) {
        if (file === manifest || file === config || reserved.has(file)) continue;
        renameSync(join(incoming, file), join(data, file));
        installed.push(file);
      }
    } catch (error) {
      keep = true;
      for (const file of installed)
        renameSync(join(data, file), join(incoming, file));
      for (const file of moved)
        renameSync(join(outgoing, file), join(data, file));
      keep = false;
      throw error;
    }
  } finally {
    if (keep) console.error(`Interrupted restore, preserved files at ${work}`);
    else rmSync(work, { recursive: true, force: true });
  }
}

if (!pattern.test(name) || !stat(data)?.isDirectory())
  throw Error("Invalid snapshot path");
if (action === "save" && !stat(backups)) mkdirSync(backups, { mode: 0o700 });
if (!stat(backups)?.isDirectory()) throw Error("Unsafe backup directory");
switch (action) {
  case "save":
    chmodSync(backups, 0o700);
    await save();
    break;
  case "verify":
    await verify(snapshot);
    break;
  case "restore":
    await restore();
    break;
  case "prune": {
    const older = readdirSync(backups)
      .filter(
        (file) =>
          pattern.test(file) &&
          file !== name &&
          stat(join(backups, file))?.isDirectory(),
      )
      .sort()
      .reverse();
    for (const file of older.slice(4))
      rmSync(join(backups, file), { recursive: true });
    break;
  }
  case "discard":
    rmSync(snapshot, { recursive: true });
    break;
  default:
    throw Error("Unknown snapshot action");
}
