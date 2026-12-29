import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  metricsByKind,
  historyQuery,
} from "../../apps/server/dist/metric-history.js";

// An isolated synthetic clock. No data or time is shared with the HTTPS query fixture.
export async function replay(ctx) {
  const file = join(ctx.root, "replay.sqlite");
  const worker = new Worker(
    new URL("../../apps/server/dist/metric-worker.js", import.meta.url),
    { workerData: { file } },
  );
  const { report: r } = ctx,
    rounds = ctx.options.rounds ?? 256;
  const now = Math.ceil(Date.now() / 15000) * 15000;
  const results = (r.replay = {
    rounds,
    completed: 0,
    rows: 0,
    trimmed: 0,
    peak_wal: 0,
    peak_job_ms: 0,
  });
  const objects = [
    ["host", ""],
    ["network", ""],
    ["interfaces", "eth0"],
    ["interfaces", "eth1"],
    ["interfaces", "eth2"],
    ["interfaces", "eth3"],
    ["disks", "disk0"],
    ["disks", "disk1"],
  ];
  const input = Array.from({ length: r.count }, (_, i) =>
    objects.map(([kind, id]) => ({
      device: "node-" + i,
      id,
      name: id,
      kind,
      ms: 15000,
      at: now,
      values: Object.fromEntries(
        metricsByKind[kind].map((k, n) => [k, 10 + n]),
      ),
    })),
  ).flat();
  const start = performance.now();
  try {
    for (let i = 0; i < rounds && !ctx.stop(); i++) {
      const at = now + 15000 * i;
      for (const row of input) row.at = at;
      const response = once(worker, "message", {
        signal: AbortSignal.timeout(30000),
      });
      const last = i === rounds - 1;
      worker.postMessage({
        id: i,
        now: at,
        rows: input,
        close: last,
        query: last
          ? historyQuery(
              "node-0",
              "host",
              { range: "1h", metrics: "cpu_percent" },
              false,
              at + 15000,
            )
          : undefined,
      });
      const [result] = await response;
      if (result.id !== i || result.error || result.degraded || result.dropped)
        throw Error("replay write failed");
      results.rows += input.length;
      results.completed++;
      results.trimmed = result.stats.trimmed;
      results.peak_job_ms = Math.max(result.ms, results.peak_job_ms);
      results.peak_wal = Math.max(
        results.peak_wal,
        statSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0,
      );
      if (last && result.value.series[0]?.count !== Math.min(rounds, 240))
        ctx.problem("raw hour coverage mismatch");
      if (i % 30 === 0) ctx.record();
    }
  } finally {
    await worker.terminate();
  }
  results.wall_ms = Math.round(performance.now() - start);
  if (ctx.stop()) throw Error("replay interrupted");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    results.raw = Number(
      db.prepare("SELECT count(*) n FROM samples WHERE grain=15000").get().n,
    );
    results.file_bytes = statSync(file).size;
    if (results.raw + results.trimmed !== results.rows)
      ctx.problem("raw retention mismatch");
    if (results.raw > input.length * 243) ctx.problem("expired backlog");
  } finally {
    db.close();
  }
}
