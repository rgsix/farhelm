import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { backgroundBrowser, backgroundCheck } from "./visibility.mjs";
import { buildServer } from "../../apps/server/dist/server.js";
const root = mkdtempSync(join(tmpdir(), "fh-load-web-")),
  tls = join(root, "tls"),
  output = resolve(".test-output/load/web");
let server, browser;
try {
  mkdirSync(output, { recursive: true });
  const password = randomUUID();
  execFileSync("bash", ["deploy/dev/generate-tls.sh", tls], {
    stdio: "ignore",
  });
  server = await buildServer({
    dataDir: join(root, "data"),
    tlsCert: join(tls, "server.crt"),
    tlsKey: join(tls, "server.key"),
    adminUsername: "admin",
    adminPassword: password,
    webDist: resolve("apps/web/dist"),
  });
  const add = server.store.db.prepare(
    "INSERT INTO devices(id,name,public_key,created_at) VALUES(?,?,?,?)",
  );
  server.store.transaction(() => {
    for (let i = 0; i < 500; i++)
      add.run("device-" + i, "负载设备 " + i, "test-" + i, Date.now());
  });
  await server.app.listen({ host: "127.0.0.1", port: 0 });
  const url = "https://127.0.0.1:" + server.app.server.address().port + "/#/";
  const background = process.argv.includes("--background");
  browser = background
    ? await backgroundBrowser(root)
    : await chromium.launch({
        headless: true,
        executablePath: process.env.FLEET_CHROMIUM_BIN || undefined,
      });
  const page = background
    ? browser.page
    : await browser.newPage({
        ignoreHTTPSErrors: true,
        viewport: { width: 1440, height: 960 },
      });
  const problems = [];
  page.on("pageerror", (e) => problems.push(e.name));
  page.on("response", (r) => {
    if (r.status() >= 500 || r.status() === 429) problems.push(r.status());
  });
  await page.goto(url + "settings");
  await page.getByLabel("账号", { exact: true }).fill("admin");
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录 →" }).click();
  const panel = page.getByRole("region", { name: "平台运行状态", exact: true });
  await panel.getByRole("button", { name: "查看运行状态" }).click();
  await expect(panel).toContainText("0 / 500");
  await panel.getByRole("button", { name: "24 小时" }).click();
  await expect(panel).toContainText("P99");
  if (background) await backgroundCheck(browser, output, problems);
  else {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 980 });
      await expect
        .poll(() =>
          page.evaluate(
            () => document.documentElement.scrollWidth - innerWidth,
          ),
        )
        .toBeLessThanOrEqual(1);
      await panel.screenshot({
        path: join(output, "platform-" + width + ".png"),
      });
    }
    await page.setViewportSize({ width: 1440, height: 980 });
    const times = [];
    for (let i = 0; i < 200; i++) {
      const n = (i * 17) % 500,
        start = performance.now();
      await page.goto(url + "devices/device-" + n);
      await expect(
        page.getByRole("heading", { name: "负载设备 " + n, exact: true }),
      ).toBeVisible();
      times.push(performance.now() - start);
      // Model a user opening two device pages per second, keeping normal IP limits.
      await page.waitForTimeout(Math.max(0, 500 - times.at(-1)));
    }
    times.sort((a, b) => a - b);
    const report = {
      min_interval_ms: 500,
      devices: 500,
      switches: times.length,
      p95_ms: times[189],
      max_ms: times.at(-1),
      problems,
    };
    writeFileSync(
      join(output, "switches.json"),
      JSON.stringify(report, null, 2) + "\n",
    );
    console.log(report);
    assert.deepEqual(problems, []);
    assert.ok(report.p95_ms <= 500);
  }
} finally {
  await browser?.close();
  await server?.app.close();
  rmSync(root, { recursive: true, force: true });
}
