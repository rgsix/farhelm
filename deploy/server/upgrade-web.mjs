// Only invoked as farhelm. Never follow a data-directory symlink as root.
// The parent opens the private copy for redirection before dropping privileges.
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const [action, ...args] = process.argv.slice(2);
const dir = join(process.env.FLEET_DATA_DIR, "web-upgrade");
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function directory() {
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  // Pin the directory across lstat/open/unlink even if another process renames it.
  const root = process.platform === "linux" ? "/proc/self/fd/" + fd : dir;
  return { fd, root };
}

function take() {
  const entry = lstatSync(dir);
  if (entry.isSymbolicLink()) {
    unlinkSync(dir); // Remove only the link so PathExists cannot spin.
    throw Error();
  }
  const { fd: parent, root } = directory();
  if (entry.uid === process.getuid()) fchmodSync(parent, 0o700);
  const request = join(root, "request.json");
  const claimed = join(root, ".consumed-" + randomUUID());
  renameSync(request, claimed);
  try {
    const entry = lstatSync(claimed);
    if (!entry.isFile() || entry.isSymbolicLink()) throw Error();
    const fd = openSync(claimed, constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid() ||
        stat.size > 4096 ||
        stat.nlink !== 1 ||
        stat.ino !== entry.ino ||
        stat.dev !== entry.dev
      )
        throw Error();
      const bytes = Buffer.alloc(4097);
      const n = readSync(fd, bytes);
      if (!n || n !== stat.size || fstatSync(fd).size !== n) throw Error();
      writeFileSync(1, bytes.subarray(0, n));
    } finally {
      closeSync(fd);
    }
  } finally {
    // An invalid directory remains quarantined, never recursively delete it.
    if (!lstatSync(claimed).isDirectory()) unlinkSync(claimed);
  }
}

function parse() {
  try {
    return JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return null;
  }
}
function validate(installed) {
  const r = parse();
  const now = Date.now();
  const id =
    typeof r?.request_id === "string" &&
    /^[a-zA-Z0-9-]{8,64}$/.test(r.request_id)
      ? r.request_id
      : null;
  const tag =
    typeof r?.target_tag === "string" &&
    r.target_tag.length <= 64 &&
    r.target_tag.startsWith("v") &&
    stable.test(r.target_tag.slice(1))
      ? r.target_tag
      : null;
  const at =
    Number.isSafeInteger(r?.requested_at) && r.requested_at > 0
      ? r.requested_at
      : null;
  let reason = "invalid";
  if (
    id &&
    tag &&
    at &&
    stable.test(installed) &&
    Object.keys(r).every((k) =>
      ["request_id", "target_tag", "requested_at", "requested_by"].includes(k),
    ) &&
    (r.requested_by === undefined ||
      (typeof r.requested_by === "string" &&
        /^[^\0\r\n]{1,128}$/.test(r.requested_by)))
  ) {
    if (at > now || now - at > 300_000) reason = "expired";
    else {
      const old = installed.split(".");
      const diff = tag
        .slice(1)
        .split(".")
        .map((part, i) => BigInt(part) - BigInt(old[i]))
        .find((n) => n !== 0n);
      reason = diff !== undefined && diff > 0n ? "ok" : "older";
    }
  }
  console.log(id ?? randomUUID(), tag ?? "-", at ?? now, reason);
}

function release(tag) {
  const r = parse();
  if (
    r?.tag_name !== tag ||
    r.draft !== false ||
    r.prerelease !== false ||
    typeof r.published_at !== "string" ||
    !Number.isFinite(Date.parse(r.published_at))
  )
    throw Error();
}

function status(state, id, from, tag, at, backup, error) {
  const now = Date.now();
  const target = tag && tag !== "-" ? tag : null;
  const version = target?.slice(1) ?? null;
  const job = {
    v: 1,
    request_id: id || randomUUID(),
    state,
    from_version: stable.test(from) ? from : null,
    target_tag: target,
    target_version: version,
    to_version: state === "succeeded" ? version : null,
    backup_dir: backup || null,
    error: error || null,
    requested_at: Number(at) || now,
    updated_at: now,
    finished_at: ["succeeded", "rolled_back", "failed"].includes(state)
      ? now
      : null,
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { fd, root } = directory();
  fchmodSync(fd, 0o700);
  const tmp = join(root, ".status-" + randomUUID());
  writeFileSync(tmp, JSON.stringify(job) + "\n", {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  renameSync(tmp, join(root, "status.json"));
}

try {
  if (process.getuid() === 0) throw Error();
  switch (action) {
    case "take":
      take();
      break;
    case "validate":
      validate(...args);
      break;
    case "release":
      release(...args);
      break;
    case "status":
      status(...args);
      break;
    default:
      throw Error();
  }
} catch {
  // Keep input, paths and GitHub response bodies out of the journal.
  console.error("Farhelm web upgrade: " + action + " failed");
  process.exitCode = 1;
}
