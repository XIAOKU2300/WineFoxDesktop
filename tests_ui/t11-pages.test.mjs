import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { workspace, Element } from "./support/workspace.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const selectors = {
  generate: ["g-prompt", "g-submit", "canvas-area"],
  quickdraw: ["qd-result", "qd-prompt", "qd-status"],
  history: ["h-grid", "h-select", "h-trash"],
  favorites: ["f-add", "f-cats", "f-body"],
  models: ["m-refresh", "m-body"],
  lora: ["lora-online-query", "lora-search-form"],
  settings: ["s-body", "up-check"],
  diagnostics: ["d-refresh", "d-export", "d-body"],
  lab: ["lab-room-form", "lab-start", "lab-status"],
};

test("T11 retains existing route control selectors before adding decoration", async () => {
  for (const [view, ids] of Object.entries(selectors)) {
    const source = await readFile(path.join(root, `desktop_ui/js/views/${view}.js`), "utf8");
    for (const id of ids) assert.match(source, new RegExp(`["']${id}["']`), `${view}: #${id}`);
  }
});

test("T11 reduced result reveal leaves the already-loaded image visible without a mask", async () => {
  const env = await workspace();
  env.window.__wfxReducedMotion = () => true;
  const { revealResult } = await env.module("desktop_ui/js/paper-art.js");
  const image = new Element("img");
  image.complete = true;
  image.naturalWidth = 832;
  const host = new Element();
  host.append(image);
  const cleanup = revealResult(image, host, { duration: 640 });
  env.flushFrames();
  assert.equal(host.children.length, 1, "reduced motion must not leave a mask sibling");
  assert.equal(host.children[0], image);
  assert.notEqual(image.hidden, true);
  assert.ok(image.style.opacity == null || Number(image.style.opacity) === 1);
  assert.ok(!image.attrs.class || !/hidden|pending|masked/.test(image.attrs.class));
  cleanup?.();
  assert.equal(host.children.length, 1);
});

test("T11 generation failure preserves the original detailed error text", async () => {
  const message = "Sampler failed at 40%; retry with fewer steps.";
  for (const name of ["generate", "quickdraw"]) {
    const env = await workspace();
    const toastRegion = new Element();
    env.document.querySelector = (selector) => selector === "#toast-region" ? toastRegion : null;
    const exports = await env.view(name);
    const View = exports[name === "generate" ? "GenerateView" : "QuickDrawView"];
    const view = new View();
    view.root = new Element();
    view.state.job = { id: "failed-test", status: "running" };
    view.render = () => {};
    view.renderComposer = () => {};
    view.renderResult = () => {};
    view.loadExtras = () => {};
    view.onJobDone({ id: "failed-test", status: "failed", error: message });
    assert.equal(view.state.job, null);
    assert.ok(`${toastRegion.textContent}\n${view.state.status || ""}`.includes(message),
      `${name} must retain the backend explanation`);
  }
});

test("T11 new page-art hosts are decorative and retain their requested line names", async () => {
  const env = await workspace();
  const { decorativeLine } = await env.module("desktop_ui/js/paper-art.js");
  for (const name of ["tail", "cross", "corners", "empty", "check", "circle"]) {
    const host = decorativeLine(name, "t11-test-mark");
    assert.equal(host.getAttribute("data-line-art"), name);
    assert.equal(host.getAttribute("aria-hidden"), "true");
    assert.equal(host.getAttribute("tabindex"), null);
    assert.ok((host.getAttribute("class") || host.className || "").includes("wf-page-art"));
    assert.ok((host.getAttribute("class") || host.className || "").includes("t11-test-mark"));
  }
  const library = await readFile(path.join(root, "desktop_ui/js/line-art.js"), "utf8");
  assert.match(library, /setAttribute\(["']focusable["'],\s*["']false["']\)/);
  assert.match(library, /setAttribute\(["']aria-hidden["'],\s*["']true["']\)/);
});
