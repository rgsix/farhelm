import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  X509Certificate,
} from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client, crypto, axios } from "./acme-native.js";
import {
  DnsError,
  type RemoveRecord,
  type dnsProvider,
} from "./dns-providers.js";
import { ApiError, fail, hash, str } from "./util.js";

export const day = 86_400_000;
export function validity(expiresAt: number, days: number, now = Date.now()) {
  if (expiresAt <= now) return "expired";
  return expiresAt - now <= days * day ? "expiring" : "valid";
}
export function visibleStatus(row: {
  status: string;
  expires_at: number | null;
  renew_before_days: number;
}) {
  if (
    row.expires_at === null ||
    ["error", "issuing", "renewing"].includes(row.status)
  )
    return row.status;
  return validity(row.expires_at, row.renew_before_days);
}
export function validCertDomain(value: string) {
  const labels = value.replace(/^\*\./, "").split(".");
  return (
    value.length <= 253 &&
    labels.length >= 2 &&
    !/^\d+$/.test(labels.at(-1)!) &&
    labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))
  );
}
export function domainList(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 32)
    fail(400, "INVALID_CERT_DOMAINS");
  const names = value.map((v) => str(v, 1, 253).toLowerCase());
  if (new Set(names).size !== names.length || !names.every(validCertDomain))
    fail(400, "INVALID_CERT_DOMAINS");
  return names;
}
export function accountEmail(value: unknown) {
  const email = str(value, 3, 254);
  const [local, host, extra] = email.split("@");
  if (
    extra !== undefined ||
    !local ||
    !host ||
    !/^[a-zA-Z0-9._+%-]{1,64}$/.test(local) ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..") ||
    host.includes("*") ||
    !validCertDomain(host.toLowerCase())
  )
    fail(400, "INVALID_ACME_EMAIL");
  return email;
}

