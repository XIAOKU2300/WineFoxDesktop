import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = async (relative) => {
  try { return await readFile(path.join(root, relative), "utf8"); }
  catch (error) { if (error.code === "ENOENT") return ""; throw error; }
};
const cssFiles = [
  "desktop_ui/css/materials.css",
  "desktop_ui/css/line-art.css",
  "desktop_ui/dev/style_lab.css",
];
const expectedLines = ["underline", "circle", "wave", "check", "cross", "corners", "empty", "tail"];

class SvgNode {
  constructor(tagName) {
    this.tagName = tagName;
    this.nodeType = 1;
    this.attributes = new Map();
    this.children = [];
    this.dataset = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.classList = { add() {}, remove() {}, contains() { return false; }, toggle() {} };
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  appendChild(node) { this.children.push(node); node.parentNode = this; return node; }
  append(...nodes) { nodes.forEach((node) => this.appendChild(node)); }
  addEventListener() {}
  removeEventListener() {}
  querySelectorAll(selector) {
    const nodes = this.children.flatMap((child) => [child, ...child.querySelectorAll("*")]);
    return selector === "*" ? nodes : nodes.filter((node) => node.tagName.toLowerCase() === selector);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

async function lineLibrary() {
  const script = await source("desktop_ui/js/line-art.js");
  assert.ok(script, "the reusable line-art library must exist");
  const document = {
    documentElement: new SvgNode("html"),
    createElementNS: (_, name) => new SvgNode(name),
    createElement: (name) => new SvgNode(name),
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll() { return []; },
    hidden: false,
  };
  const context = vm.createContext({
    document, console,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (callback) => { callback(); return 1; },
    cancelAnimationFrame() {},
    setTimeout, clearTimeout,
  });
  context.window = context;
  vm.runInContext(script, context, { filename: "line-art.js" });
  return { library: context.WineFoxLineArt, document };
}

function keyframeBlocks(css) {
  const blocks = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const start = /@(?:-\w+-)?keyframes\s+([\w-]+)\s*\{/g;
  for (let match; (match = start.exec(clean));) {
    let depth = 1;
    let end = start.lastIndex;
    for (; end < clean.length && depth; end++) {
      if (clean[end] === "{") depth++;
      if (clean[end] === "}") depth--;
    }
    assert.equal(depth, 0, `unclosed keyframes ${match[1]}`);
    blocks.push({ name: match[1], body: clean.slice(start.lastIndex, end - 1) });
    start.lastIndex = end;
  }
  return blocks;
}

test("T9 adds a complete local style lab without loading it in production", async () => {
  const lab = await source("desktop_ui/dev/style_lab.html");
  assert.ok(lab, "the standalone style lab must exist");
  for (const file of [...cssFiles, "desktop_ui/js/line-art.js", "desktop_ui/dev/style_lab.js"]) {
    assert.ok(await source(file), `missing ${file}`);
  }
  for (const file of ["desktop_ui/index.html", "desktop_ui/js/app.js"]) {
    assert.doesNotMatch(await source(file), /style_lab/);
  }
  const resources = [...lab.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/g)];
  assert.ok(resources.length > 0, "the lab must load its local assets");
  for (const [, url] of resources) {
    assert.doesNotMatch(url, /^(?:https?:|\/\/)/i, `remote resource: ${url}`);
  }
  assert.doesNotMatch(lab, /<script\b[^>]*type=["']module["']/i,
    "the file:// entry must not depend on module fetching");
  for (const file of ["desktop_ui/js/line-art.js", "desktop_ui/dev/style_lab.js"]) {
    assert.doesNotMatch(await source(file), /\b(?:fetch|WebSocket|XMLHttpRequest|EventSource)\s*\(/);
  }
});

test("T9 retains legacy tokens and introduces all paper, ink, glass and motion tokens", async () => {
  const tokens = await source("desktop_ui/css/tokens.css");
  for (const declaration of [
    "--canvas: #F2F5F3", "--surface: #FCFDFC", "--primary: #9B5067",
    "--dur-fast: 140ms", "--dur: 220ms", "--dur-slow: 360ms", "--dur-scene: 520ms",
    '--font-ui: "Segoe UI Variable"', '--font-display: "Yu Mincho"',
  ]) assert.ok(tokens.includes(declaration), `legacy token changed: ${declaration}`);
  const required = [
    "paper", "paper-2", "paper-edge", "paper-grain", "paper-grain-opacity", "rule-line",
    "ink", "ink-soft", "pencil", "stroke-hair", "stroke-fine", "stroke-bold",
    "glass-edge", "glass-border", "dur-stroke", "dur-lift", "dur-glass", "ease-pen",
    ...[1, 2, 3].flatMap((level) => ["bg", "blur", "sat"].map((part) => `glass-${level}-${part}`)),
  ];
  for (const name of required) assert.match(tokens, new RegExp(`--${name}\\s*:`), `missing --${name}`);
  assert.match(tokens, /--paper-grain\s*:\s*url\(["']?data:image\/svg\+xml/);
});

test("T9 line library provides reusable deterministic normalized SVG paths", async () => {
  const { library, document } = await lineLibrary();
  assert.ok(library, "WineFoxLineArt must be available to classic scripts");
  for (const method of ["create", "hydrate", "replay", "sync"]) {
    assert.equal(typeof library[method], "function", `missing ${method}`);
  }
  for (const name of expectedLines) {
    assert.ok(Array.from(library.names).includes(name), `missing ${name}`);
    const first = library.create(name, { document });
    const second = library.create(name, { document });
    assert.equal(first.tagName.toLowerCase(), "svg");
    const paths = first.querySelectorAll("path");
    assert.ok(paths.length > 0, `${name} needs an actual path`);
    for (const item of paths) {
      assert.equal(item.getAttribute("pathLength"), "1", `${name}: normalized path length`);
      assert.equal(item.getAttribute("vector-effect"), "non-scaling-stroke", `${name}: constant pen width`);
      assert.ok(item.getAttribute("d"), `${name}: visible geometry`);
    }
    assert.deepEqual(paths.map((item) => item.getAttribute("d")),
      second.querySelectorAll("path").map((item) => item.getAttribute("d")),
      `${name} must not generate random geometry`);
  }
});

test("T9 CSS keyframes animate only compositor and stroke properties", async () => {
  const allowed = new Set(["transform", "opacity", "stroke-dashoffset", "clip-path", "animation-timing-function"]);
  let count = 0;
  for (const file of cssFiles) {
    const css = await source(file);
    assert.ok(css, `missing ${file}`);
    for (const frame of keyframeBlocks(css)) {
      count++;
      for (const [, property] of frame.body.matchAll(/(?:^|[;{])\s*([\w-]+)\s*:/g)) {
        assert.ok(allowed.has(property), `${file}: ${frame.name} animates ${property}`);
      }
    }
    for (const [, value] of css.matchAll(/(?:^|[;{}])\s*transition(?:-property)?\s*:\s*([^;}]+)/g)) {
      assert.doesNotMatch(value, /\b(?:all|backdrop-filter|filter|box-shadow|width|height|top|left|color|background|border)\b/,
        `${file}: disallowed transition ${value}`);
    }
  }
  assert.ok(count > 0, "the motion vocabulary must include reusable keyframes");
});

test("T9 reduced motion removes animation and blur while hidden pages pause waiting strokes", async () => {
  const materials = await source("desktop_ui/css/materials.css");
  const lines = await source("desktop_ui/css/line-art.css");
  const accessibility = await source("desktop_ui/css/accessibility.css");
  for (const [name, css] of [["materials", materials], ["lines", lines], ["accessibility", accessibility]]) {
    assert.ok(css, `missing ${name}`);
  }
  assert.match(accessibility, /prefers-reduced-motion\s*:\s*reduce/);
  assert.match(accessibility, /data-motion\s*=\s*["']?reduce/);
  assert.match(accessibility, /animation\s*:\s*none\s*!important/);
  assert.match(accessibility, /backdrop-filter\s*:\s*none\s*!important/);
  assert.match(accessibility, /data-page-hidden\s*=\s*["']?true/);
  assert.match(accessibility, /animation-play-state\s*:\s*paused/);
  for (const entry of ["desktop_ui/index.html", "desktop_ui/dev/style_lab.html"]) {
    const html = await source(entry);
    assert.match(html, /accessibility\.css/);
    assert.ok(html.lastIndexOf("accessibility.css") > html.lastIndexOf("line-art.css"),
      `${entry} loads centralized accessibility after shared art`);
  }
  assert.match(lines, /\.wf-line-waiting/);
  assert.match(lines, /stroke-dasharray\s*:\s*1(?:\s|;|})/);
});
