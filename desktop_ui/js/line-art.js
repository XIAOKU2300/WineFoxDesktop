/* Classic script so the development sheet also works from file://. */
(function (global) {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const tail = "M32 123c42-2 63-24 67-49 3-18-11-29-26-21-18 9-10 34 9 43 31 15 68-1 91-24";
  const art = {
    underline: {
      box: "0 0 180 64",
      strokes: [
        ["M12 38Q17 36 24 36", "hair"],
        ["M24 36C64 32 112 38 151 33", "brand"],
        ["M151 33Q160 32 168 34", "hair"],
      ],
    },
    circle: {
      box: "0 0 180 64",
      strokes: [
        ["M38 14C74 7 136 7 160 26C184 47 130 56 76 54C30 53 7 44 14 29C17 22 27 17 38 14", "brand"],
        ["M31 17Q43 12 59 11", "hair"],
      ],
    },
    wave: {
      box: "0 0 180 64",
      strokes: [
        ["M10 33C20 19 32 19 43 32S65 46 76 32S98 18 109 32S131 46 142 32S162 21 170 29", "soft"],
      ],
    },
    check: {
      box: "0 0 72 64",
      strokes: [
        ["M16 32Q23 38 30 45", "hair"],
        ["M30 45C38 32 48 21 58 13"],
        ["M58 13L61 10", "hair"],
      ],
    },
    cross: {
      box: "0 0 72 64",
      strokes: [
        ["M18 16Q35 30 55 49"],
        ["M54 14Q36 30 17 49"],
        ["M14 12L18 16M55 49L58 52", "hair"],
      ],
    },
    corners: {
      box: "0 0 180 96",
      strokes: [
        ["M13 29L13 13Q20 12 29 13", "pencil"],
        ["M151 13Q160 12 167 13L167 29", "pencil"],
        ["M167 67L167 83Q159 84 151 83", "pencil"],
        ["M29 83Q20 84 13 83L13 67", "pencil"],
      ],
    },
    empty: {
      box: "0 0 260 156",
      strokes: [
        ["M194 19C184 22 179 33 182 42C185 52 196 59 206 54C195 54 187 44 190 33Q191 25 194 19", "gold"],
        ["M18 116C44 81 76 68 104 97C129 68 167 72 198 115", "soft"],
        [tail, "brand"],
        ["M8 130C50 114 84 114 113 128C149 111 197 113 252 130", "pencil"],
        ["M16 137Q130 138 244 137", "pencil"],
      ],
    },
    tail: {
      box: "18 30 176 104",
      strokes: [
        ["M26 123Q29 124 32 123", "hair"],
        [tail, "brand"],
        ["M173 72Q179 67 184 63", "hair"],
      ],
    },
    moon: {
      box: "0 0 180 96",
      strokes: [
        ["M104 16C87 17 76 30 78 47C81 65 100 75 115 66C102 68 90 59 88 47C86 35 92 23 104 16", "gold"],
        ["M37 80Q90 78 143 80", "pencil"],
      ],
    },
    mountains: {
      box: "0 0 200 100",
      strokes: [
        ["M12 74C37 40 59 36 82 60C108 26 141 36 178 74", "soft"],
        ["M7 85Q49 65 89 82Q140 66 192 84", "pencil"],
        ["M20 92Q103 93 182 92", "hair"],
      ],
    },
  };
  const names = Object.freeze(Object.keys(art));

  function create(name, options = {}) {
    const drawing = art[name];
    if (!drawing) throw new RangeError("Unknown line art name");
    const doc = options.document || global.document;
    if (!doc) throw new TypeError("A document is required to create line art");
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", drawing.box);
    svg.setAttribute("class", ["wf-line-art", options.className || ""].filter(Boolean).join(" "));
    svg.setAttribute("data-wf-line", name);
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.setAttribute("focusable", "false");
    if (options.label) {
      svg.setAttribute("role", "img");
      svg.setAttribute("aria-label", String(options.label));
    } else {
      svg.setAttribute("aria-hidden", "true");
    }
    drawing.strokes.forEach(([d, kind], index) => {
      const path = doc.createElementNS(SVG_NS, "path");
      path.setAttribute("d", d);
      path.setAttribute("class", `wf-line-stroke${kind ? ` wf-line-${kind}` : ""}`);
      path.setAttribute("pathLength", "1");
      path.setAttribute("vector-effect", "non-scaling-stroke");
      path.setAttribute("style", `--wf-stroke-order: ${index}`);
      svg.appendChild(path);
    });
    return svg;
  }

  function elements(root, selector) {
    if (!root) return [];
    const result = Array.from(root.querySelectorAll?.(selector) || []);
    if (root.matches?.(selector)) result.unshift(root);
    return result;
  }

  function documentFor(root) {
    return root?.nodeType === 9 ? root : root?.ownerDocument || global.document;
  }

  function reduced(doc) {
    const preference = doc?.documentElement?.getAttribute("data-motion");
    if (preference === "full") return false;
    if (preference === "reduce") return true;
    const view = doc?.defaultView || global;
    return Boolean(view.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  }

  function hydrate(root = global.document) {
    const mounted = [];
    elements(root, "[data-line-art]").forEach((host) => {
      const name = host.getAttribute("data-line-art");
      if (!art[name]) return;
      const existing = Array.from(host.children || []).find(
        (child) => child.getAttribute?.("data-wf-line") === name,
      );
      if (existing) {
        mounted.push(existing);
        return;
      }
      const svg = create(name, { document: documentFor(host) });
      host.appendChild(svg);
      mounted.push(svg);
    });
    sync(root);
    return mounted;
  }

  function replay(root = global.document) {
    const doc = documentFor(root);
    const drawings = elements(root, ".wf-line-art");
    drawings.forEach((svg) => svg.classList.remove("wf-line-replay"));
    if (reduced(doc) || doc?.hidden) return false;
    if (!drawings.length) return false;
    // One style flush resets all finite replays, with no timer or animation loop.
    drawings[0].getBoundingClientRect();
    drawings.forEach((svg) => svg.classList.add("wf-line-replay"));
    return true;
  }

  function sync(root = global.document) {
    const doc = documentFor(root);
    doc?.documentElement?.setAttribute("data-page-hidden", String(Boolean(doc.hidden)));
    if (reduced(doc)) {
      elements(root, ".wf-line-art").forEach((svg) => svg.classList.remove("wf-line-replay"));
    }
  }

  global.WineFoxLineArt = Object.freeze({ names, create, hydrate, replay, sync });
  if (global.document) {
    global.document.addEventListener?.("visibilitychange", () => sync(global.document));
    sync(global.document);
  }
})(globalThis);
