// Run on a known Linux runner of the requested architecture. Guest CPU strings
// alone cannot establish whether the underlying hardware is native.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const arch = process.argv[2];
assert.ok(["x86_64", "aarch64"].includes(arch), "Specify x86_64 or aarch64");
const output = join(root, ".test-output");
const report = join(output, "release-agent-" + arch + ".json");
rmSync(report, { force: true });
assert.equal(process.platform, "linux", "Run on Linux");
assert.notEqual(process.getuid(), 0, "Run as an unprivileged user");
assert.equal(process.arch, arch === "x86_64" ? "x64" : "arm64");
const run = (bin, args) =>
  execFileSync(bin, args, { cwd: root, encoding: "utf8" }).trim();
assert.equal(run("uname", ["-m"]), arch);
const cpu = readFileSync("/proc/cpuinfo", "utf8");
if (arch === "x86_64") {
  assert.match(cpu, /^vendor_id\s+:\s+(GenuineIntel|AuthenticAMD)\s*$/m);
  assert.doesNotMatch(release(), /orbstack|aarch64|arm64/i);
  assert.doesNotMatch(cpu, /^model name\s+:.*(?:QEMU|Rosetta)/im);
} else assert.match(cpu, /^CPU implementer\s*:/m);

const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const version = json(join(root, "package.json")).version;
for (const dir of ["", "apps/server", "apps/web"]) {
  const folder = join(root, dir);
  const lock = json(join(folder, "package-lock.json"));
  assert.equal(json(join(folder, "package.json")).version, version);
  assert.equal(lock.version, version);
  assert.equal(lock.packages[""].version, version);
}
const dist = resolve(
  process.env.FLEET_AGENT_DIST_DIR ?? join(root, ".dev/agent-dist"),
);
const binary = join(dist, "farhelm-agent-linux-" + arch);
const bytes = readFileSync(binary);
const manifest = json(binary + ".json");
assert.equal(manifest.version, version);
assert.equal(manifest.arch, arch);
assert.equal(manifest.upgrade_protocol, 1);
assert.equal(manifest.size, bytes.length);
assert.equal(manifest.sha256, createHash("sha256").update(bytes).digest("hex"));
assert.equal(bytes.subarray(0, 6).toString("hex"), "7f454c460201");
assert.equal(bytes.readUInt16LE(18), arch === "x86_64" ? 62 : 183);
assert.doesNotMatch(run("readelf", ["-lW", binary]), /^\s*INTERP\s/m);
assert.deepEqual(JSON.parse(run(binary, ["--build-info"])), {
  arch,
  version,
  upgrade_protocol: 1,
});

mkdirSync(output, { recursive: true });
process.env.FLEET_AGENT_BIN = binary;
delete process.env.FLEET_AGENT_DOCKER_IMAGE;
const terminal = join(output, "terminal-e2e.json");
rmSync(terminal, { force: true });
const tap = run(process.execPath, [
  "--import",
  "./apps/server/node_modules/tsx/dist/loader.mjs",
  "--test",
  "--test-reporter=tap",
  "tests/e2e/farhelm.test.ts",
]);
const passed = Number(tap.match(/^# pass (\d+)$/m)?.[1]);
assert.ok(passed > 0);
assert.equal(Number(tap.match(/^# tests (\d+)$/m)?.[1]), passed);
assert.equal(json(join(output, "e2e-environment.json")).binary, binary);
console.log("PASS", passed, "task E2E tests");
execFileSync(process.execPath, ["tests/e2e/terminal.mjs"], {
  cwd: root,
  stdio: "inherit",
});
const pty = json(terminal);
assert.ok(pty.passed && pty.actualRust && !pty.docker && pty.steps.length > 0);
const result = {
  completed_at: new Date().toISOString(),
  kernel: release(),
  node: process.version,
  arch,
  agent: manifest,
  non_root: true,
  task_tests: passed,
  terminal_checks: pty.steps.length,
};
writeFileSync(report, JSON.stringify(result, null, 2) + "\n");
console.log("PASS", report);
