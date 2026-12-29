import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseMounts,
  mountRisk,
  parseDiskInventory,
  mountRecord,
} from "../src/mount-inventory.js";
import { assertValid } from "../../../tests/contracts/validate.mjs";
test("mount inventory preserves bind mounts and reserved blocks and selects the higher usage risk", () => {
  const data = parseDiskInventory(String.raw`header
/dev/vda ext4 100 60 30 60% /data
---FARHELM-MOUNTS---
M 8:1 /data rw ext4 /dev/vda
M 8:1 /my\040share ro ext4 /dev/vda
F /dev/vda ext4 100 60 30 100 96 4 /data
F /dev/vda ext4 100 60 30 100 96 4 /my share
DONE`);
  assert.equal(data.usage.filesystem_count, 1);
  const info = data.mounts!;
  assert.equal(info.items.length, 2);
  const bind = info.items.find((i) => i.name === "/my share")!;
  assert.ok(bind.readonly && bind.shared);
  assert.equal(bind.available_bytes, 30720);
  assert.equal(mountRisk(info)?.metric, "inode");
  assert.equal(mountRecord("d", 123, bind).values.inode_percent, 96);
  assertValid("device-mounts", {
    v: 1,
    device_id: "d",
    source: "agent",
    checked_at: 123,
    removed: [],
    supports_short: true,
    storage: "ok",
    stale: false,
    ...info,
  });
});
test("full, missing inode, malformed, duplicate and excessive filesystems stay bounded", () => {
  const m = parseMounts(
    "F /dev/a ext4 100 100 0 - - - /data\\nDONE".replace("\\n", "\n"),
  );
  assert.equal(m.items[0]?.inode_percent, null);
  assert.equal(mountRisk(m)?.percent, 100);
  assert.equal(
    parseMounts("F src ext4 100 110 0 20 1 19 /backup").items.length,
    0,
  );
  const many = parseMounts(
    Array.from(
      { length: 90 },
      (_, i) => `F dev${i} xfs 100 40 60 0 0 0 /fs${i}`,
    ).join("\n") + "\nDONE",
  );
  assert.equal(many.items.length, 48);
  assert.ok(many.truncated);
});
