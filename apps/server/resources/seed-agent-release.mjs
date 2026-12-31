// Invoked only by the native installer/upgrader, with a trusted root-owned
// local binary. The Server never executes a downloaded or uploaded package.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const [path, arch] = process.argv.slice(2);
const data = process.env.FLEET_DATA_DIR;
const validVersion = (v) =>
  typeof v === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v);

function seed() {
  if (process.getuid() === 0 || !data || !["x86_64", "aarch64"].includes(arch))
    throw Error();
  const file = lstatSync(path);
  if (!file.isFile() || file.size < 64 || file.size > 64 * 1024 * 1024)
    throw Error();
  const bytes = readFileSync(path);
  if (
    bytes.subarray(0, 6).toString("hex") !== "7f454c460201" ||
    bytes.readUInt16LE(18) !== (arch === "aarch64" ? 183 : 62)
  )
    throw Error();
  const info = JSON.parse(
    execFileSync(path, ["--build-info"], {
      env: {},
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      killSignal: "SIGKILL",
      maxBuffer: 4096,
    }),
  );
  if (
    info.arch !== arch ||
    info.upgrade_protocol !== 1 ||
    !validVersion(info.version)
  )
    throw Error();

  const dir = join(data, "agent-dist");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Error();
  const target = join(dir, "farhelm-agent-linux-" + arch);
  const metadata = target + ".json";
  if (existsSync(metadata)) {
    const stat = lstatSync(metadata);
    if (!stat.isFile() || stat.size > 4096) throw Error();
    const old = JSON.parse(readFileSync(metadata, "utf8"));
    if (old.arch !== arch || !validVersion(old.version)) throw Error();
    const prior = old.version.split(".").map(Number);
    const delta = info.version.split(".").map((v, i) => Number(v) - prior[i]);
    if ((delta.find((part) => part !== 0) ?? 0) <= 0) return;
  }
  const manifest = {
    arch,
    version: info.version,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    upgrade_protocol: 1,
  };
  const tmp = mkdtempSync(join(dir, ".seed-"));
  try {
    const binary = join(tmp, "agent");
    const json = join(tmp, "manifest");
    writeFileSync(binary, bytes, { flush: true });
    writeFileSync(json, JSON.stringify(manifest) + "\n", { flush: true });
    chmodSync(binary, 0o644);
    chmodSync(json, 0o644);
    // The manifest is the publication point. Readers verify both files.
    renameSync(binary, target);
    renameSync(json, metadata);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

try {
  seed();
} catch {
  console.error(
    "Skipping local Agent package import: no usable binary or build information.",
  );
  process.exitCode = 1;
}
