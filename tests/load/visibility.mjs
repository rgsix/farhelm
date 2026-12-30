import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";

// Use a disposable full browser. Playwright's default focus emulation keeps
// pages visible even when a second tab becomes active.
export async function backgroundBrowser(root) {
  const dir = join(root, "profile");
  const file = join(dir, "DevToolsActivePort");
  const child = spawn(
    process.env.FLEET_CHROMIUM_BIN || chromium.executablePath(),
    [
      "--headless",
      "--user-data-dir=" + dir,
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--disable-background-networking",
      "--no-first-run",
      "--ignore-certificate-errors",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let browser;
  const exited = once(child, "exit").catch(() => {});
  async function close() {
    try {
      await browser?.close();
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
      await exited;
    }
  }
  try {
    await expect.poll(() => existsSync(file), { timeout: 20000 }).toBe(true);
    const port = Number(readFileSync(file, "utf8").split("\n")[0]);
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + port, {
      noDefaults: true,
    });
    const page = browser.contexts()[0].pages()[0];
    await page.setViewportSize({ width: 1440, height: 960 });
    return { page, close, version: browser.version() };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function backgroundCheck({ page, version }, output, problems) {
  const isStatus = (res) =>
    new URL(res.url()).pathname === "/api/v1/settings/platform-status" &&
    res.status() === 200;
  const status = () => page.waitForResponse(isStatus, { timeout: 22000 });
  // Observe at least one successful automatic refresh before hiding the tab.
  await status();
  const context = page.context();
  const session = await context.newCDPSession(page);
  const opened = context.waitForEvent("page");
  await session.send("Target.createTarget", {
    url: "about:blank",
    newWindow: false,
    background: false,
  });
  await (await opened).bringToFront();
  const hidden = () => page.evaluate(() => document.hidden);
  await expect.poll(hidden).toBe(true);
  let requests = 0;
  const count = (req) => {
    if (new URL(req.url()).pathname.startsWith("/api/")) requests++;
  };
  page.on("request", count);
  const start = new Date().toISOString(),
    begin = performance.now();
  console.log("hidden", start);
  for (let i = 0; i < 30; i++) {
    await sleep(60000);
    assert.equal(await hidden(), true);
    if ((i + 1) % 5 === 0)
      console.log("hidden minutes", i + 1, "requests", requests);
  }
  page.off("request", count);
  const elapsed = performance.now() - begin;
  const resumed = status();
  const resume = performance.now();
  await page.bringToFront();
  await resumed;
  const report = {
    start,
    browser: version,
    hidden_ms: Math.round(elapsed),
    hidden_api_requests: requests,
    resume_status_ms: Math.round(performance.now() - resume),
    problems,
  };
  writeFileSync(
    join(output, "visibility.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(report);
  assert.equal(await hidden(), false);
  assert.equal(requests, 0);
  assert.ok(report.resume_status_ms <= 5000);
  assert.deepEqual(problems, []);
}
