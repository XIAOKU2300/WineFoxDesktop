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

test("T11 reveal waits for image load, caps its duration, and preserves image transforms", async () => {
  const env = await workspace();
  env.window.__wfxReducedMotion = () => false;
  const originalCreate = env.document.createElement;
  const animations = [];
  env.document.createElement = (tag) => {
    const element = originalCreate(tag);
    element.animate = (frames, timing) => {
      const listeners = {};
      const animation = {
        frames, timing, cancelled: false,
        addEventListener(name, callback) { listeners[name] = callback; },
        cancel() { this.cancelled = true; listeners.cancel?.(); },
        finish() { listeners.finish?.(); },
      };
      animations.push(animation);
      return animation;
    };
    return element;
  };
  const { revealResult } = await env.module("desktop_ui/js/paper-art.js");
  const image = new Element("img");
  image.complete = false;
  image.naturalWidth = 0;
  image.style.transform = "scale(1.4) translate(12px, 8px)";
  image.style.opacity = ".85";
  const host = new Element();
  host.append(image);
  const cleanup = revealResult(image, host, { duration: 2000 });
  assert.equal(host.children.length, 1, "no mask before image load");
  image.complete = true;
  image.naturalWidth = 832;
  image.listeners.load();
  assert.equal(host.children.length, 2, "loaded image receives one temporary mask");
  assert.equal(animations.length, 1);
  assert.ok(animations[0].timing.duration <= 640);
  assert.deepEqual(Object.keys(animations[0].frames[0]), ["clipPath"]);
  animations[0].finish();
  assert.equal(host.children.length, 1, "finished reveal removes its mask");
  assert.equal(image.style.transform, "scale(1.4) translate(12px, 8px)");
  assert.equal(image.style.opacity, ".85");
  cleanup();
  assert.equal(env.timers.size, 0, "cleanup clears its fallback timer");
});

test("T11 explicit full reveal overrides system reduce while hidden pages create no mask", async () => {
  const env = await workspace();
  env.document.documentElement = new Element("html");
  env.document.documentElement.dataset.motion = "full";
  env.window.matchMedia = () => ({ matches: true });
  let count = 0;
  const originalCreate = env.document.createElement;
  env.document.createElement = (tag) => {
    const element = originalCreate(tag);
    element.animate = () => {
      count++;
      return { cancel() {}, addEventListener() {} };
    };
    return element;
  };
  const { revealResult } = await env.module("desktop_ui/js/paper-art.js");
  const image = new Element("img");
  image.complete = true;
  image.naturalWidth = 832;
  const host = new Element();
  host.append(image);
  const cleanup = revealResult(image, host);
  assert.equal(count, 1, "explicit full wins over OS reduce");
  cleanup();
  env.document.hidden = true;
  revealResult(image, host);
  assert.equal(count, 1, "hidden page starts no new animation");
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
