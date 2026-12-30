import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Credentials } from "./credentials.js";
import type { Store } from "./store.js";
import type { User } from "./types.js";
import {
  base32Decode,
  consumeRecovery,
  newTotpSecret,
  otpAuthUri,
  recoveryCodes,
  verifyTotp,
} from "./totp.js";
import {
  fail,
  hash,
  integer,
  keys,
  object,
  passwordVerifyAsync,
  str,
  token,
  version,
  type RateLimiter,
} from "./util.js";

const setupLifetime = 600_000;

interface Challenge {
  userId: string;
  authRevision: number;
  expiresAt: number;
  failures: number;
}
interface TotpRow {
  user_id: string;
  enabled: number;
  secret_enc: string | null;
  pending_secret_enc: string | null;
  pending_created_at: number | null;
  last_step: number | null;
  enabled_at: number | null;
  recovery_hashes_json: string;
}
interface Dependencies {
  store: Store;
  secrets: Credentials;
  rate: RateLimiter;
  userAuth(req: FastifyRequest): User;
  bearer(req: FastifyRequest): string;
  availableStorage(): void;
  changed(): void;
  issueSession(user: User, method?: string): string;
}

export function registerTotp(app: FastifyInstance, d: Dependencies) {
  const { store, secrets, rate } = d;
  const { db } = store;
  const challenges = new Map<string, Challenge>();
  function state(id: string) {
    return db.prepare("SELECT * FROM user_totp WHERE user_id=?").get(id) as
      TotpRow | undefined;
  }
  function begin(user: User, authRevision: number) {
    const challenge = token();
    const expiresAt = Date.now() + 300_000;
    store.audit("user.login_mfa_required", user.id, null, null);
    if (challenges.size >= 1024)
      challenges.delete(challenges.keys().next().value!);
    challenges.set(hash(challenge), {
      userId: user.id,
      authRevision,
      expiresAt,
      failures: 0,
    });
    return {
      v: 1,
      mfa_required: true,
      challenge_token: challenge,
      expires_at: expiresAt,
    };
  }

  // The caller holds BEGIN IMMEDIATE from the state read through session creation or mutation.
  function consume(row: TotpRow, code: string, allowRecovery: boolean) {
    if (!row.enabled || !row.secret_enc) return null;
    const { secret, recoveryKey } = secrets.open(
      "totp:" + row.user_id,
      row.secret_enc,
    );
    const now = Date.now();
    const step = verifyTotp(base32Decode(secret!), code, now, row.last_step);
    if (step !== null) {
      db.prepare(
        "UPDATE user_totp SET last_step=?,updated_at=? WHERE user_id=?",
      ).run(step, now, row.user_id);
      return { method: "totp", recoveryKey: recoveryKey! };
    }
    if (!allowRecovery) return null;
    const remaining = consumeRecovery(
      recoveryKey!,
      row.recovery_hashes_json,
      code,
    );
    if (remaining === null) return null;
    db.prepare(
      "UPDATE user_totp SET recovery_hashes_json=?,updated_at=? WHERE user_id=?",
    ).run(remaining, now, row.user_id);
    return { method: "recovery_code", recoveryKey: recoveryKey! };
  }

  app.post("/api/v1/login/totp", async (req) => {
    rate.check("mfa-ip:" + req.ip, 30);
    const b = object(req.body);
    keys(b, ["v", "challenge_token", "code"]);
    version(b);
    const key = hash(str(b.challenge_token, 1, 128));
    const challenge = challenges.get(key);
    if (challenge) rate.check("mfa-user:" + challenge.userId, 15);
    rate.check("mfa-global", 200);
    const result = store.transaction(() => {
      const user =
        challenge &&
        db
          .prepare(
            "SELECT * FROM users WHERE id=? AND enabled=1 AND auth_revision=?",
          )
          .get(challenge.userId, challenge.authRevision);
      const row = challenge && state(challenge.userId);
      if (
        !challenge ||
        challenge.expiresAt <= Date.now() ||
        !user ||
        !row?.enabled
      ) {
        challenges.delete(key);
        store.audit(
          "user.login_failed",
          challenge?.userId ?? null,
          null,
          null,
          { reason: "MFA_CHALLENGE_EXPIRED" },
        );
        return "MFA_CHALLENGE_EXPIRED";
      }
      const proof = typeof b.code === "string" && consume(row, b.code, true);
      if (!proof) {
        if (++challenge.failures >= 5) challenges.delete(key);
        store.audit("user.login_failed", challenge.userId, null, null, {
          reason: "INVALID_TOTP_CODE",
        });
        return "INVALID_TOTP_CODE";
      }
      const principal = store.user(user);
      return {
        access_token: d.issueSession(principal, proof.method),
        user: principal,
      };
    });
    // Commit failed-attempt audits before returning an HTTP error.
    if (typeof result === "string") fail(401, result);
    challenges.delete(key);
    return result;
  });

  function interactive(req: FastifyRequest) {
    const user = d.userAuth(req);
    if (user.api_token_id) fail(403, "INTERACTIVE_LOGIN_REQUIRED");
    return user;
  }
  function management(req: FastifyRequest, operation: string) {
    const user = interactive(req);
    rate.check("totp-ip:" + req.ip, 60);
    rate.check(
      "totp-" + operation + ":" + user.id,
      operation === "status" ? 30 : 5,
    );
    rate.check("totp-global", 200);
    d.availableStorage();
    return user;
  }
  function rejected(id: string, reason: string): never {
    store.audit("user.totp_failed", id, null, null, { reason });
    fail(400, reason);
  }

  app.get("/api/v1/me/totp", async (req) => {
    const { id } = management(req, "status");
    const row = state(id);
    store.audit("user.totp_status", id, null, null);
    return {
      v: 1,
      enabled: !!row?.enabled,
      enabled_at: row?.enabled_at ?? null,
      recovery_remaining: row ? JSON.parse(row.recovery_hashes_json).length : 0,
    };
  });

  app.post("/api/v1/me/totp/enable", async (req) => {
    const { id } = management(req, "enable");
    const b = object(req.body);
    keys(b, ["v", "code"]);
    version(b);
    const code = str(b.code, 1, 16);
    const result = store.transaction(() => {
      const row = state(id);
      const now = Date.now();
      if (row?.enabled) fail(409, "TOTP_ALREADY_ENABLED");
      if (
        !row?.pending_secret_enc ||
        !row.pending_created_at ||
        row.pending_created_at + setupLifetime <= now
      )
        return "TOTP_SETUP_EXPIRED";
      const pending = secrets.open("totp:" + id, row.pending_secret_enc);
      if (pending.session !== d.bearer(req)) return "TOTP_SETUP_EXPIRED";
      const step = verifyTotp(base32Decode(pending.secret!), code, now, null);
      if (step === null) return "INVALID_TOTP_CODE";
      const recoveryKey = token();
      const encrypted = secrets.seal("totp:" + id, {
        secret: pending.secret!,
        recoveryKey,
      });
      const { codes, json } = recoveryCodes(recoveryKey);
      db.prepare(
        "UPDATE user_totp SET secret_enc=?,pending_secret_enc=NULL,pending_created_at=NULL,enabled=1,enabled_at=?,last_step=?,recovery_hashes_json=?,updated_at=? WHERE user_id=?",
      ).run(encrypted, now, step, json, now, id);
      bumpRevision(id);
      store.audit("user.totp_enabled", id, null, null);
      return { v: 1, enabled: true, enabled_at: now, recovery_codes: codes };
    });
    if (typeof result === "string") rejected(id, result);
    return result;
  });

  function bumpRevision(id: string) {
    db.prepare(
      "UPDATE users SET auth_revision=auth_revision+1,revision=revision+1 WHERE id=?",
    ).run(id);
  }
  for (const operation of ["setup", "disable", "recovery-codes"] as const) {
    app.post("/api/v1/me/totp/" + operation, async (req) => {
      const { id, username } = management(req, operation);
      const b = object(req.body);
      keys(
        b,
        operation === "setup"
          ? ["v", "current_password"]
          : ["v", "current_password", "code"],
      );
      version(b);
      const password = str(b.current_password, 1, 1024);
      const code = operation === "setup" ? "" : str(b.code, 1, 16);
      const current = db
        .prepare("SELECT password_hash,auth_revision FROM users WHERE id=?")
        .get(id)!;
      if (!(await passwordVerifyAsync(password, String(current.password_hash))))
        rejected(id, "CURRENT_PASSWORD_INCORRECT");
      const result = store.transaction(() => {
        if (
          interactive(req).id !== id ||
          !db
            .prepare(
              "SELECT 1 FROM users WHERE id=? AND auth_revision=? AND password_hash=?",
            )
            .get(id, current.auth_revision!, current.password_hash!)
        )
          fail(409, "REVISION_CONFLICT");
        const row = state(id);
        const now = Date.now();
        if (operation === "setup") {
          if (row?.enabled) fail(409, "TOTP_ALREADY_ENABLED");
          const secret = newTotpSecret();
          const encrypted = secrets.seal("totp:" + id, {
            secret,
            session: d.bearer(req),
          });
          db.prepare(
            "INSERT INTO user_totp(user_id,pending_secret_enc,pending_created_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET pending_secret_enc=excluded.pending_secret_enc,pending_created_at=excluded.pending_created_at,updated_at=excluded.updated_at",
          ).run(id, encrypted, now, now);
          store.audit("user.totp_setup", id, null, null);
          return { v: 1, secret, otpauth_uri: otpAuthUri(username, secret) };
        }
        if (!row?.enabled) fail(409, "TOTP_NOT_ENABLED");
        const proof = consume(row, code, operation === "disable");
        if (!proof) return null;
        if (operation === "disable") {
          db.prepare("DELETE FROM user_totp WHERE user_id=?").run(id);
          bumpRevision(id);
          store.audit("user.totp_disabled", id, null, null, {
            method: proof.method,
          });
          return { v: 1, enabled: false };
        }
        const { codes, json } = recoveryCodes(proof.recoveryKey);
        db.prepare(
          "UPDATE user_totp SET recovery_hashes_json=?,updated_at=? WHERE user_id=?",
        ).run(json, now, id);
        store.audit("user.totp_recovery_rotated", id, null, null);
        return { v: 1, recovery_codes: codes };
      });
      if (!result) rejected(id, "INVALID_TOTP_CODE");
      return result;
    });
  }

  app.post("/api/v1/users/:id/totp/reset", async (req) => {
    const actor = management(req, "reset");
    if (actor.role !== "admin") fail(403, "ADMIN_REQUIRED");
    const id = str((req.params as { id: string }).id, 1, 128);
    const b = object(req.body);
    keys(b, ["v", "revision"]);
    version(b);
    store.transaction(() => {
      const user = db.prepare("SELECT revision FROM users WHERE id=?").get(id);
      if (!user) fail(404, "ACCESS_ENTRY_NOT_FOUND");
      if (
        b.revision !== undefined &&
        integer(b.revision, 0, Number.MAX_SAFE_INTEGER) !== user.revision
      )
        fail(409, "ACCESS_REVISION_CONFLICT");
      if (!state(id)?.enabled) fail(409, "TOTP_NOT_ENABLED");
      db.prepare("DELETE FROM user_totp WHERE user_id=?").run(id);
      db.prepare("DELETE FROM user_sessions WHERE user_id=?").run(id);
      bumpRevision(id);
      store.audit("user.totp_reset", actor.id, null, null, {
        target_id: id,
        revision: Number(user.revision) + 1,
      });
    });
    d.changed();
    return { v: 1, ok: true };
  });
  function expire(now: number) {
    for (const [key, entry] of challenges) {
      if (entry.expiresAt > now) break;
      challenges.delete(key);
    }
    db.prepare(
      "DELETE FROM user_totp WHERE enabled=0 AND pending_created_at<=?",
    ).run(now - setupLifetime);
  }
  // Caller holds the same transaction as the privileged operation's audit.
  function confirmTotp(id: string, code: unknown) {
    const row = state(id);
    if (!row?.enabled) return null;
    if (code === undefined || code === "") return "TOTP_CODE_REQUIRED";
    if (typeof code !== "string" || !consume(row, code, false))
      return "INVALID_TOTP_CODE";
    return null;
  }
  return { begin, expire, confirmTotp };
}
