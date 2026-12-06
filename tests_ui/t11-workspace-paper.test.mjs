import test from "node:test";
import assert from "node:assert/strict";
import { workspace, Element } from "./support/workspace.mjs";

test("T11 model status marks preserve ready, missing and incompatible labels", async () => {
  const work = await workspace();
  const { ModelsView } = await work.view("models");
  const view = new ModelsView();
  for (const [compat, drawing, label] of [
    ["ready", "check", "可用"], ["missing", "circle", "缺失"], ["incompatible", "cross", "不兼容"],
  ]) {
    const badge = view.compatBadge({ compat });
    assert.equal(badge.textContent, label);
    const mark = badge.querySelector(".wf-status-mark");
    assert.ok(mark, `${compat} has a line status mark`);
    assert.equal(mark.getAttribute("data-line-art"), drawing);
    assert.equal(mark.getAttribute("aria-hidden"), "true");
  }
});

test("T11 settings rings retain the existing section controls and current state", async () => {
  const work = await workspace();
  const { SettingsView } = await work.view("settings");
  const view = new SettingsView();
  view.root = new Element();
  view.render();
  const controls = view.root.querySelectorAll(".settings-nav button");
  assert.equal(controls.length, 9);
  assert.deepEqual(controls.filter((button) => button.getAttribute("aria-current") === "true").map((button) => button.dataset.sec), ["comfyui"]);
  for (const button of controls) {
    assert.ok(button.listeners.click);
    const mark = button.querySelector(".wf-section-ring");
    assert.equal(mark?.getAttribute("data-line-art"), "circle");
    assert.equal(mark.getAttribute("aria-hidden"), "true");
  }
});

test("T11 LoRA empty state preserves its action and explains the missing result", async () => {
  const work = await workspace();
  const { LoraLibraryView } = await work.view("lora");
  const view = new LoraLibraryView();
  const empty = view.empty("没有匹配结果", "换一个名称试试", "去发现", "discover");
  assert.equal(empty.querySelector(".empty-title").textContent, "没有匹配结果");
  assert.equal(empty.querySelector(".empty-desc").textContent, "换一个名称试试");
  assert.equal(empty.querySelector("button").dataset.loraTab, "discover");
  assert.equal(empty.querySelector(".wf-empty-art")?.getAttribute("data-line-art"), "empty");
});

test("T11 recognized character names retain tags and gain a decorative underline", async () => {
  const work = await workspace();
  const { characterBadges } = await work.module("desktop_ui/js/character-ui.js");
  const node = characterBadges({ matches: [{ tag: "sample_character", zh_names: ["测试角色"], work_tag: "sample_work" }] }, "character-result");
  assert.equal(node.getAttribute("id"), "character-result");
  assert.equal(node.getAttribute("aria-label"), "实际识别的角色");
  const badge = node.querySelector(".badge");
  assert.equal(badge.getAttribute("title"), "sample_character, sample_work");
  assert.ok(badge.textContent.includes("测试角色"));
  const line = badge.querySelector(".wf-character-rule");
  assert.equal(line?.getAttribute("data-line-art"), "underline");
  assert.equal(line.getAttribute("aria-hidden"), "true");
});
