import assert from "node:assert/strict";
import { expect } from "@playwright/test";
export async function verifyFileUI({
  ui,
  panel,
  button,
  shot,
  docker,
  name,
  picker,
}) {
  const file = "中文 配置.yaml",
    dest = "/tmp/files/" + file;
  const more = async (item, action) => {
    await button("更多 " + item).click();
    await ui
      .locator(".file-menu")
      .getByRole("button", { name: action, exact: true })
      .click();
  };
  const perform = async (action) => {
    await button("检查操作").click();
    await button("确认" + action).click();
    await expect(ui.locator("dialog[open] .row").first()).toContainText(
      "已完成",
      { timeout: 15000 },
    );
    await button("完成").click();
  };
  const change = async (text) => {
    const cm = ui.locator("dialog[open] .content .cm-content");
    await cm.click();
    await cm.press("ControlOrMeta+a");
    await ui.keyboard.insertText(text);
  };
  await more(file, "编辑文件");
  await expect(ui.locator(".editor .cm-content")).toContainText("hello");
  await change("port: 8000");
  await shot("editor");
  await ui
    .locator("dialog.editor")
    .getByRole("button", { name: "收起", exact: true })
    .click();
  const dismissed = ui.waitForEvent("dialog");
  const navigation = ui
    .getByRole("button", { name: "返回设备列表", exact: false })
    .first()
    .click();
  const guard = await dismissed;
  assert.match(guard.message(), /未保存/);
  await guard.dismiss();
  await navigation;
  await ui.locator(".draft-list button").first().click();
  await expect(ui.locator(".editor .cm-content")).toContainText("port: 8000");
  docker("exec", name, "sh", "-ec", "echo 'port: 8050' > '" + dest + "'");
  await button("保存").click();
  await expect(ui.locator(".editor")).toContainText("检测到服务器文件已变化");
  await button("保留草稿并手动合并").click();
  await change("port: 8080");
  await button("保存").click();
  await expect(ui.locator(".diff-view")).toContainText("8050");
  await shot("diff");
  await ui.setViewportSize({ width: 390, height: 844 });
  await expect(ui.locator(".diff-view .cm-editor")).toHaveCount(1);
  await shot("diff-mobile");
  await button("确认保存").click();
  await expect(ui.locator(".editor")).toContainText("已保存并备份", {
    timeout: 15000,
  });
  assert.equal(docker("exec", name, "cat", dest), "port: 8080");
  await button("关闭编辑器").click();
  await ui.setViewportSize({ width: 1440, height: 960 });
  await more(file, "历史版本");
  await expect(ui.locator(".history article").first()).toContainText(file);
  await shot("history");
  await button("与当前对比").first().click();
  await expect(ui.locator(".diff-view")).toContainText("8080");
  await button("返回记录").click();
  await button("恢复版本").first().click();
  await ui.getByLabel("冲突处理").selectOption("overwrite");
  await perform("恢复版本");
  assert.equal(docker("exec", name, "cat", dest), "port: 8050");
  await button("关闭记录").click();
  await button("＋ 新建文件").click();
  await ui.getByLabel("名称", { exact: true }).fill("test-ui.conf");
  await perform("新建文件");
  await more("test-ui.conf", "修改权限");
  await button("0640").click();
  await shot("mode");
  await perform("修改权限");
  assert.equal(
    docker("exec", name, "stat", "-c", "%a", "/tmp/files/test-ui.conf"),
    "640",
  );
  await more("test-ui.conf", "移至回收站");
  await perform("移至回收站");
  await button("回收站").click();
  await ui
    .locator(".history article")
    .filter({ hasText: "test-ui.conf" })
    .getByRole("button", { name: "还原", exact: true })
    .click();
  await perform("恢复文件");
  await button("关闭记录").click();
  await picker.setInputFiles([
    {
      name: "test-ui.conf",
      mimeType: "text/plain",
      buffer: Buffer.from("replaced"),
    },
  ]);
  await ui.getByLabel("替换并备份", { exact: true }).check();
  await button("开始上传").click();
  await perform("上传替换");
  assert.equal(
    docker("exec", name, "cat", "/tmp/files/test-ui.conf"),
    "replaced",
  );
  await panel.getByLabel("选择 test-ui.conf", { exact: true }).check();
  await panel.getByLabel("选择 zero.txt", { exact: true }).check();
  await button("复制").click();
  await panel.locator("button.entry").filter({ hasText: "archive" }).click();
  await button("粘贴 2 项 · 复制").click();
  await button("检查操作").click();
  // The rows are already visible while the Agent checks the second target.
  await expect(button("确认复制")).toBeEnabled();
  await expect(ui.locator("dialog[open] .row")).toHaveCount(2);
  await expect(ui.locator("dialog[open] .row").last()).toContainText(
    "/tmp/files/archive/zero.txt",
  );
  docker(
    "exec",
    name,
    "sh",
    "-ec",
    "echo concurrent >/tmp/files/archive/zero.txt",
  );
  await button("确认复制").click();
  await expect(ui.locator("dialog[open] footer")).toContainText(
    "完成 1 · 失败或待确认 1",
    { timeout: 15000 },
  );
  assert.equal(
    docker("exec", name, "cat", "/tmp/files/archive/zero.txt"),
    "concurrent",
  );
  assert.equal(
    docker("exec", name, "cat", "/tmp/files/archive/test-ui.conf"),
    "replaced",
  );
  await button("完成").click();
  console.log(
    "browser batch copy preserves completed items and does not overwrite a concurrent destination",
  );
  console.log(
    "browser edit, external conflict, mobile diff, history, restore, create, chmod, trash, upload replace passed",
  );
}
