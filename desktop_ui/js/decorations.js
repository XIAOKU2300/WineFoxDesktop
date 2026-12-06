/* Presentation-only marks; no route, form, request or persistence ownership. */
import "./line-art.js";

export function navRing() {
  const ring = globalThis.WineFoxLineArt.create("circle", { className: "wf-nav-ring" });
  ring.setAttribute("preserveAspectRatio", "none");
  return ring;
}

function decorate(root) {
  if (!root?.querySelectorAll) return;
  for (const svg of globalThis.WineFoxLineArt.hydrate(root)) {
    const host = svg.parentElement;
    if (svg.getAttribute("data-wf-line") === "underline") svg.setAttribute("viewBox", "0 24 180 26");
    if (host?.matches(".canvas-corners")) svg.setAttribute("viewBox", "8 8 164 80");
    if (svg.getAttribute("data-wf-line") === "underline" ||
        host?.matches(".wf-section-ring, .wf-mode-ring, .wf-candidate-ring, .canvas-corners")) {
      svg.setAttribute("preserveAspectRatio", "none");
    }
  }
  const headings = [...root.querySelectorAll(".view-head, .panel-head, .topbar")];
  if (root.matches?.(".view-head, .panel-head, .topbar")) headings.unshift(root);
  for (const heading of headings) {
    if ([...heading.children].some((child) => child.classList.contains("wf-title-line"))) continue;
    const line = document.createElement("span");
    line.className = "wf-title-line";
    line.setAttribute("aria-hidden", "true");
    const drawing = globalThis.WineFoxLineArt.create("underline", { className: "wf-line-replay" });
    drawing.setAttribute("viewBox", "0 24 180 26");
    drawing.setAttribute("preserveAspectRatio", "none");
    line.append(drawing);
    heading.append(line);
  }
  for (const path of root.querySelectorAll(".check .box svg path")) path.setAttribute("pathLength", "1");
  for (const path of root.querySelectorAll(".cell-btn svg path, .fav-dot svg path, .fav-pop svg path")) path.setAttribute("pathLength", "1");
}

export function startDecorations() {
  if (typeof MutationObserver === "undefined") return;
  let focusedControl = null;
  const controlResize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => focusRule());
  const focusRule = () => {
    const input = document.activeElement;
    if (focusedControl !== input) {
      controlResize?.disconnect();
      focusedControl = input?.matches(".input, .select, .textarea") ? input : null;
      if (focusedControl) controlResize?.observe(focusedControl);
    }
    if (!input?.matches(".input, .select, .textarea")) return;
    const field = input.closest(".field");
    if (!field) return;
    let rule = field.querySelector(":scope > .wf-control-rule");
    if (!rule) {
      rule = document.createElement("span");
      rule.className = "wf-control-rule";
      rule.setAttribute("aria-hidden", "true");
      field.append(rule);
    }
    const control = input.getBoundingClientRect();
    const owner = field.getBoundingClientRect();
    Object.assign(rule.style, {
      left: `${control.left - owner.left + field.scrollLeft + 1}px`,
      top: `${control.bottom - owner.top + field.scrollTop - 1}px`,
      width: `${Math.max(0, control.width - 2)}px`,
    });
  };
  document.addEventListener("focusin", focusRule);
  window.addEventListener("resize", focusRule);
  const paused = new Set();
  const syncMotion = () => {
    const reduce = window.__wfxReducedMotion?.();
    if (!reduce && !document.hidden && !paused.size) return;
    for (const animation of document.getAnimations?.() || []) {
      if (reduce && animation.playState !== "finished") {
        try { animation.finish(); } catch { animation.cancel(); }
        paused.delete(animation);
      } else if (document.hidden && animation.playState === "running") {
        animation.pause();
        paused.add(animation);
      }
    }
    if (!document.hidden && !reduce) {
      for (const animation of paused) {
        if (animation.playState === "paused") animation.play();
      }
      paused.clear();
    }
  };
  const syncAppearance = () => {
    syncMotion();
    if (window.parent === window) return;
    window.parent.postMessage({
      type: "winefox-ui-appearance",
      theme: document.documentElement.dataset.theme || "light",
      motion: document.documentElement.dataset.motion || "",
    }, "*");
  };
  const appearance = new MutationObserver(syncAppearance);
  appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-motion"] });
  document.addEventListener("visibilitychange", syncMotion);
  syncAppearance();
  decorate(document.body);
  // Only inspect inserted subtrees; polling and input value changes do no work.
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType === 1 && !node.matches(".wf-title-line, .wf-line-art, .wf-line-stroke, .wf-control-rule")) decorate(node);
      }
    }
    syncMotion();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener("pagehide", () => {
    observer.disconnect();
    appearance.disconnect();
    controlResize?.disconnect();
    document.removeEventListener("visibilitychange", syncMotion);
    document.removeEventListener("focusin", focusRule);
    window.removeEventListener("resize", focusRule);
    paused.clear();
  }, { once: true });
}
