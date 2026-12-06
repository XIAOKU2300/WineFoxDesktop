/* Local presentation only. Room sessions and requests remain in app.js. */
(() => {
  "use strict";

  const root = document.documentElement;
  const paused = new Set();
  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const SVG_NS = "http://www.w3.org/2000/svg";
  const drawings = {
    tail: {
      box: "18 30 176 104",
      paths: [
        ["M26 123Q29 124 32 123", "fine"],
        ["M32 123c42-2 63-24 67-49 3-18-11-29-26-21-18 9-10 34 9 43 31 15 68-1 91-24", "brand"],
        ["M173 72Q179 67 184 63", "fine"],
      ],
    },
    empty: {
      box: "0 0 260 156",
      paths: [
        ["M194 19C184 22 179 33 182 42C185 52 196 59 206 54C195 54 187 44 190 33Q191 25 194 19", "gold"],
        ["M18 116C44 81 76 68 104 97C129 68 167 72 198 115", "soft"],
        ["M32 123c42-2 63-24 67-49 3-18-11-29-26-21-18 9-10 34 9 43 31 15 68-1 91-24", "brand"],
        ["M8 130C50 114 84 114 113 128C149 111 197 113 252 130", "pencil"],
        ["M16 137Q130 138 244 137", "pencil"],
      ],
    },
  };

  function isLowPowerDevice() {
    try {
      const memory = navigator.deviceMemory || navigator.deviceMemory === 0
        ? navigator.deviceMemory : Infinity;
      const cores = navigator.hardwareConcurrency || Infinity;
      return memory <= 4 || cores <= 4;
    } catch { return false; }
  }

  function applyMotionPreference() {
    let preference = "1";
    try { preference = localStorage.getItem("wfx-reduced-motion") ?? "1"; } catch { /* Use adaptive motion. */ }
    if (preference === "0") root.dataset.motion = "full";
    else if (motionQuery.matches || isLowPowerDevice()) root.dataset.motion = "reduce";
    else delete root.dataset.motion;
  }

  function restoreAppearance() {
    try {
      const theme = localStorage.getItem("wfx-theme");
      if (["light", "dark", "pink"].includes(theme)) root.dataset.theme = theme;
      else delete root.dataset.theme;
    } catch { /* System preferences remain available without storage. */ }
    applyMotionPreference();
  }

  function syncVisibility() {
    root.dataset.pageHidden = String(Boolean(document.hidden));
    if (document.hidden) {
      for (const animation of document.getAnimations?.() || []) {
        if (animation.playState === "running") {
          paused.add(animation);
          animation.pause();
        }
      }
    } else {
      for (const animation of paused) {
        if (animation.playState === "paused") animation.play();
      }
      paused.clear();
    }
  }

  function lineArt(name) {
    const art = drawings[name] || drawings.empty;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", art.box);
    svg.setAttribute("class", "room-line-art");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    art.paths.forEach(([d, tone], index) => {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", d);
      path.setAttribute("class", "room-line-stroke room-line-" + tone);
      path.setAttribute("pathLength", "1");
      path.setAttribute("vector-effect", "non-scaling-stroke");
      path.style.setProperty("--room-stroke-order", String(index));
      svg.append(path);
    });
    return svg;
  }

  function decorate(scope) {
    const hosts = [];
    if (scope.matches?.("[data-room-art], .canvas-placeholder")) hosts.push(scope);
    hosts.push(...(scope.querySelectorAll?.("[data-room-art], .canvas-placeholder") || []));
    for (const host of hosts) {
      if (host.querySelector(".room-line-art")) continue;
      if (host.matches(".canvas-placeholder")) {
        if (host.querySelector("[data-room-art]")) continue;
        const drawing = document.createElement("div");
        drawing.className = "ph-ico";
        drawing.setAttribute("aria-hidden", "true");
        drawing.append(lineArt("empty"));
        host.prepend(drawing);
      } else {
        host.append(lineArt(host.getAttribute("data-room-art")));
      }
    }
  }

  restoreAppearance();
  syncVisibility();
  try { motionQuery.addEventListener("change", applyMotionPreference); } catch { /* CSS covers older engines. */ }
  document.addEventListener("visibilitychange", syncVisibility);
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === "wfx-theme" || event.key === "wfx-reduced-motion") restoreAppearance();
  });
  document.addEventListener("DOMContentLoaded", () => {
    decorate(document.body);
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) decorate(node);
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }, { once: true });
})();
