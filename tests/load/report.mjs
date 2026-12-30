import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { createHistogram } from "node:perf_hooks";
import { dailyEstimate } from "./day.mjs";

const budgets = {
  page: 150,
  detail: 100,
  day: 300,
  week: 800,
  overview: 300,
  alerts: 200,
  inbox: 100,
  command: 300,
};

export class Latency {
  #routes = new Map();
  async measure(key, work) {
    const h = this.#routes.get(key) ?? {
      hist: createHistogram(),
      failures: 0,
      limited: 0,
      errors: 0,
    };
    this.#routes.set(key, h);
    const start = performance.now();
    try {
      return await work();
    } catch (e) {
      h.failures++;
      if (e.status >= 500) h.errors++;
      if (e.status === 429) h.limited++;
      throw e;
    } finally {
      h.hist.record(
        Math.max(1, Math.round((performance.now() - start) * 1000)),
      );
    }
  }
  read() {
    return Object.fromEntries(
      [...this.#routes].map(([k, { hist, failures, errors, limited }]) => [
        k,
        {
          count: hist.count,
          failures,
          errors,
          limited,
          p50: hist.percentile(50) / 1000,
          p95: hist.percentile(95) / 1000,
          p99: hist.percentile(99) / 1000,
          target: budgets[k] ?? null,
        },
      ]),
    );
  }
}
export function render(r) {
  const rows = Object.entries(r.http).map(([name, h]) =>
    [
      name,
      h.count,
      h.failures,
      h.errors,
      h.limited,
      h.p50,
      h.p95,
      h.p99,
      h.target ?? "—",
    ].join(" | "),
  );
  return [
    "# 遥舵负载记录",
    "",
    `场景 ${r.scenario}，状态 ${r.state}，提交 ${r.revision}，版本 ${r.version}。${r.runtime}。`,
    `设备 ${r.count}，观察者 ${r.observers}，预热 ${r.warmup} 秒，已测 ${r.elapsed} / ${r.duration} 秒。`,
    `进程平均 ${r.cores ?? "—"} 核，RSS 峰值 ${r.peak_rss ?? "—"} 字节。${r.note}`,
    "",
    "| 操作 | 请求 | 失败 | 5xx | 429 | P50 ms | P95 ms | P99 ms | 目标 P95 ms |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map((s) => "| " + s + " |"),
    "",
    ...(r.matrix ?? []).flatMap(({ readers, rounds, http }) => [
      `### ${readers} 位观察者，${rounds} 轮`,
      "",
      "| 操作 | 请求 | 失败 | 429 | P95 ms | 目标 P95 ms |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
      ...Object.entries(http).map(
        ([name, h]) =>
          `| ${name} | ${h.count} | ${h.failures} | ${h.limited} | ${h.p95} | ${h.target ?? "—"} |`,
      ),
      "",
    ]),
    "完整等级的判定另见验收报告。",
    ...(r.problems ?? []).map((p) => "- " + p),
    ...dailyEstimate(r),
    "",
  ].join("\n");
}
export function save(path, r) {
  mkdirSync(dirname(path), { recursive: true });
  for (const [ext, body] of [
    ["json", JSON.stringify(r, null, 2) + "\n"],
    ["md", render(r)],
  ]) {
    const dest = path + "." + ext;
    writeFileSync(dest + ".tmp", body, { mode: 0o600 });
    renameSync(dest + ".tmp", dest);
  }
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const file = process.argv[2];
  if (!file || !basename(file).endsWith(".json"))
    throw Error("provide a load report JSON path");
  process.stdout.write(render(JSON.parse(readFileSync(join(file), "utf8"))));
}
