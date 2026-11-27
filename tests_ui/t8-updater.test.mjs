import test from "node:test";
import assert from "node:assert/strict";
import { Element, workspace } from "./support/workspace.mjs";

test("update errors and an unchanged feed offer manual download from GitHub", async () => {
  const { SettingsView } = await (await workspace()).view("settings");
  const view = new SettingsView();
  view.root = new Element();
  const status = new Element();
  status.setAttribute("id", "up-status");
  view.root.append(status);

  for (const phase of ["failed", "upToDate"]) {
    view.renderUpdateState({ phase, currentVersion: "8.7.0", error: "检查失败" });
    assert.match(status.textContent, /长期提示无更新/);
    const link = status.querySelector("a");
    assert.equal(link?.getAttribute("href"), "https://github.com/XIAOKU2300/WineFoxDesktop/releases/latest");
    assert.equal(link?.getAttribute("rel"), "noopener noreferrer");
  }

  view.renderUpdateState({ phase: "available", newVersion: "8.7.1" });
  assert.match(status.textContent, /发现新版本 8\.7\.1/);
  assert.equal(status.querySelector("a"), null);
});
