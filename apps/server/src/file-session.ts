import { randomUUID } from "node:crypto";
import { ApiError, fail, hash, keys, object, str } from "./util.js";
export const block = 1024 * 1024;
type Wait = {
  authorize: () => void;
  input?: Buffer;
  output?: Buffer;
  max: number;
  used: boolean;
  beforeRelease?: () => void;
  finish: (result?: unknown, error?: unknown) => void;
};
export class FileSession {
  private pending = new Map<string, Wait>();
  private closed = false;
  constructor(
    private send: (message: Record<string, unknown>) => boolean,
    readonly changes = false,
    readonly systemRoot = false,
  ) {}
  async request(
    message: Record<string, unknown>,
    authorize: () => void,
    input?: Buffer,
    max = 0,
    beforeRelease?: () => void,
    retryPending?: () => boolean,
  ): Promise<{ data: Record<string, any>; bytes?: Buffer }> {
    authorize();
    if (this.closed) fail(409, "AGENT_OFFLINE");
    if (this.pending.size >= 6) fail(429, "FILE_BUSY");
    const request_id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => wait.finish(undefined, new ApiError(504, "FILE_TIMEOUT")),
        message.kind === "apply"
          ? 300000
          : message.kind === "prepare"
            ? 130000
            : input || max
              ? 30000
              : 10000,
      );
      let retry: ReturnType<typeof setInterval> | undefined;
      const wait: Wait = {
        authorize,
        input,
        max,
        used: false,
        beforeRelease,
        finish: (result, error) => {
          clearTimeout(timer);
          clearInterval(retry);
          this.pending.delete(request_id);
          if (error) return reject(error);
          try {
            authorize();
            const data = object(result);
            if (data.error) {
              const code = /^FILE_[A-Z_]{1,32}$/.test(str(data.error, 1, 64))
                ? data.error
                : "FILE_IO";
              fail(code === "FILE_BUSY" ? 429 : 409, code);
            }
            if (
              (input && !wait.used) ||
              (max && (!wait.output || hash(wait.output) !== data.sha256))
            )
              fail(409, "FILE_INTEGRITY");
            resolve({ data, bytes: wait.output });
          } catch (e) {
            reject(e);
          }
        },
      };
      this.pending.set(request_id, wait);
      // The anonymous stage is session-local. Never retry commit, nor dispatch across a reconnect.
      if (message.kind === "upload" || retryPending)
        retry = setInterval(() => {
          try {
            if (retryPending && !retryPending()) return;
            authorize();
            if (!this.send({ ...message, request_id }))
              fail(409, "AGENT_OFFLINE");
          } catch (e) {
            wait.finish(undefined, e);
          }
        }, 3500);
      if (!this.send({ ...message, request_id }))
        wait.finish(undefined, new ApiError(409, "AGENT_OFFLINE"));
    });
  }
  receive(body: Record<string, unknown>) {
    keys(body, ["request_id", "result"]);
    this.pending.get(str(body.request_id, 36, 36))?.finish(body.result);
  }
  exchange(key: string, bytes?: Buffer) {
    const w = this.pending.get(key);
    if (!w || w.used) fail(404, "FILE_EXPIRED");
    w.authorize();
    if (bytes !== undefined) {
      if (!w.max || !Buffer.isBuffer(bytes) || bytes.length > w.max)
        fail(400, "FILE_LIMIT");
      w.output = bytes;
    } else if (!w.input) fail(404, "FILE_EXPIRED");
    w.beforeRelease?.();
    w.used = true;
    return w.input;
  }
  close() {
    this.closed = true;
    for (const w of this.pending.values())
      w.finish(undefined, new ApiError(409, "AGENT_OFFLINE"));
  }
}
