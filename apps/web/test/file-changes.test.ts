// @vitest-environment node
import { expect, it, vi } from "vitest";
import {
  decodeText,
  encodeText,
  requireName,
  commit,
  type Pin,
  type Context,
} from "../src/file-changes";
import { api } from "../src/api/client";
it("round trips empty, BOM, line endings and final lines without changing bytes", async () => {
  for (const s of [
    "",
    "\ufeff",
    "\ufeff配置=值\r\n第二行\r\n",
    "no newline",
    "多行\n\n",
  ]) {
    const decoded = decodeText(s);
    expect(await encodeText(decoded.text, decoded).arrayBuffer()).toEqual(
      new TextEncoder().encode(s).buffer,
    );
  }
  for (const bad of ["a\r", "a\r\nb\n", "a\0b"])
    expect(() => decodeText(bad)).toThrow();
  expect(() => encodeText("\ud800", decodeText(""))).toThrow();
  expect(() => encodeText("😀".repeat(131072), decodeText("\ufeff"))).toThrow();
});
it("asks for typed names on irreversible, directory and world-writable changes", () => {
  expect(requireName("purge", 1)).toBe(true);
  expect(requireName("trash", 2)).toBe(true);
  expect(requireName("chmod", 1, 511)).toBe(true);
  expect(requireName("chmod", 1, 420)).toBe(false);
});
it("does not resubmit commands when results are ambiguous or confirmations expire", async () => {
  const request = vi
    .spyOn(api, "request")
    .mockResolvedValue({ status: "UNKNOWN" });
  const c = { device: "test" } as Context,
    pin = { id: "id", expires_at: 1 } as Pin;
  try {
    await expect(commit(c, pin, "", () => true)).rejects.toThrow("过期");
    pin.expires_at = Date.now() + 30000;
    await expect(commit(c, pin, "", () => true)).rejects.toThrow("待确认");
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    request.mockRestore();
  }
});
