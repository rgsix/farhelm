// Only called by the opt-in, marked disposable systemd VM suite.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
export async function checkFileLimits({
  vm,
  admin,
  dir,
  base,
  unit,
  call,
  put,
  waitFor,
}) {
  const api = base + "/files",
    data = dir + "/limits/data",
    path = "orders.ini";
  vm(
    "mkdir -m700 " +
      data +
      ";cd " +
      data +
      ";echo enabled=true > orders.ini;echo safe > extended;setfacl -m u:nobody:r extended",
  );
  admin("echo root >" + data + "/readonly;chmod 644 " + data + "/readonly");
  const actions = [
    "read",
    "preview",
    "write",
    "backup",
    "delete",
    "permissions",
  ];
  const { id: root_id } = await put(api + "/settings", {
    name: "服务配置",
    path: data,
    revision: 0,
    actions,
    grants: [{ kind: "role", id: "admin", actions }],
  });
  const scope = { root_id, revision: 1, v: 1 };
  await put(api + "/binding", { ...scope, path, unit });
  const entry = async (path) =>
    (await call(api + "/stat", { v: 1, root_id, path })).entry;
  const prepare = (plan, status = 200) =>
    call(api + "/operations/prepare", { ...scope, plan }, status);
  for (const [file, error] of [
    ["readonly", "FILE_OWNER"],
    ["extended", "FILE_ATTRIBUTES"],
  ]) {
    assert.equal(
      (
        await prepare(
          {
            op: "chmod",
            path: file,
            mode: 384,
            version: (await entry(file)).version,
          },
          409,
        )
      ).error,
      error,
    );
  }
  const attempt = async () => {
    const pin = await prepare({
      op: "trash",
      path,
      version: (await entry(path)).version,
    });
    await call(
      api + "/operations",
      { v: 1, id: pin.id, confirmation: pin.confirmation },
      200,
      randomUUID(),
    );
    await waitFor(
      async () =>
        (await call(api + "/operations/" + pin.id)).status === "FAILED",
    );
    assert.equal(vm("cat " + data + "/" + path), "enabled=true");
  };
  // Fill only our private tmpfs. Keep enough headroom for a clean error and receipt.
  for (const fill of [
    "dd if=/dev/zero of=pad/bytes bs=1M count=12 status=none",
    "for n in $(seq 1 70);do touch pad/$n;done",
  ]) {
    vm("cd " + dir + "/limits;mkdir pad;" + fill);
    try {
      await attempt();
    } finally {
      vm("rm -rf " + dir + "/limits/pad");
    }
  }
  console.log(
    "non-owner and extended ACL rejection, low-space and low-inode reserve on isolated tmpfs passed",
  );
  return data + "/" + path;
}
export async function editServiceFile({ ui, button, config, unit, vm }) {
  await button("查找关联文件").click();
  await button(config).click();
  await button("编辑文件").click();
  const cm = ui.locator(".editor .cm-content");
  await expect(cm).toContainText("enabled=true");
  await cm.click();
  await cm.press("ControlOrMeta+a");
  await ui.keyboard.insertText("enabled=false");
  await button("保存").click();
  await button("确认保存").click();
  await expect(ui.locator(".editor")).toContainText("已保存并备份", {
    timeout: 15000,
  });
  assert.equal(vm("cat " + config), "enabled=false");
  await button("管理 " + unit + " 服务").click();
  await expect(ui.locator(".services .inspector h3").first()).toHaveText(unit);
  console.log(
    "explicit binding from service to config, edit, save and return to service passed",
  );
}
