import test from "node:test";
import assert from "node:assert/strict";
import {
  SocketSession,
  Snapshot,
  socketQuery,
  projectSockets,
} from "../src/network-sockets.js";
import type { User } from "../src/types.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";
const admin: User = {
  role: "admin",
  id: "one",
  username: "test",
  device_scope: "*",
};
const scoped: User = {
  ...admin,
  permissions: ["devices.read", "network.inspect"],
};
test("socket snapshots preserve sharing and separate UDP, local and privileged peer aggregates", () => {
  const s = new Snapshot(true);
  s.add(
    "owners",
    [1, 2].map((pid) => ({
      pid,
      ref: String(pid).repeat(32),
      user: "hidden-user",
      name: "worker",
      service: "app.service",
    })),
  );
  s.add("sockets", [
    [6, "::", 80, 10, null, 0, 3, 64, [0, 1]],
    [6, "::", 80, 10, null, 0, 0, 64, [1]],
    [6, "::1", 80, 1, "::2", 54321, null, null, [0]],
    [17, "127.0.0.1", 81, 7, null, 0, null, null, []],
  ]);
  const get = (u: User, v: Parameters<typeof socketQuery>[1], q = {}) => {
    const res = projectSockets(s, u, socketQuery(u, v, q));
    assertValid("network-sockets", { ...res, device_id: "one" });
    return res;
  };
  const list = get(admin, "listeners");
  assert.equal(list.tcp_listen, 2);
  assert.equal(list.endpoints, 2);
  assert.equal(list.udp_bound, 1);
  assert.equal(list.items[0]!.ownership, "shared");
  assert.equal(list.items[0]!.count, 1);
  assert.equal(get(scoped, "listeners", { q: "worker" }).total, 0);
  assert.equal(
    get(
      { ...scoped, permissions: [...scoped.permissions!, "services.read"] },
      "listeners",
      { q: "app.service" },
    ).items[0]!.owners.length,
    0,
  );
  assert.doesNotMatch(
    JSON.stringify(get(scoped, "listeners")),
    /54321|::2|worker|app.service|hidden-user/,
  );
  assert.throws(() => get(scoped, "connections/peers"));
  assert.throws(() =>
    get({ ...admin, api_token_id: "id" }, "connections/peers"),
  );
  assert.equal(
    get(
      {
        ...scoped,
        api_token_id: "id",
        permissions: [...scoped.permissions!, "network.peers"],
      },
      "connections/peers",
    ).ranked[0]!.label,
    "::2",
  );
  assert.throws(() => get(scoped, "connections/processes"));
  assert.equal(get(admin, "connections/peers").ranked[0]!.label, "::2");
  assert.equal(
    get(admin, "connections/processes", { port: "80" }).ranked[0]!.owner?.pid,
    1,
  );
  assert.throws(() =>
    s.add("sockets", [[6, "::", 80, 10, null, 0, 3, 64, [9]]]),
  );
});
test("only current ordered responses complete a coalesced read and disconnect expires snapshots", async () => {
  let id = "";
  const c = new SocketSession((q: any) => {
    id = q.request_id;
    return true;
  });
  const a = c.read(false);
  assert.equal(a, c.read(false));
  c.receive({ request_id: "other", seq: 3 }, 3);
  c.receive(
    {
      request_id: id,
      seq: 0,
      kind: "end",
      failed: ["udp6"],
      denied: true,
      partial: false,
      truncated: false,
      elapsed_ms: 2,
    },
    120,
  );
  assert.deepEqual((await a).failed, ["udp6"]);
  assert.equal(await c.read(false, id), await a);
  c.close();
  assert.throws(() => c.read(false, id));
  const d = new SocketSession(() => true);
  const b = d.read(false);
  d.close();
  await assert.rejects(b, /AGENT_OFFLINE/);
});
test("rejects reordered and oversized frames and prevents unprivileged peer data in a snapshot", async () => {
  for (const [seq, size] of [
    [1, 150],
    [0, 16 * 1024 * 1024 + 1],
  ]) {
    let request_id = "";
    const session = new SocketSession((b: any) => {
      request_id = b.request_id;
      return true;
    });
    const pending = session.read(false);
    assert.throws(() => session.read(true), /NETWORK_BUSY/);
    assert.throws(() =>
      session.receive({ request_id, seq, kind: "sockets", rows: [] }, size!),
    );
    session.close();
    await assert.rejects(pending, /AGENT_OFFLINE/);
    assert.throws(
      () => session.read(false, request_id),
      /NETWORK_SNAPSHOT_EXPIRED/,
    );
  }
  assert.throws(() =>
    new Snapshot(false).add("sockets", [
      [6, "::1", 80, 1, "::2", 1, null, null, []],
    ]),
  );
  assert.throws(() => socketQuery(admin, "listeners", { limit: "25" }));
  assert.throws(() => socketQuery(admin, "listeners", {}, "s1"));
});
