import test from "node:test";
import assert from "node:assert/strict";
import { workspace, Element } from "./support/workspace.mjs";

test("T11 failed generation renders the original explanation inside the canvas", async () => {
  const env = await workspace();
  const toastRegion = new Element();
  env.document.querySelector = (selector) => selector === "#toast-region" ? toastRegion : null;
  const { GenerateView } = await env.view("generate");
  const view = new GenerateView();
  view.root = new Element();
  view.render = () => {};
  view.state.job = { id: "canvas-failure", status: "running" };
  const error = "The selected sampler could not complete this image.";
  view.onJobDone({ id: "canvas-failure", status: "failed", error });
  const panel = view.centerPanel();
  const failure = panel.querySelector(".canvas-failure");
  assert.ok(failure.textContent.includes(error));
  assert.equal(failure.querySelector(".canvas-failure-art").getAttribute("data-line-art"), "cross");
  assert.ok(toastRegion.textContent.includes(error));
  assert.ok(panel.querySelector("#canvas-area"));
  assert.ok(panel.querySelector("#g-submit"));
});

test("T11 tail decoration preserves live progress and waiting copy positions", async () => {
  const env = await workspace();
  const { GenerateView } = await env.view("generate");
  const view = new GenerateView();
  view.state.job = { id: "queued", status: "queued", progress: 0 };
  const panel = view.centerPanel();
  const wait = panel.querySelector(".gen-wait");
  const captionIndex = wait.children.findIndex((child) => child.tagName === "B");
  assert.equal(wait.children[captionIndex].textContent, "排队中…");
  assert.equal(wait.children[captionIndex + 1].tagName, "SPAN");
  assert.equal(wait.children[captionIndex + 1].textContent, "前方还有任务，稍候片刻");
  assert.equal(wait.querySelector(".gen-wait-tail").getAttribute("data-line-art"), "tail");
  const state = panel.querySelector(".gp-state");
  assert.equal(state.children.at(-1).nodeType, 3, "polling updates the final text node");
  assert.ok(panel.querySelector(".gp-pct"));
  assert.ok(panel.querySelector(".progress i"));
});

test("T11 mode thumb moves between its existing positions and reduce starts no motion", async () => {
  const env = await workspace();
  const { slideMode } = await env.module("desktop_ui/js/paper-art.js");
  const host = new Element();
  const thumb = new Element("span");
  thumb.className = "mode-switch-thumb";
  host.append(thumb);
  const calls = [];
  let cancelled = 0;
  thumb.animate = (frames, timing) => {
    calls.push({ frames, timing });
    return { cancel() { cancelled++; }, addEventListener() {} };
  };
  const cleanup = slideMode(host, "txt2img", "img2img");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].frames[0].transform, "translate3d(0, 0, 0)");
  assert.equal(calls[0].frames[1].transform, "translate3d(calc(100% + 2px), 0, 0)");
  assert.equal(calls[0].timing.duration, 210);
  cleanup();
  cleanup();
  assert.equal(cancelled, 1);
  env.window.__wfxReducedMotion = () => true;
  slideMode(host, "img2img", "txt2img");
  assert.equal(calls.length, 1);
  assert.equal(thumb.style.transform, undefined, "final position remains owned by existing mode CSS");
});
