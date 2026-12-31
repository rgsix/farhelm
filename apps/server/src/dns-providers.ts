import { createHmac, randomUUID } from "node:crypto";
import { fail, hash, keys, object, str } from "./util.js";

const fields = {
  cloudflare: ["api_token"],
  aliyun: ["access_key_id", "access_key_secret"],
  tencent: ["secret_id", "secret_key"],
};
export type Provider = keyof typeof fields;
export type DnsFetch = (url: string, init: RequestInit) => Promise<Response>;
export type DnsConfig = {
  provider: Provider;
  credentials: Record<string, string>;
};
export type RemoveRecord = () => Promise<void>;

export function providerKind(value: unknown): Provider {
  if (typeof value !== "string" || !Object.hasOwn(fields, value))
    fail(400, "INVALID_DNS_PROVIDER");
  return value as Provider;
}
export function dnsCredentials(provider: Provider, value: unknown) {
  const raw = object(value);
  keys(raw, fields[provider]);
  const entries = fields[provider].map((k) => {
    const v = str(raw[k], 1, 1024);
    if (!/^[!-~]+$/.test(v)) fail(400, "INVALID_DNS_CREDENTIALS");
    return [k, v];
  });
  return Object.fromEntries(entries) as Record<string, string>;
}

export class DnsError extends Error {
  constructor(
    readonly code:
      | "DNS_REQUEST_FAILED"
      | "DNS_ZONE_NOT_FOUND"
      | "DNS_CLEANUP_FAILED" = "DNS_REQUEST_FAILED",
  ) {
    super(code);
  }
}

function percent(v: string) {
  return encodeURIComponent(v).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}
function hmac(key: string | Buffer, value: string) {
  return createHmac("sha256", key).update(value).digest();
}
function recordId(v: unknown) {
  if (typeof v !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(v))
    throw new DnsError();
  return v;
}

