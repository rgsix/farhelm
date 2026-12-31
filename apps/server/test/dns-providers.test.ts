import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, createHash } from "node:crypto";
import {
  dnsCredentials,
  dnsProvider,
  type DnsConfig,
  type DnsFetch,
} from "../src/dns-providers.js";

const cloudflare: DnsConfig = {
  provider: "cloudflare",
  credentials: { api_token: "opaque-token" },
};
const aliyun: DnsConfig = {
  provider: "aliyun",
  credentials: { access_key_id: "test-id", access_key_secret: "opaque-aliyun" },
};
const tencent: DnsConfig = {
  provider: "tencent",
  credentials: { secret_id: "test-id", secret_key: "opaque-tencent" },
};
function mock(serve: (url: URL, init: RequestInit) => unknown) {
  const errors: unknown[] = [];
  const dnsFetch: DnsFetch = async (url, init) => {
    try {
      assert.equal(init.redirect, "error");
      assert.ok(init.signal instanceof AbortSignal);
      return Response.json(serve(new URL(url), init));
    } catch (e) {
      errors.push(e);
      throw e;
    }
  };
  return { dnsFetch, errors };
}

test("Cloudflare finds the exact longest zone, quotes TXT content and deletes only its own record", async () => {
  const calls: string[] = [];
  const { dnsFetch, errors } = mock((url, init) => {
    assert.equal(url.origin, "https://api.cloudflare.com");
    assert.equal(
      new Headers(init.headers).get("authorization"),
      "Bearer opaque-token",
    );
    calls.push(init.method + " " + url.pathname + url.search);
    if (init.method === "GET")
      return {
        success: true,
        result: [
          { name: "example.com", id: "root" },
          { name: "sub.example.com", id: "zone" },
        ],
      };
    if (init.method === "POST")
      assert.deepEqual(JSON.parse(String(init.body)), {
        name: "_acme-challenge.a.sub.example.com",
        type: "TXT",
        ttl: 120,
        content: '"abc_xyz-123"',
      });
    return { success: true, result: { id: "created" } };
  });
  const remove = await dnsProvider(cloudflare, dnsFetch).addTxt(
    "a.sub.example.com",
    "abc_xyz-123",
  );
  await remove();
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, [
    "GET /client/v4/zones?name=a.sub.example.com",
    "GET /client/v4/zones?name=sub.example.com",
    "POST /client/v4/zones/zone/dns_records",
    "DELETE /client/v4/zones/zone/dns_records/created",
  ]);
});

test("Alidns RPC GET signs the entire encoded query, pages zones and deletes the returned RecordId", async () => {
  const seen = new Set<string>(),
    calls: string[] = [];
  const { dnsFetch, errors } = mock((url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(url.origin, "https://alidns.aliyuncs.com");
    const q = url.searchParams,
      signature = q.get("Signature");
    q.delete("Signature");
    q.sort();
    const query = q
      .toString()
      .replaceAll("+", "%20")
      .replaceAll("*", "%2A")
      .replaceAll("%7E", "~");
    assert.equal(
      signature,
      createHmac("sha1", "opaque-aliyun&")
        .update("GET&%2F&" + encodeURIComponent(query))
        .digest("base64"),
    );
    assert.equal(q.get("SignatureVersion"), "1.0");
    assert.equal(q.get("SignatureMethod"), "HMAC-SHA1");
    assert.equal(q.get("AccessKeyId"), "test-id");
    assert.equal(q.get("Version"), "2015-01-09");
    assert.match(q.get("Timestamp")!, /T\d\d:\d\d:\d\dZ$/);
    assert.ok(!seen.has(q.get("SignatureNonce")!));
    seen.add(q.get("SignatureNonce")!);
    calls.push(q.get("Action")!);
    if (q.get("Action") === "DescribeDomains")
      return {
        TotalCount: 2,
        Domains: {
          Domain: [
            {
              DomainName:
                q.get("PageNumber") === "1" ? "example.com" : "sub.example.com",
            },
          ],
        },
      };
    if (q.get("Action") === "AddDomainRecord") {
      assert.equal(q.get("DomainName"), "sub.example.com");
      assert.equal(q.get("RR"), "_acme-challenge.api");
      assert.equal(q.get("Value"), "a+b/ c*~");
      assert.equal(q.get("Type"), "TXT");
    } else assert.equal(q.get("RecordId"), "31415926535897932384");
    return { RecordId: "31415926535897932384" };
  });
  const remove = await dnsProvider(aliyun, dnsFetch).addTxt(
    "api.sub.example.com",
    "a+b/ c*~",
  );
  await remove();
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, [
    "DescribeDomains",
    "DescribeDomains",
    "AddDomainRecord",
    "DeleteDomainRecord",
  ]);
});

