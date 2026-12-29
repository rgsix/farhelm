import test from "node:test";
import assert from "node:assert/strict";
import { SshNetwork, sshSockets } from "../src/ssh-network.js";
test("manual, revision-bound SSH reads retain visible PIDs but no remote addresses", async () => {
  const raw =
    "OK tcp\ntcp 0100007F:1F90 0A 0 32\nOK udp6\nudp6 00000000000000000000000001000000:0035 07 0 123\nP 45 32\nEND\n";
  const sessions = new SshNetwork();
  assert.throws(() => sessions.read("device/1"));
  const sample = await sessions.collect("device/1", async () => raw);
  assert.equal(sample.sockets[0]?.address, "127.0.0.1");
  assert.equal(sample.sockets[1]?.address, "::1");
  assert.equal(sample.people[0]?.pid, 45);
  assert.throws(() => sessions.read("device/2"));
  assert.throws(() => sshSockets(raw.slice(0, -5)));
  sample.at -= 300000;
  assert.throws(() => sessions.read("device/1"));
});
