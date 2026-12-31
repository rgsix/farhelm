import type { FastifyInstance } from "fastify";
import { digest, fail, integer, object, str } from "./util.js";
import { writeBody } from "./service-policy.js";
import {
  base,
  builtinRoots,
  filePolicy,
  relative,
  type Options,
} from "./file-policy.js";
import { block } from "./file-session.js";
import { registerChanges } from "./file-changes.js";
import { transfers } from "./file-transfers.js";

const safe = Number.MAX_SAFE_INTEGER;
function ownerName(value: unknown) {
  const s = str(value, 1, 96);
  if (
    [...s].length > 48 ||
    /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(s)
  )
    fail(409, "FILE_IO");
  return s;
}
function entry(raw: unknown) {
  const r = object(raw);
  const name = relative(r.name);
  if (
    name.includes("/") ||
    !["file", "dir", "link", "blocked"].includes(r.kind)
  )
    fail(409, "FILE_IO");
  return {
    name,
    kind: r.kind,
    size: integer(r.size, 0, safe),
    modified: integer(r.modified, -safe, safe),
    ...(r.user_name !== undefined ? { user_name: ownerName(r.user_name) } : {}),
    ...(r.group_name !== undefined
      ? { group_name: ownerName(r.group_name) }
      : {}),
    uid: integer(r.uid, 0, 4294967295),
    gid: integer(r.gid, 0, 4294967295),
    mode: integer(r.mode, 0, 4095),
    version: digest(r.version),
  };
}
function mount(value: unknown) {
  return value === null ? null : str(value, 1, 2048);
}
// Limit dimensions before invoking a browser decoder. Only allow identified raster formats.
export function raster(b: Buffer) {
  const dim = (mime: string, w: number, h: number) => {
    if (!w || !h || w > 16384 || h > 16384 || w * h > 16000000)
      fail(409, "FILE_LIMIT");
    return "image/" + mime;
  };
  if (b.length < 24) fail(409, "FILE_FORMAT");
  const sig = b.toString("latin1", 0, 12);
  if (
    sig.startsWith("\x89PNG\r\n\x1a\n") &&
    b.toString("latin1", 12, 16) === "IHDR"
  )
    return dim("png", b.readUInt32BE(16), b.readUInt32BE(20));
  if (/^GIF8[79]a/.test(sig))
    return dim("gif", b.readUInt16LE(6), b.readUInt16LE(8));
  if (sig.startsWith("RIFF") && sig.slice(8) === "WEBP" && b.length >= 30) {
    const type = b.toString("latin1", 12, 16);
    if (type === "VP8X")
      return dim("webp", 1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
    if (type === "VP8L" && b[20] === 47) {
      const bits = b.readUInt32LE(21);
      return dim("webp", 1 + (bits & 16383), 1 + ((bits >>> 14) & 16383));
    }
    if (type === "VP8 ")
      return dim(
        "webp",
        b.readUInt16LE(26) & 16383,
        b.readUInt16LE(28) & 16383,
      );
  }
  if (b.readUInt16BE() === 0xffd8) {
    for (let p = 2; p + 9 < b.length && b[p] === 255;) {
      const marker = b[p + 1]!,
        len = b.readUInt16BE(p + 2);
      if (len < 2 || marker === 218 || p + len + 2 > b.length) break;
      if ([192, 193, 194, 195].includes(marker))
        return dim("jpeg", b.readUInt16BE(p + 7), b.readUInt16BE(p + 5));
      p += 2 + len;
    }
  }
  fail(409, "FILE_FORMAT");
}
export function utf8(bytes: Buffer, mode: string) {
  let from = 0,
    to = bytes.length;
  if (mode === "tail") while (from < 3 && (bytes[from]! & 192) === 128) from++;
  if (mode === "head" && to === 131072) {
    let i = to - 1;
    while (i > 0 && to - i < 4 && (bytes[i]! & 192) === 128) i--;
    const b = bytes[i]!;
    if (to - i < (b >= 240 ? 4 : b >= 224 ? 3 : b >= 192 ? 2 : 1)) to = i;
  }
  if (bytes.includes(0)) fail(409, "FILE_FORMAT");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(from, to),
    );
  } catch {
    fail(409, "FILE_FORMAT");
  }
}
export function registerFiles(app: FastifyInstance, d: Options) {
  const ensureBuiltin = builtinRoots(d);
  const target = filePolicy(app, d, ensureBuiltin);
  let reading = 0;
  const active = new Map<string, number>();
  app.get("/api/agent/files/:key", async (req, reply) => {
    const session = d.session(d.device(req));
    return reply
      .type("application/octet-stream")
      .send(session.exchange(str((req.params as any).key, 36, 36)));
  });
  app.put(
    "/api/agent/files/:key",
    {
      bodyLimit: block,
      onRequest: async (req) => {
        d.device(req);
      },
    },
    async (req) => {
      if (!Buffer.isBuffer(req.body)) fail(400, "FILE_DATA");
      d.session(d.device(req)).exchange(
        str((req.params as any).key, 36, 36),
        req.body,
      );
      return { v: 1 };
    },
  );
  for (const kind of ["list", "stat", "preview"] as const)
    app.post(base + "/" + kind, async (req, reply) => {
      const b = writeBody(req, [
        "root_id",
        "path",
        ...(kind === "list"
          ? ["offset", "sort", "desc", "q", "hidden", "version"]
          : kind === "preview"
            ? ["mode", "version"]
            : []),
      ]);
      const path = relative(b.path),
        t = target(
          req,
          str(b.root_id, 36, 36),
          kind === "preview" ? "preview" : "read",
        );
      const { user, id, guard, session, host } = t;
      const command = { ...host, path, kind };
      d.rate.check("files:" + user.id, 240);
      d.availableStorage();
      const audit = (result: string, size?: number) =>
        d.store.audit("file.read", user.id, id, null, {
          operation: kind,
          root_id: t.r.id,
          path,
          ...(b.mode ? { mode: str(b.mode, 1, 8) } : {}),
          result,
          ...(size !== undefined ? { size } : {}),
        });
      if (kind !== "preview") {
        const q: Record<string, unknown> = { ...command };
        if (kind === "list") {
          if (!["name", "size", "kind", "modified"].includes(b.sort ?? "name"))
            fail(400, "INVALID_FILE_SORT");
          const offset = integer(b.offset ?? 0, 0, 5000);
          Object.assign(q, {
            offset,
            q: str(b.q ?? "", 0, 160),
            sort: b.sort ?? "name",
            desc: b.desc === true,
            hidden: b.hidden === true,
            ...(offset ? { version: digest(b.version) } : {}),
          });
        }
        audit("requested");
        const { data } = await session.request(q, guard).catch((e) => {
          audit("failed");
          throw e;
        });
        guard();
        if (kind === "stat") {
          const item = entry(data);
          audit("done");
          return { v: 1, entry: item, mount: mount(data.mount) };
        }
        if (!Array.isArray(data.entries) || data.entries.length > 50)
          fail(409, "FILE_IO");
        const entries = data.entries.map(entry);
        audit("done");
        return {
          v: 1,
          entries,
          total: integer(data.total, 0, 5000),
          partial: data.partial === true,
          free: integer(data.free, 0, safe),
          mount: mount(data.mount),
          version: digest(data.version),
        };
      }
      const mode = str(b.mode, 4, 5),
        version = digest(b.version);
      if (
        !["full", "head", "tail", "image"].includes(mode) ||
        (user.api_token_id && mode === "image")
      )
        fail(403, "PERMISSION_DENIED");
      if (reading >= 8 || (active.get(id) ?? 0) >= 2) fail(429, "FILE_BUSY");
      audit("requested");
      reading++;
      active.set(id, (active.get(id) ?? 0) + 1);
      try {
        const parts: Buffer[] = [];
        let size = 0,
          received = 0;
        for (let index = 0; index < 10; index++) {
          const { data, bytes } = await session.request(
            { ...command, mode, version, index },
            guard,
            undefined,
            mode === "image" ? block : mode === "full" ? block / 2 : block / 8,
          );
          guard();
          const n = integer(data.size, 0, safe);
          if (!bytes || (index && n !== size)) fail(409, "FILE_CHANGED");
          size = n;
          const expected =
            mode === "image"
              ? Math.min(block, size - received)
              : mode === "full"
                ? size
                : Math.min(block / 8, size);
          if (
            bytes.length !== expected ||
            (mode === "image" && size > 10 * block)
          )
            fail(409, "FILE_INTEGRITY");
          parts.push(bytes);
          received += bytes.length;
          if (mode !== "image" || received >= size) break;
        }
        const content = Buffer.concat(parts);
        if (mode === "image") {
          const mime = raster(content);
          audit("done", received);
          return reply.type(mime).send(content);
        }
        const text = utf8(content, mode);
        audit("done", received);
        return { v: 1, text, size, mode, version };
      } catch (e) {
        audit("failed");
        throw e;
      } finally {
        reading--;
        const left = active.get(id)! - 1;
        if (left) active.set(id, left);
        else active.delete(id);
      }
    });
  const mutations = registerChanges(app, d, target),
    streams = transfers(app, d, target);
  return {
    ensureBuiltin,
    applyManaged: mutations.applyManaged,
    tick(now: number) {
      streams.tick(now);
      mutations.tick(now);
    },
    completed(id: string, status: string) {
      streams.completed(id, status);
      mutations.completed(id, status);
    },
  };
}
