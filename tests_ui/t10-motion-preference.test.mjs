import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { workspace } from "./support/workspace.mjs";

for (const method of ["animateSharedPreview", "returnSharedPreview"]) {
  for (const state of ["reduce", "hidden"]) {
    test(`T10 ${method} skips layout and flight after entering ${state}`, async () => {
      const env = await workspace();
      let reduced = false;
      env.window.__wfxReducedMotion = () => reduced;
      env.document.hidden = false;
      const { LoraLibraryView } = await env.view("lora");
      const view = new LoraLibraryView();
      let plans = 0;
      let flights = 0;
      let finished = 0;
      view.flightPlan = () => { plans++; return null; };
      view.buildFlightLayer = () => { flights++; throw new Error("unexpected flight layer"); };

      reduced = state === "reduce";
      env.document.hidden = state === "hidden";
      const animation = view[method]({}, {}, { onfinish: () => finished++ });

      assert.equal(animation, null, "disabled motion has no animation handle");
      assert.equal(finished, 1, "the caller must receive exactly one completion");
      assert.equal(plans, 0, "disabled motion must not read layout");
      assert.equal(flights, 0, "disabled motion must not create a flight layer");
    });
  }
}

for (const method of ["animateSharedPreview", "returnSharedPreview"]) {
  test(`T10 ${method} animates only approved properties and settles once`, async () => {
    const frames = [];
    const scheduled = [];
    const handlers = new Map();
    const animation = { addEventListener: (name, handler) => handlers.set(name, handler) };
    let removed = 0;
    let finished = 0;
    const flight = {
      style: { setProperty() {} },
      remove: () => removed++,
      animate: (keyframes) => { frames.push(...keyframes); return animation; },
    };
    class AnimatedElement { animate() {} }
    const context = vm.createContext({
      window: { __wfxReducedMotion: () => false },
      document: { hidden: false },
      Element: AnimatedElement,
      requestAnimationFrame: (callback) => scheduled.push(callback),
    });
    const imports = {
      "../utils.js": ["el", "$", "$$", "ic", "esc", "toast", "loadingState", "copyText"],
      "../api.js": ["api", "loraPreviewUrl"],
      "../store.js": ["store"],
      "../adult-consent.js": ["ensureAdultConsent"],
      "../character-library.js": ["CharacterLibrary"],
      "../paper-art.js": ["decorativeLine"],
    };
    const source = await readFile(new URL("../desktop_ui/js/views/lora.js", import.meta.url), "utf8");
    const module = new vm.SourceTextModule(source, { context });
    await module.link((specifier) => {
      const names = imports[specifier];
      assert.ok(names, `unexpected dependency ${specifier}`);
      return new vm.SyntheticModule(names, function () {
        for (const name of names) this.setExport(name, undefined);
      }, { context });
    });
    await module.evaluate();
    const view = {
      flightPlan: () => ({
        fromRect: {}, fromRadius: 8,
        image: { cloneNode: () => ({}) },
        land: "translate3d(12px, 24px, 0) scale(2, 2)",
      }),
      buildFlightLayer: () => flight,
    };
    const result = module.namespace.LoraLibraryView.prototype[method].call(view, {}, {}, {
      onfinish: () => finished++,
    });

    assert.equal(result, animation, "visible full motion still starts a flight");
    assert.ok(frames.length >= 2);
    const allowed = new Set(["transform", "opacity", "strokeDashoffset", "clipPath"]);
    const metadata = new Set(["offset", "easing", "composite"]);
    for (const frame of frames) {
      for (const property of Object.keys(frame)) {
        assert.ok(allowed.has(property) || metadata.has(property), `animated property ${property}`);
      }
    }
    assert.equal(flight.style.borderRadius, "8px", "radius is a static flight style");
    assert.equal(finished, 0);
    handlers.get("finish")();
    handlers.get("cancel")();
    assert.equal(finished, 1, "completion remains idempotent after interruption");
    scheduled.forEach((callback) => callback());
    assert.equal(removed, 1, "the transient flight layer is removed once");
  });
}
