import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = async (name) => {
  try { return await readFile(path.join(root, name), "utf8"); }
  catch (error) { if (error.code === "ENOENT") return ""; throw error; }
};

function blocks(css, expression) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const result = [];
  for (let match; (match = expression.exec(clean));) {
    let cursor = expression.lastIndex;
    let depth = 1;
    for (; cursor < clean.length && depth; cursor++) {
      if (clean[cursor] === "{") depth++;
      if (clean[cursor] === "}") depth--;
    }
    assert.equal(depth, 0, `unclosed CSS block ${match[0]}`);
    result.push({ selector: match[0], body: clean.slice(expression.lastIndex, cursor - 1) });
    expression.lastIndex = cursor;
  }
  return result;
}

test("T10 stylesheets never animate blur or shadow in keyframes", async () => {
  const files = (await readdir(path.join(root, "desktop_ui/css"))).filter((file) => file.endsWith(".css"));
  const allowed = new Set(["transform", "opacity", "stroke-dashoffset", "clip-path"]);
  const violations = [];
  for (const file of files) {
    const css = await source(`desktop_ui/css/${file}`);
    for (const frame of blocks(css, /@(?:-\w+-)?keyframes\s+([\w-]+)\s*\{/g)) {
      for (const [, property] of frame.body.matchAll(/(?:^|[;{])\s*([\w-]+)\s*:/g)) {
        if (!allowed.has(property)) {
          violations.push(`${file}: ${frame.selector} ${property}`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], "compositor-safe animation contract");
});

test("T10 has one explicit reduced-motion and transparency accessibility layer", async () => {
  const css = await source("desktop_ui/css/accessibility.css");
  assert.ok(css, "shared accessibility layer is required");
  assert.match(css, /data-motion\s*=\s*["']reduce["']/);
  assert.match(css, /prefers-reduced-motion\s*:\s*reduce/);
  assert.match(css, /not\(\[data-motion\s*=\s*["']full["']\]\)/);
  assert.match(css, /animation\s*:\s*none\s*!important/);
  assert.match(css, /backdrop-filter\s*:\s*none\s*!important/);
  assert.match(css, /prefers-reduced-transparency\s*:\s*reduce/);
  assert.match(css, /prefers-contrast\s*:\s*more/);
  const entry = await source("desktop_ui/index.html");
  assert.match(entry, /css\/accessibility\.css/);
});

test("T10 navigation decorates current state with normalized circle paths", async () => {
  const app = await source("desktop_ui/js/app.js");
  const decorations = await source("desktop_ui/js/decorations.js");
  const shell = await source("desktop_ui/css/paper-shell.css");
  const motion = await source("desktop_ui/css/motion.css");
  const css = `${shell}\n${motion}`;
  assert.ok(`${app}\n${decorations}`.includes("wf-nav-ring"), "navigation circle must be mounted");
  assert.match(`${app}\n${decorations}`, /create\(\s*["']circle["']/);
  assert.match(css, /\.wf-nav-ring/);
  assert.match(css, /aria-current\s*=\s*["']page["']/);
  assert.match(css, /stroke-dashoffset\s*:\s*1(?:\s*[;}])/);
  assert.match(css, /stroke-dashoffset\s*:\s*0(?:\s*[;}])/);
  const line = await source("desktop_ui/js/line-art.js");
  assert.match(line, /setAttribute\(["']pathLength["'],\s*["']1["']\)/);
});

test("T10 hidden-page state pauses global waiting animations", async () => {
  const css = await source("desktop_ui/css/accessibility.css");
  const hidden = blocks(css, /html\[data-page-hidden\s*=\s*["']true["']\][^{]*\{/g);
  assert.ok(hidden.length, "a global page-hidden selector is required");
  assert.ok(hidden.some((rule) => /animation-play-state\s*:\s*paused\s*!important/.test(rule.body)),
    "hidden waiting animations must pause without replacing their state");
  const app = await source("desktop_ui/js/app.js");
  const entry = await source("desktop_ui/index.html");
  assert.match(`${app}\n${entry}`, /line-art\.js|decorations\.js/);
  const line = await source("desktop_ui/js/line-art.js");
  assert.match(line, /visibilitychange/);
  assert.match(line, /data-page-hidden/);
});
