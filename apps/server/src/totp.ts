import {
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array) {
  let bits = 0,
    value = 0,
    result = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      result += alphabet[(value >>> bits) & 31];
    }
  }
  if (bits) result += alphabet[(value << (5 - bits)) & 31];
  return result;
}

export function base32Decode(input: string) {
  let bits = 0,
    value = 0;
  const bytes: number[] = [];
  for (const char of input.toUpperCase().replace(/=+$/, "")) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error("INVALID_BASE32");
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
    }
  }
  if (bits >= 5 || value & ((1 << bits) - 1)) throw new Error("INVALID_BASE32");
  return Buffer.from(bytes);
}

export function newTotpSecret() {
  return base32Encode(randomBytes(20));
}

export function otpAuthUri(username: string, secret: string) {
  return `otpauth://totp/Farhelm:${encodeURIComponent(username)}?secret=${secret}&issuer=Farhelm&algorithm=SHA1&digits=6&period=30`;
}

export function totpCode(secret: Uint8Array, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const truncated = mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff;
  return String(truncated % 1_000_000).padStart(6, "0");
}

export function verifyTotp(
  secret: Uint8Array,
  code: string,
  nowMs: number,
  lastStep: number | null,
) {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(nowMs / 30000);
  let match: number | null = null;
  for (let step = Math.max(0, current - 1); step <= current + 1; step++) {
    if (
      timingSafeEqual(Buffer.from(code), Buffer.from(totpCode(secret, step))) &&
      step > (lastStep ?? -1)
    )
      match = step;
  }
  return match;
}

const symbols = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
type RecoveryHash = { salt: string; digest: string };

// Keep the HMAC key inside the encrypted credential, separate from the salted hashes.
function recoveryDigest(key: string, salt: string, code: string) {
  return createHmac("sha256", key).update(salt).update(code).digest();
}

export function recoveryCodes(key: string) {
  const values = new Set<string>();
  while (values.size < 8) {
    const group = () =>
      Array.from({ length: 4 }, () => symbols[randomInt(symbols.length)]).join(
        "",
      );
    values.add(group() + "-" + group());
  }
  const codes = [...values];
  const hashes = codes.map((code) => {
    const salt = randomBytes(16).toString("hex");
    return { salt, digest: recoveryDigest(key, salt, code).toString("hex") };
  });
  return { codes, json: JSON.stringify(hashes) };
}

export function consumeRecovery(key: string, json: string, code: string) {
  if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/i.test(code)) return null;
  const hashes: RecoveryHash[] = JSON.parse(json);
  const remaining = hashes.filter(
    ({ salt, digest }) =>
      !timingSafeEqual(
        Buffer.from(digest, "hex"),
        recoveryDigest(key, salt, code.toUpperCase()),
      ),
  );
  return remaining.length < hashes.length ? JSON.stringify(remaining) : null;
}