// Only serialize certificates from parsed DER. X509Certificate alone would
// silently accept a second, unrelated PEM block (including a private key).
function parseChain(raw: unknown) {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 256 * 1024)
    fail(400, "INVALID_CERT_PEM");
  const blocks =
    /-----BEGIN CERTIFICATE-----([a-zA-Z0-9+/=\r\n \t]+)-----END CERTIFICATE-----/g;
  const chain: X509Certificate[] = [];
  try {
    if (raw.replace(blocks, "").trim()) fail(400, "INVALID_CERT_PEM");
    for (const m of raw.matchAll(blocks)) {
      const body = m[1]!.replace(/\s/g, "");
      const x509 = new X509Certificate(Buffer.from(body, "base64"));
      const previous = chain.at(-1);
      if (
        x509.raw.toString("base64") !== body ||
        (previous &&
          (!previous.checkIssued(x509) || !previous.verify(x509.publicKey)))
      )
        fail(400, "INVALID_CERT_PEM");
      chain.push(x509);
    }
  } catch {
    fail(400, "INVALID_CERT_PEM");
  }
  if (!chain.length) fail(400, "INVALID_CERT_PEM");
  return chain;
}
export function parsePem(cert: unknown, key: unknown) {
  const chain = parseChain(cert),
    leaf = chain[0]!;
  if (leaf.ca) fail(400, "INVALID_CERT_PEM");
  if (
    typeof key !== "string" ||
    Buffer.byteLength(key) > 256 * 1024 ||
    !/^-----BEGIN ((?:RSA |EC )?PRIVATE KEY)-----[a-zA-Z0-9+/=\r\n \t]+-----END \1-----$/.test(
      key.trim(),
    )
  )
    fail(400, "INVALID_KEY_PEM");
  let privateKey;
  try {
    privateKey = createPrivateKey(key.trim());
  } catch {
    fail(400, "INVALID_KEY_PEM");
  }
  const spki = { format: "der", type: "spki" } as const;
  if (
    !createPublicKey(privateKey)
      .export(spki)
      .equals(leaf.publicKey.export(spki))
  )
    fail(400, "CERT_KEY_MISMATCH");
  const names = new Set<string>();
  for (const match of (leaf.subjectAltName ?? "").matchAll(
    /(?:^|, )DNS:([^,]*)/g,
  ))
    names.add(match[1]!.toLowerCase());
  const dnsNames = [...names];
  const cn = leaf.toLegacyObject().subject?.CN;
  if (typeof cn === "string" && validCertDomain(cn.toLowerCase()))
    names.add(cn.toLowerCase());
  const valid_from = leaf.validFromDate.getTime(),
    expires_at = leaf.validToDate.getTime();
  if (
    !Number.isFinite(valid_from) ||
    !Number.isFinite(expires_at) ||
    valid_from >= expires_at
  )
    fail(400, "INVALID_CERT_PEM");
  return {
    domains: domainList([...names]),
    dnsNames,
    subject: leaf.subject,
    issuer: leaf.issuer,
    valid_from,
    expires_at,
    fingerprint: hash(leaf.raw),
    cert_pem: chain.map((c) => c.toString().trim()).join("\n") + "\n",
    key_pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

export function accountKey() {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
}
type DnsOrder = {
  domains: string[];
  email: string;
  accountKey: string;
  dns: ReturnType<typeof dnsProvider>;
  propagationMs: number;
  signal: AbortSignal;
};
export type AcmeIssuer = (
  input: DnsOrder,
) => Promise<{ cert_pem: string; key_pem: string }>;
type OrderClient = Pick<
  InstanceType<typeof Client>,
  | "createAccount"
  | "createOrder"
  | "getAuthorizations"
  | "getChallengeKeyAuthorization"
  | "completeChallenge"
  | "waitForValidStatus"
  | "finalizeOrder"
  | "getCertificate"
>;
function letsEncrypt(key: string) {
  // This is the pinned client's private axios instance. Platform ACME runs
  // in its own worker with separate retry and challenge settings.
  axios.defaults.timeout = 15_000;
  axios.defaults.maxRedirects = 0;
  axios.defaults.maxContentLength = 1024 * 1024;
  (axios.defaults as any).acmeSettings.retryMaxAttempts = 0;
  return new Client({
    directoryUrl: "https://acme-v02.api.letsencrypt.org/directory",
    accountKey: key,
    backoffAttempts: 12,
    backoffMin: 1000,
    backoffMax: 5000,
  });
}
export async function issueDnsCertificate(
  { domains, email, accountKey, dns, propagationMs, signal }: DnsOrder,
  client: OrderClient = letsEncrypt(accountKey),
) {
  signal.throwIfAborted();
  const key = await crypto.createPrivateEcdsaKey();
  const [, csr] = await crypto.createCsr({ altNames: [...domains] }, key);
  await client.createAccount({
    termsOfServiceAgreed: true,
    contact: ["mailto:" + email],
  });
  const order = await client.createOrder({
    identifiers: domains.map((value) => ({ type: "dns", value })),
  });
  const auths = await client.getAuthorizations(order);
  const expected = new Set(domains);
  const remove: RemoveRecord[] = [];
  try {
    const pending = [];
    for (const auth of auths) {
      signal.throwIfAborted();
      const domain = auth.identifier.value.toLowerCase();
      if (
        auth.identifier.type !== "dns" ||
        !expected.delete((auth.wildcard ? "*." : "") + domain)
      )
        fail(502, "ACME_CHALLENGE_FAILED");
      if (auth.status === "valid") continue;
      const challenge = auth.challenges.find((c) => c.type === "dns-01");
      if (!challenge || !/^[a-zA-Z0-9_-]{1,128}$/.test(challenge.token ?? ""))
        fail(502, "ACME_CHALLENGE_FAILED");
      // acme-client 5.4.0 already returns base64url(SHA256(keyAuthorization)) for DNS-01.
      const txt = await client.getChallengeKeyAuthorization(challenge);
      remove.push(await dns.addTxt(domain, txt));
      pending.push(challenge);
    }
    if (expected.size) fail(502, "ACME_CHALLENGE_FAILED");
    if (pending.length && propagationMs)
      await delay(propagationMs, undefined, { signal });
    for (const item of pending) {
      signal.throwIfAborted();
      await client.completeChallenge(item);
      await client.waitForValidStatus(item);
    }
  } finally {
    // Apex and wildcard share the same owner. Delete each exact record ID
    // even if another removal fails or the server is shutting down.
    const results = await Promise.allSettled(remove.map((fn) => fn()));
    if (results.some((r) => r.status === "rejected"))
      throw new DnsError("DNS_CLEANUP_FAILED");
  }
  signal.throwIfAborted();
  // The final authorization can be valid before the order becomes ready.
  if (order.status === "pending") await client.waitForValidStatus(order);
  signal.throwIfAborted();
  const finalized = await client.finalizeOrder(order, csr);
  return {
    cert_pem: await client.getCertificate(finalized),
    key_pem: key.toString(),
  };
}

export function issuanceError(error: unknown) {
  if (error instanceof DnsError) return error.code;
  if (
    error instanceof ApiError &&
    ["ACME_CHALLENGE_FAILED", "ACME_CERT_INVALID"].includes(error.code)
  )
    return error.code;
  if (error instanceof Error && /429|rateLimited/i.test(error.message))
    return "ACME_RATE_LIMITED";
  return "ACME_REQUEST_FAILED";
}
