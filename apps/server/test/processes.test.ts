import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertValid } from "../../../tests/contracts/validate.mjs";
import { ProcessSession, processQuery, processPage } from "../src/processes.js";
import { parseProcesses, SshProcesses } from "../src/ssh-processes.js";
import { rolePermissions } from "../src/permissions.js";
const fixture = JSON.parse(
  readFileSync(
    new URL(
      "../../../contracts/v1/fixtures/valid/process-result.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const data = fixture.body.data;
test("bounded query, response, scope and redaction", () => {
  for (const bad of [
    { limit: "10000" },
    { sort: "cmdline" },
    { offset: "-1" },
    { argv: [] },
    { snapshot: "stale" },
    { q: ["a"] },
  ])
    assert.throws(() => processQuery(bad));
  const q = processQuery({});
  assert.deepEqual(processPage(data, q), data);
  for (const bad of [
    { items: [{ ...data.items[0], cmdline: "secret" }] },
    { counts: { S: 2 } },
    { parent: data.items[0] },
    { total: 99999 },
    { items: [] },
  ])
    assert.throws(() => processPage({ ...data, ...bad }, q));
  assert.throws(() => processPage(data, processQuery({}, "b".repeat(32))));
  for (const role of ["business", "auditor", "ops"] as const)
    assert.ok(!rolePermissions(role).some((p) => p.startsWith("processes.")));
});
test("simultaneous reads share one request and old replies cannot satisfy new requests", async () => {
  const session = new ProcessSession();
  const sent: any[] = [];
  const send = (type: string, body: any) => {
    sent.push({ v: 1, type, body });
    return true;
  };
  const q = processQuery({});
  const p = session.read(q, send),
    second = session.read(q, send);
  assert.equal(sent.length, 1);
  assertValid("process-query", sent[0]);
  session.receive({ ...fixture.body, request_id: sent[0].body.request_id });
  assert.deepEqual(await p, await second);
  const next = session.read(q, send);
  session.receive({ ...fixture.body, request_id: sent[0].body.request_id });
  session.close();
  await assert.rejects(next, /AGENT_OFFLINE/);
});
const raw =
  "100 4096 4 8192 50\n2\t1\tworker a\tS\t1001\tdev\t-\t1\t123\t-\t34\t10000\n3\t2\tworker b2\tR\t1001\tdev\tapp.service\t2\t1234\t157.1\t40\t9000\nEND 1\n";
test("SSH is explicit, read only, shared, bounded and revision bound", async () => {
  const cache = new SshProcesses();
  const q = processQuery({});
  assert.throws(() => cache.read("host/1", q));
  let n = 0;
  const collect = () =>
    cache.collect("host/1", async () => {
      n++;
      return raw;
    });
  await Promise.all([collect(), collect()]);
  assert.equal(n, 1);
  const page = cache.read("host/1", q);
  assert.equal(page.items[0]?.pid, 3);
  assert.ok(page.partial);
  const filtered = cache.read("host/1", processQuery({ q: "2" }));
  assert.deepEqual(
    filtered.items.map((row) => row.pid),
    [2],
  );
  assert.equal(cache.read("host/1", processQuery({ q: "WORK" })).total, 2);
  assertValid("device-processes", {
    v: 1,
    device_id: "host",
    source: "ssh",
    ...page,
  });
  assert.equal(
    cache.read("host/1", processQuery({ operable: "true" })).items.length,
    0,
  );
  assert.equal(
    cache.read(
      "host/1",
      processQuery({ snapshot: page.snapshot }, page.items[0]!.ref),
    ).parent?.pid,
    2,
  );
  assert.throws(() => cache.read("host/2", q));
  assert.throws(() => parseProcesses(raw.slice(0, -8)));
});

test("a failed audit write cannot suppress the next process read audit", () => {
  const session = new ProcessSession();
  assert.throws(
    () =>
      session.auditRead("actor", () => {
        throw new Error("audit unavailable");
      }),
    /audit unavailable/,
  );
  const logged: string[] = [];
  for (const actor of ["actor", "actor", "other"])
    session.auditRead(actor, () => logged.push(actor));
  assert.deepEqual(logged, ["actor", "other"]);
});
