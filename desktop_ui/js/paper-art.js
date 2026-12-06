import { el } from "./utils.js";

export function decorativeLine(name, className = "") {
  return el("span", {
    class: `wf-page-art${className ? ` ${className}` : ""}`,
    "data-line-art": name,
    "aria-hidden": "true",
  });
}

function motionAllowed(doc) {
  if (doc.hidden || doc.documentElement?.dataset?.pageHidden === "true") return false;
  const preference = doc.documentElement?.dataset?.motion;
  if (preference === "reduce") return false;
  if (preference === "full") return true;
  const view = doc.defaultView || window;
  const reduced = view.__wfxReducedMotion;
  if (typeof reduced === "function" ? reduced() : reduced === true) return false;
  return !view.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

function watchMotion(doc, cleanup) {
  const view = doc.defaultView || window;
  const changed = () => { if (!motionAllowed(doc)) cleanup(); };
  const media = view.matchMedia?.("(prefers-reduced-motion: reduce)");
  const Observer = view.MutationObserver || globalThis.MutationObserver;
  const observer = Observer && doc.documentElement ? new Observer(changed) : null;
  observer?.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-motion", "data-page-hidden"] });
  doc.addEventListener?.("visibilitychange", changed);
  view.addEventListener?.("pagehide", cleanup, { once: true });
  media?.addEventListener?.("change", changed);
  return () => {
    observer?.disconnect();
    doc.removeEventListener?.("visibilitychange", changed);
    view.removeEventListener?.("pagehide", cleanup);
    media?.removeEventListener?.("change", changed);
  };
}

export function revealResult(image, host, { duration = 640 } = {}) {
  const doc = image?.ownerDocument || document;
  if (!image || !host || !motionAllowed(doc)) return () => {};
  let closed = false;
  let mask = null;
  let animation = null;
  let timer = null;
  let unwatch = () => {};
  const cleanup = () => {
    if (closed) return;
    closed = true;
    image.removeEventListener?.("load", loaded);
    image.removeEventListener?.("error", cleanup);
    unwatch();
    if (timer !== null) clearTimeout(timer);
    animation?.cancel();
    mask?.remove();
  };
  const loaded = () => {
    if (closed || mask) return;
    if (!motionAllowed(doc) || image.naturalWidth === 0 || host.isConnected === false) {
      cleanup();
      return;
    }
    // The image remains untouched so canvas zoom retains transform ownership.
    mask = el("span", { class: "wf-result-mask", "aria-hidden": "true" }, [
      decorativeLine("empty", "wf-result-sketch"),
    ]);
    host.append(mask);
    const milliseconds = Number.isFinite(Number(duration)) ? Math.max(0, Math.min(640, Number(duration))) : 640;
    if (!milliseconds || typeof mask.animate !== "function") {
      cleanup();
      return;
    }
    animation = mask.animate([
      { clipPath: "inset(0 0 0 0)" },
      { clipPath: "inset(0 0 0 100%)" },
    ], { duration: milliseconds, easing: "cubic-bezier(.22,.61,.36,1)", fill: "forwards" });
    animation.addEventListener?.("finish", cleanup, { once: true });
    animation.addEventListener?.("cancel", cleanup, { once: true });
    timer = setTimeout(cleanup, milliseconds);
  };
  unwatch = watchMotion(doc, cleanup);
  image.addEventListener?.("load", loaded, { once: true });
  image.addEventListener?.("error", cleanup, { once: true });
  if (image.complete && image.naturalWidth > 0) loaded();
  return cleanup;
}

export function slideMode(host, fromMode, toMode) {
  const thumb = host?.querySelector(".mode-switch-thumb");
  const doc = thumb?.ownerDocument || document;
  if (!thumb?.animate || fromMode === toMode || !motionAllowed(doc)) return () => {};
  const position = (mode) => mode === "img2img" ? "translate3d(calc(100% + 2px), 0, 0)" : "translate3d(0, 0, 0)";
  const animation = thumb.animate([
    { transform: position(fromMode) },
    { transform: position(toMode) },
  ], { duration: 210, easing: "cubic-bezier(.2,.75,.25,1)" });
  let closed = false;
  let unwatch = () => {};
  const cleanup = () => {
    if (closed) return;
    closed = true;
    unwatch();
    animation.cancel();
  };
  unwatch = watchMotion(doc, cleanup);
  animation.addEventListener?.("finish", cleanup, { once: true });
  animation.addEventListener?.("cancel", cleanup, { once: true });
  return cleanup;
}