// Use only fixed origins. An upstream error (including a failed fetch with a
// signed URL) must never escape through an API response, audit or log.
export function dnsProvider(
  { provider, credentials: c }: DnsConfig,
  dnsFetch: DnsFetch = fetch,
) {
  async function request(url: string, init: RequestInit) {
    try {
      const response = await dnsFetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new DnsError();
      }
      return object(await response.json());
    } catch {
      throw new DnsError();
    }
  }

  async function cloudflare(path: string, method: string, body?: object) {
    const data = await request("https://api.cloudflare.com/client/v4/" + path, {
      method,
      headers: {
        Authorization: "Bearer " + c.api_token,
        "Content-Type": "application/json",
      },
      body: body && JSON.stringify(body),
    });
    if (data.success !== true) throw new DnsError();
    return data.result;
  }
  async function aliyun(Action: string, params: Record<string, string>) {
    const values: Record<string, string> = {
      AccessKeyId: c.access_key_id!,
      Action,
      Format: "JSON",
      SignatureMethod: "HMAC-SHA1",
      SignatureNonce: randomUUID(),
      SignatureVersion: "1.0",
      Timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      Version: "2015-01-09",
      ...params,
    };
    const query = Object.keys(values)
      .sort()
      .map((k) => k + "=" + percent(values[k]!))
      .join("&");
    const signature = createHmac("sha1", c.access_key_secret + "&")
      .update("GET&%2F&" + percent(query))
      .digest("base64");
    const data = await request(
      "https://alidns.aliyuncs.com/?" +
        query +
        "&Signature=" +
        percent(signature),
      { method: "GET" },
    );
    if (data.Code || data.Error) throw new DnsError();
    return data;
  }
  async function tencent(action: string, params: object) {
    const host = "dnspod.tencentcloudapi.com",
      contentType = "application/json; charset=utf-8";
    const time = Math.floor(Date.now() / 1000),
      date = new Date(time * 1000).toISOString().slice(0, 10);
    const body = JSON.stringify(params),
      signed = "content-type;host;x-tc-action";
    const headers =
      "content-type:" +
      contentType +
      "\nhost:" +
      host +
      "\nx-tc-action:" +
      action.toLowerCase() +
      "\n";
    const canonical = ["POST", "/", "", headers, signed, hash(body)].join("\n");
    const scope = date + "/dnspod/tc3_request";
    const toSign = ["TC3-HMAC-SHA256", time, scope, hash(canonical)].join("\n");
    const signingKey = hmac(
      hmac(hmac("TC3" + c.secret_key, date), "dnspod"),
      "tc3_request",
    );
    const signature = hmac(signingKey, toSign).toString("hex");
    const data = await request("https://" + host + "/", {
      method: "POST",
      body,
      headers: {
        "Content-Type": contentType,
        "X-TC-Action": action,
        "X-TC-Version": "2021-03-23",
        "X-TC-Timestamp": String(time),
        Authorization:
          "TC3-HMAC-SHA256 Credential=" +
          c.secret_id +
          "/" +
          scope +
          ", SignedHeaders=" +
          signed +
          ", Signature=" +
          signature,
      },
    });
    if (!data.Response || data.Response.Error) throw new DnsError();
    return object(data.Response);
  }
  // Alidns and DNSPod paginate the account's hosted zones. Cache just for
  // this order, including delegated subzones on later pages.
  async function zones() {
    const names = new Set<string>();
    const size = 100;
    let offset = 0;
    for (let page = 1; page <= 1000; page++) {
      const ali = provider === "aliyun";
      const data = ali
        ? await aliyun("DescribeDomains", {
            PageSize: String(size),
            PageNumber: String(page),
          })
        : await tencent("DescribeDomainList", { Offset: offset, Limit: size });
      const rows = ali ? data.Domains?.Domain : data.DomainList;
      const count = ali ? data.TotalCount : data.DomainCountInfo?.DomainTotal;
      if (!Array.isArray(rows)) throw new DnsError();
      for (const row of rows) {
        const name = ali ? row.DomainName : row.Name;
        if (typeof name !== "string") throw new DnsError();
        names.add(name.toLowerCase());
      }
      offset += rows.length;
      if (count === undefined ? rows.length < size : offset >= count)
        return names;
      if (!rows.length) throw new DnsError();
    }
    throw new DnsError();
  }
  let hosted: Set<string> | undefined;
  const zoneIds = new Map<string, string>();
  async function add(domain: string, value: string): Promise<RemoveRecord> {
    const name = "_acme-challenge." + domain;
    const labels = domain.split(".");
    for (let i = 0; i < labels.length - 1; i++) {
      const zone = labels.slice(i).join(".");
      if (provider === "cloudflare") {
        let id = zoneIds.get(zone);
        if (!id) {
          const rows = await cloudflare(
            "zones?name=" + encodeURIComponent(zone),
            "GET",
          );
          if (!Array.isArray(rows)) throw new DnsError();
          const match = rows.find((r) => r.name?.toLowerCase() === zone);
          if (!match) continue;
          id = recordId(match.id);
          zoneIds.set(zone, id);
        }
        const path = "zones/" + id + "/dns_records";
        const record = await cloudflare(path, "POST", {
          type: "TXT",
          name,
          content: JSON.stringify(value),
          ttl: 120,
        });
        const key = recordId(record.id);
        return async () => {
          await cloudflare(path + "/" + key, "DELETE");
        };
      }
      hosted ??= await zones();
      if (!hosted.has(zone)) continue;
      const sub = name.slice(0, -(zone.length + 1));
      if (provider === "aliyun") {
        const record = await aliyun("AddDomainRecord", {
          DomainName: zone,
          RR: sub,
          Type: "TXT",
          Value: value,
        });
        const RecordId = recordId(record.RecordId);
        return async () => {
          await aliyun("DeleteDomainRecord", { RecordId });
        };
      }
      const { RecordId } = await tencent("CreateRecord", {
        Domain: zone,
        SubDomain: sub,
        RecordType: "TXT",
        RecordLine: "默认",
        Value: value,
      });
      if (!Number.isSafeInteger(RecordId) || RecordId <= 0)
        throw new DnsError();
      return async () => {
        await tencent("DeleteRecord", { Domain: zone, RecordId });
      };
    }
    throw new DnsError("DNS_ZONE_NOT_FOUND");
  }
  return {
    async addTxt(domain: string, value: string): Promise<RemoveRecord> {
      try {
        const remove = await add(domain, value);
        return async () => {
          try {
            await remove();
          } catch {
            throw new DnsError("DNS_CLEANUP_FAILED");
          }
        };
      } catch (error) {
        throw error instanceof DnsError ? error : new DnsError();
      }
    },
  };
}
