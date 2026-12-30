// Native installer only. Never log a token or require a web admin session.
import { randomUUID, X509Certificate } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { get } from "node:https";
import os from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Store } from "../../apps/server/dist/store.js";
import { hash, token } from "../../apps/server/dist/util.js";
import { managedCertificate } from "../../apps/server/dist/certificate-files.js";

function installation(data) {
  const { username, uid } = os.userInfo();
  if (username !== "farhelm" || !uid)
    throw Error("Local enrollment must run as the farhelm service account");
  const read = (file) => JSON.parse(readFileSync(join(data, file), "utf8"));
  const saved = read("installation.json");
  if (saved.v !== 1 || saved.complete !== true)
    throw Error("Farhelm installation is incomplete");
  const db = lstatSync(join(data, "fleet.sqlite"));
  if (!db.isFile() || db.uid !== process.geteuid())
    throw Error("Expected the local farhelm-owned fleet.sqlite");
  const current = existsSync(join(data, "deployment.json"))
    ? read("deployment.json")
    : undefined;
  if (
    !saved.agent_url ||
    (current && current.settings.device_access !== "agent-ssh")
  )
    throw Error("Local Agent is unavailable in ssh-only mode");
  const url = new URL(saved.agent_url);
  if (url.protocol !== "https:" || url.origin !== saved.agent_url)
    throw Error("Expected an HTTPS Agent origin");
  const port = current?.agent_listener_port ?? Number(url.port || 443);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid local Agent port");
  const connect_ip = "127.0.0.1";
  const ca = readFileSync(join(data, "ca.crt"), "utf8");
  const cert = new X509Certificate(managedCertificate(data).cert);
  if (
    !cert.checkIP(connect_ip) ||
    !cert.verify(new X509Certificate(ca).publicKey)
  )
    throw Error(
      "Local Agent requires the platform private certificate with a 127.0.0.1 SAN",
    );
  return {
    server_url: new URL(`https://${connect_ip}:${port}`).origin,
    connect_ip,
    web_url: current?.entry_url ?? saved.url,
    ca,
  };
}

export function issueLocal(data, name, user) {
  const { ca, ...address } = installation(data);
  if (!name?.trim() || name.length > 128 || /[\x00-\x1f\x7f]/.test(name))
    throw Error("Invalid local device name");
  if (
    !user ||
    !/^[a-z_][a-z0-9_-]{0,31}$/.test(user) ||
    ["farhelm", "root", "docker"].includes(user)
  )
    throw Error("Invalid local Agent account");
  const store = new Store(data);
  try {
    const secret = token();
    const expires_at = Date.now() + 600_000;
    store.transaction(() => {
      const admin = store.db
        .prepare("SELECT * FROM users WHERE username='admin'")
        .get();
      if (!admin || store.user(admin).role !== "admin")
        throw Error("An enabled local admin account is required");
      store.db
        .prepare(
          "INSERT INTO enrollment_tokens(token_hash,expires_at,created_by,name) VALUES(?,?,?,?)",
        )
        .run(hash(secret), expires_at, admin.id, name);
      // The standard enroll handler persists this per-device override before
      // the first hello. Address sync must never move this Agent off loopback.
      const config = {
        server_url: address.server_url,
        custom_server_url: true,
        name,
        run_user: user,
        start_mode: "systemd",
        allow_sudo: false,
        ca,
        artifacts: {},
      };
      store.db
        .prepare(
          "INSERT INTO agent_installations(id,token_hash,config_json) VALUES(?,?,?)",
        )
        .run(randomUUID(), hash(secret), JSON.stringify(config));
      store.audit("enrollment.created", admin.id, null, null, {
        expires_at,
        name,
      });
    });
    return { enrollment_token: secret, expires_at, ...address };
  } finally {
    store.close();
  }
}

// The standard endpoint checks redemption and the live WebSocket for this
// specific token. A last_seen timestamp can outlive a disconnected Agent.
export async function waitDevice(data, secret, timeout = 60_000) {
  const { server_url, ca } = installation(data);
  if (!/^[a-zA-Z0-9_-]{43}$/.test(secret))
    throw Error("Invalid enrollment token");
  const deadline = Date.now() + timeout;
  do {
    const result = await new Promise((resolve, reject) => {
      const req = get(
        server_url + "/api/agent/install-status",
        {
          ca,
          agent: false,
          timeout: 5000,
          headers: { Authorization: "Bearer " + secret },
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk;
            if (body.length > 4096)
              res.destroy(Error("Oversized status response"));
          });
          res.on("error", reject);
          res.on("end", () => {
            try {
              if (res.statusCode !== 200)
                throw Error("Enrollment status unavailable");
              resolve(JSON.parse(body));
            } catch {
              reject(Error("Invalid or expired local enrollment"));
            }
          });
        },
      );
      req.on("timeout", () => req.destroy(Error("Enrollment status timeout")));
      req.on("error", reject);
    });
    if (result.status === "online" && result.device_id) return result.device_id;
    if (!["waiting", "registered"].includes(result.status))
      throw Error("Local Agent registration rejected");
    if (Date.now() >= deadline) break;
    await delay(1000);
  } while (Date.now() < deadline);
  throw Error(
    "Local Agent did not come online; inspect journalctl -u farhelm-agent",
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const data = resolve(process.env.FLEET_DATA_DIR ?? "/var/lib/farhelm");
  const [command, name, user] = process.argv.slice(2);
  if (command === "--issue") {
    if (process.stdout.isTTY)
      throw Error("Redirect enrollment to a private file");
    process.stdout.write(JSON.stringify(issueLocal(data, name, user)));
  } else if (command === "--wait-device") {
    const { enrollment_token } = JSON.parse(readFileSync(0, "utf8"));
    await waitDevice(data, enrollment_token);
  } else throw Error("Expected --issue NAME USER or --wait-device");
}
