import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const image = (arch) =>
  process.env["FLEET_UPGRADE_IMAGE_" + arch.toUpperCase()] ??
  "farhelm-agent-build:" + arch;
export const architectures = { arm64: "aarch64", amd64: "x86_64" };

async function command(bin, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.stdin.end(input);
    child.on("close", (code) => {
      if (code === 0) return resolve(stdout.trim());
      // Installer input can carry an enrollment capability. Do not log it.
      reject(
        new Error(
          bin +
            " " +
            args[0] +
            " failed (" +
            code +
            ")" +
            (input ? "" : ": " + stderr.slice(-512)),
        ),
      );
    });
  });
}

export async function upgradeHost(arch, fresh = false) {
  const machine =
    !fresh && process.env["FLEET_TEST_UPGRADE_VM_" + arch.toUpperCase()];
  if (machine) {
    // Only opt-in, blank, disposable OrbStack guests. Never target an existing install.
    assert.match(machine, /^fh-v033-verify-v038-[a-z0-9-]+$/);
    const exec = (args, input) =>
      command(
        "orb",
        ["run", "-m", machine, "-w", "/tmp", "-u", "root", "--", ...args],
        input,
      );
    await exec([
      "sh",
      "-ec",
      `test "$(cat /root/.fh-upgrade-disposable)" = farhelm-test-upgrade
      test "$(cat /proc/1/comm)" = systemd
      test ! -e /etc/farhelm-agent
      test ! -e /var/lib/farhelm-agent
      test ! -e /usr/local/bin/farhelm-agent
      test ! -e /etc/systemd/system/farhelm-agent.service
      ! id farhelm >/dev/null 2>&1`,
    ]);
    assert.equal(await exec(["uname", "-m"]), architectures[arch]);
    const service = (action) =>
      exec(["systemctl", action, "farhelm-agent.service"]);
    return {
      arch,
      mode: "systemd",
      exec,
      stop: () => service("stop"),
      async start(reboot) {
        if (reboot) {
          await service("is-enabled");
          const marker = "/run/fh-upgrade-" + randomUUID();
          await exec(["touch", marker]);
          await command("orb", ["restart", machine]);
          await exec(["test", "!", "-e", marker]);
        } else await service("start");
      },
      async close() {
        await exec([
          "sh",
          "-ec",
          "if test -e /etc/systemd/system/farhelm-agent.service; then systemctl disable --now farhelm-agent.service; fi",
        ]);
      },
    };
  }
  const name = "farhelm-upgrade-" + arch + "-" + randomUUID();
  await command("docker", [
    "run",
    "--rm",
    "--init",
    "-d",
    "--platform",
    "linux/" + arch,
    "--name",
    name,
    "--user",
    "0",
    "--entrypoint",
    "bash",
    image(arch),
    "-c",
    "sleep infinity",
  ]);
  const exec = (args, input) =>
    command("docker", ["exec", "-i", name, ...args], input);
  return {
    arch,
    mode: "background",
    exec,
    stop: () => exec(["pkill", "-TERM", "-u", "farhelm"]),
    start: () =>
      command("docker", [
        "exec",
        "-d",
        name,
        "/usr/local/libexec/farhelm-agent-background",
      ]),
    close: () => command("docker", ["rm", "-f", name]),
  };
}

// Build a real ELF with matching metadata. It either exits immediately or
// stays alive beyond the supervisor's confirmation window without connecting.
export async function trialPackage(temp, arch, version, failure) {
  const machine = architectures[arch];
  const fixtures = join(temp, "fixtures");
  mkdirSync(fixtures, { recursive: true });
  const name = "trial-" + arch;
  const supplied =
    process.env["FLEET_TEST_BROKEN_AGENT_BIN_" + arch.toUpperCase()] ??
    (arch === "arm64" && process.env.FLEET_TEST_BROKEN_AGENT_BIN);
  const path = join(fixtures, name);
  if (supplied) writeFileSync(path, readFileSync(supplied));
  else
    await command("docker", [
      "run",
      "--rm",
      "--network",
      "none",
      "--platform",
      "linux/" + arch,
      "--mount",
      "type=bind,source=" + fixtures + ",target=/out",
      "--mount",
      "type=bind,source=" +
        join(import.meta.dirname, "upgrade-trial.rs") +
        ",target=/trial.rs,readonly",
      "-e",
      "TRIAL_VERSION=" + version,
      "-e",
      "TRIAL_FAILURE=" + failure,
      "--entrypoint",
      "rustc",
      image(arch),
      "--target",
      machine + "-unknown-linux-musl",
      "/trial.rs",
      "-O",
      "-o",
      "/out/" + name,
    ]);
  const bytes = readFileSync(path);
  writeFileSync(
    path + ".json",
    JSON.stringify({
      arch: machine,
      version,
      upgrade_protocol: 1,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    }),
  );
  return path;
}
