import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { verifyCoverage } from "./agents.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";
const { WebSocket } = createRequire(
  new URL("../../apps/server/package.json", import.meta.url),
)("ws");
const sample = JSON.parse(
  readFileSync("contracts/v1/fixtures/valid/agent-metrics-sample.json", "utf8"),
).body;
// Only connect to the lab's own loopback server. No external endpoint, key or token inputs.
export async function connect(ctx) {
  const { report: r, raw, call, origin, ca, stop, cleanup, problem } = ctx;
  const clients = [];
  let closing = false,
    drain = false;
  const outage = r.scenario === "reconnect",
    period = 15000;
  r.protocol = {
    enrolled: 0,
    ready: 0,
    attempts: 0,
    rate_limited: 0,
    retry_hints: 0,
    renewals: 0,
    unexpected_disconnects: 0,
    samples_sent: 0,
    stages: [],
    synchronized: ctx.options.synchronized === 1,
  };
  const p = r.protocol;
  const active = () => !closing && !stop();
  const initial = Date.now();
  async function proof(c, purpose) {
    const path = "/api/agent/";
    const b = await raw(
      path + "challenge",
      {
        v: 1,
        purpose,
        public_key: c.key,
        ...(purpose === "enroll"
          ? { enrollment_token: c.ticket }
          : { device_id: c.id }),
      },
      "POST",
      null,
    );
    const signature = sign(
      null,
      Buffer.from(b.signing_payload, "base64"),
      c.signer,
    ).toString("base64");
    return raw(
      path + purpose,
      {
        v: 1,
        challenge_id: b.challenge_id,
        signature,
        ...(purpose === "enroll" ? { name: c.name } : {}),
      },
      "POST",
      null,
    );
  }
  function send(c, type, body) {
    if (c.ws?.readyState !== WebSocket.OPEN) return;
    c.ws.send(JSON.stringify({ v: 1, type, body }));
  }
  async function attempt(c, renew = false) {
    if (c.busy || !active()) return;
    c.busy = true;
    p.attempts++;
    try {
      if (!c.id) {
        c.id = (await proof(c, "enroll")).device_id;
        p.enrolled++;
      }
      const access = await proof(c, "auth");
      if (access.device_id !== c.id) throw Error("wrong device");
      if (!active()) return;
      if (renew) {
        send(c, "agent.reauth", { access_token: access.access_token });
        p.renewals++;
      } else {
        const ws = new WebSocket(
          origin.replace("https:", "wss:") + "/agent/ws",
          {
            ca,
            headers: {
              authorization: "Bearer " + access.access_token,
              "x-farhelm-host-metrics": "v1",
            },
            handshakeTimeout: 10000,
          },
        );
        c.ws = ws;
        ws.on("error", () => {});
        ws.on("message", (body) => {
          if (JSON.parse(body.toString()).type === "agent.metrics.start") {
            c.metrics = true;
            c.seq = 0;
            c.next = p.synchronized
              ? Math.ceil(Date.now() / period) * period
              : Date.now();
          }
        });
        ws.on("close", () => {
          if (c.ws !== ws) return;
          c.ws = undefined;
          c.metrics = false;
          if (active() && !c.planned) {
            p.unexpected_disconnects++;
            problem("unexpected socket close");
          }
          c.retry = Date.now() + 2000;
        });
        await once(ws, "open");
        c.heart = Date.now() + 2000;
        c.planned = false;
        send(c, "agent.hello", { agent_version: "sim/0.3.8" });
      }
      c.renew = access.expires_at - 30000;
      c.retry = 0;
      c.failures = 0;
    } catch (e) {
      if (e.status === 429) p.rate_limited++;
      else if (active()) problem("protocol " + (e.status ?? e.name));
      // Back off after a burst. A renewal has only 30 seconds before expiry.
      if (e.status === 429 && e.retryAfter > 0 && !renew) {
        p.retry_hints++;
        c.retry =
          Date.now() +
          Math.min(270, e.retryAfter) * 1000 +
          ((c.index * 317) % 1000);
      } else {
        const delay = renew
          ? 2000
          : Math.min(60000, 5000 * 2 ** Math.min(c.failures++, 4));
        c.retry = Date.now() + delay + (c.index % 31) * 100;
      }
    } finally {
      c.busy = false;
    }
  }
  const timer = setInterval(() => {
    if (!active()) return;
    const now = Date.now();
    for (const c of clients) {
      if (!c.ws) {
        if (!c.paused && now >= c.retry) void attempt(c);
        continue;
      }
      if (c.ws.readyState !== WebSocket.OPEN) continue;
      if (now >= c.renew && now >= c.retry) void attempt(c, true);
      if (now >= c.heart) {
        send(c, "agent.heartbeat", { agent_version: "sim/0.3.8" });
        c.heart = now + 2000;
      }
      if (!drain && c.metrics && now >= c.next) {
        send(c, "agent.metrics.sample", { ...sample, seq: ++c.seq });
        p.samples_sent++;
        c.next += period;
        if (c.next <= now) c.next = now + period;
      }
    }
  }, 100);
  cleanup.push(async () => {
    closing = true;
    clearInterval(timer);
    for (const c of clients) c.ws?.terminate();
  });
  const ready = () =>
    clients.filter((c) => c.metrics && c.ws?.readyState === WebSocket.OPEN)
      .length;
  async function waitAll() {
    const end = Date.now() + Math.max(180000, r.count * 2500);
    while (active() && ready() !== clients.length) {
      if (Date.now() > end) throw Error("connection ramp timed out");
      p.ready = ready();
      if (outage && p.outage_ms && Date.now() - (p.progress_at ?? 0) > 10000) {
        p.progress_at = Date.now();
        ctx.record();
      }
      await sleep(500);
    }
    p.ready = ready();
    ctx.record();
  }
  // Keep registration traffic separate from authentication and renewal for
  // large single-origin fleets. Every identity still uses the public API.
  const pending = [];
  const paced = r.count > 50;
  for (let i = 0; i < r.count && active(); i++) {
    const pair = generateKeyPairSync("ed25519");
    const c = {
      index: i,
      failures: 0,
      key: pair.publicKey
        .export({ format: "der", type: "spki" })
        .subarray(-32)
        .toString("base64"),
      signer: pair.privateKey,
      name: "sim-" + i,
      ticket: (await call("/enrollment-tokens", { v: 1, ttl_seconds: 3600 }))
        .enrollment_token,
    };
    pending.push(c);
    if (paced) {
      c.id = (await proof(c, "enroll")).device_id;
      p.enrolled++;
      if (p.enrolled % 50 === 0) ctx.record();
      await sleep(525);
    }
  }
  p.preparation_ms = Date.now() - initial;
  const first = Date.now();
  for (const [i, c] of pending.entries()) {
    if (!active()) throw Error("interrupted");
    if (paced) await sleep(Math.max(0, first + i * 530 - Date.now()));
    clients.push(c);
    await attempt(c);
    if ([10, 50, 100, 200, 300, 500, r.count].includes(i + 1)) {
      await waitAll();
      p.stages.push({ total: i + 1, ready: p.ready, ms: Date.now() - initial });
    }
  }
  if (!active()) throw Error("interrupted");
  if (outage) {
    // Separate the last successful delivery before the cut from recovery.
    drain = true;
    await sleep(500);
    const attempts = p.attempts,
      limited = p.rate_limited;
    const lost = Date.now();
    for (const c of clients) {
      c.paused = true;
      c.planned = true;
      c.ws.terminate();
    }
    await sleep(10000);
    p.outage_ms = Date.now() - lost;
    drain = false;
    p.closed = clients.filter((c) => !c.ws).length;
    if (p.closed !== r.count) problem("not all connections closed");
    const resume = Date.now();
    for (const c of clients) c.paused = false;
    await waitAll();
    delete p.progress_at;
    p.recovery_ms = Date.now() - resume;
    p.recovery_attempts = p.attempts - attempts;
    p.recovery_limited = p.rate_limited - limited;
  }
  const ids = clients.map((c) => c.id);
  ctx.observe = () => {
    p.ready = ready();
  };
  ctx.verify = async () => {
    drain = true;
    const until = Date.now() + 5000;
    while (
      Date.now() < until &&
      ctx.server.store.activity.host_samples < p.samples_sent
    )
      await sleep(50);
    p.ready = ready();
    p.observed = ctx.server.store.activity.host_samples;
    if (p.ready !== r.count || p.observed !== p.samples_sent)
      problem("protocol delivery mismatch");
    if (outage) {
      p.resumed_samples = clients.filter((c) => c.seq > 0).length;
      if (p.resumed_samples !== r.count) problem("missing post-outage sample");
    }
    verifyCoverage(ctx, ids, 0.995);
  };
  return ids;
}