test("DNSPod authenticates each POST with TC3-HMAC-SHA256 and honors delegated domains", async () => {
  const calls: string[] = [];
  const { dnsFetch, errors } = mock((url, init) => {
    assert.equal(init.method, "POST");
    assert.equal(url.href, "https://dnspod.tencentcloudapi.com/");
    const headers = new Headers(init.headers),
      action = headers.get("x-tc-action")!,
      time = headers.get("x-tc-timestamp")!;
    const date = new Date(Number(time) * 1000).toISOString().split("T")[0]!;
    const digest = (s: string) => createHash("sha256").update(s).digest("hex");
    const body = String(init.body),
      input = JSON.parse(body);
    assert.equal(
      headers.get("content-type"),
      "application/json; charset=utf-8",
    );
    assert.equal(headers.get("x-tc-version"), "2021-03-23");
    const signed = "content-type;host;x-tc-action";
    const req =
      "POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:" +
      url.host +
      "\nx-tc-action:" +
      action.toLowerCase() +
      "\n\n" +
      signed +
      "\n" +
      digest(body);
    const scope = date + "/dnspod/tc3_request";
    let key: Buffer = Buffer.from("TC3opaque-tencent");
    for (const field of scope.split("/"))
      key = createHmac("sha256", key).update(field).digest();
    const signature = createHmac("sha256", key)
      .update("TC3-HMAC-SHA256\n" + time + "\n" + scope + "\n" + digest(req))
      .digest("hex");
    assert.equal(
      headers.get("authorization"),
      "TC3-HMAC-SHA256 Credential=test-id/" +
        scope +
        ", SignedHeaders=" +
        signed +
        ", Signature=" +
        signature,
    );
    calls.push(action);
    if (action === "DescribeDomainList")
      return {
        Response: {
          DomainCountInfo: { DomainTotal: 2 },
          DomainList: [
            { Name: input.Offset === 0 ? "example.com" : "SUB.EXAMPLE.COM" },
          ],
        },
      };
    if (action === "CreateRecord")
      assert.deepEqual(input, {
        Domain: "sub.example.com",
        SubDomain: "_acme-challenge",
        RecordLine: "默认",
        RecordType: "TXT",
        Value: "abc",
      });
    else assert.deepEqual(input, { Domain: "sub.example.com", RecordId: 42 });
    return { Response: { RecordId: 42 } };
  });
  const remove = await dnsProvider(tencent, dnsFetch).addTxt(
    "sub.example.com",
    "abc",
  );
  await remove();
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, [
    "DescribeDomainList",
    "DescribeDomainList",
    "CreateRecord",
    "DeleteRecord",
  ]);
});

test("credentials, raw provider errors, malformed replies and signed URLs stay out of failures", async () => {
  for (const config of [cloudflare, aliyun, tencent]) {
    assert.deepEqual(
      dnsCredentials(config.provider, config.credentials),
      config.credentials,
    );
    assert.throws(() =>
      dnsCredentials(config.provider, {
        ...config.credentials,
        other: "field",
      }),
    );
    assert.throws(() => dnsCredentials(config.provider, {}));
    for (const dnsFetch of [
      async () =>
        Response.json({
          Error: "private",
          success: false,
          Code: "private",
          Response: { Error: "private" },
        }),
      async () => new Response("private", { status: 403 }),
      async () => new Response("private"),
      async (url: string) => {
        throw Error(url + " private");
      },
    ])
      await assert.rejects(
        dnsProvider(config, dnsFetch).addTxt("example.com", "secret"),
        { message: "DNS_REQUEST_FAILED" },
      );
  }
  await assert.rejects(
    dnsProvider(cloudflare, async () =>
      Response.json({
        success: true,
        result: [{ id: "z", name: "notexample.com" }],
      }),
    ).addTxt("example.com", "abc"),
    { message: "DNS_ZONE_NOT_FOUND" },
  );
  const remove = await dnsProvider(cloudflare, async (_, init) => {
    if (init.method === "DELETE") throw Error("private");
    return Response.json({
      success: true,
      result:
        init.method === "POST"
          ? { id: "created" }
          : [{ id: "z", name: "example.com" }],
    });
  }).addTxt("example.com", "abc");
  await assert.rejects(remove(), { message: "DNS_CLEANUP_FAILED" });
});
