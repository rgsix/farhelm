import { execFileSync } from "node:child_process";
import { expect } from "vitest";

export function checkResilientCommand(command: string, sudo: boolean) {
  expect(command).not.toMatch(/[\r\n]/);
  expect(command.match(/\bsudo\b/g) ?? []).toHaveLength(sudo ? 1 : 0);
  const prefix = sudo ? "sudo sh -eu -c " : "sh -eu -c ";
  expect(command.startsWith(prefix)).toBe(true);
  execFileSync("sh", ["-n", "-c", command]);

  // Let sh unpack the quoted arguments without invoking sudo or the job.
  const [launcher, shell, worker, script, jobShell, ...args] = execFileSync(
    "sh",
    ["-c", `printf '%s\\0' ${command.slice(prefix.length)}`],
    { encoding: "utf8" },
  )
    .split("\0")
    .slice(0, -1);
  expect([shell, jobShell]).toEqual(["sh", "sh"]);
  for (const body of [launcher, worker, script])
    execFileSync("sh", ["-n", "-c", body]);
  expect(launcher).toMatch(/umask 077.*mktemp -d .*output\.log/);
  expect(launcher).toMatch(/command -v setsid.*run=setsid.*run=nohup/);
  expect(launcher).toContain('</dev/null >>"$log" 2>&1 &');
  expect(worker).toMatch(/trap "" HUP PIPE.*sh -eu -c "\$@".*exit\.code/);
  return { script, args };
}
