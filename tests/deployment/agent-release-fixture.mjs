import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// The shell fixtures simulate service UIDs. Replace only execution of the
// synthetic Linux ELF, whose build-info JSON follows its header.
export const seedFixture = `
import childProcess from "node:child_process";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
process.getuid = () => 123;
childProcess.execFileSync = (file, args, options) => {
  if (args.length !== 1 || args[0] !== "--build-info" || Object.keys(options.env).length) throw Error();
  return readFileSync(file).subarray(64).toString();
};
syncBuiltinESMExports();
await import(${JSON.stringify(new URL("../../apps/server/resources/seed-agent-release.mjs", import.meta.url).href)});
`;

export function agentBinary(arch, version = "1.10.0", byte = 0) {
  const elf = Buffer.alloc(64, byte);
  elf.write("7f454c460201", "hex");
  elf.writeUInt16LE(arch === "aarch64" ? 183 : 62, 18);
  return Buffer.concat([
    elf,
    Buffer.from(JSON.stringify({ arch, version, upgrade_protocol: 1 })),
  ]);
}

export function assertSeed(data, arch, bytes, version = "1.10.0") {
  const file = join(data, "agent-dist/farhelm-agent-linux-" + arch);
  assert.deepEqual(readFileSync(file), bytes);
  const manifest = JSON.parse(readFileSync(file + ".json", "utf8"));
  assert.deepEqual(manifest, {
    arch,
    version,
    size: bytes.length,
    upgrade_protocol: 1,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  for (const path of [file, file + ".json"])
    assert.equal(statSync(path).mode & 0o777, 0o644);
  return manifest;
}
