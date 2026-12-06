import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = process.env.WINEFOX_PLAYWRIGHT_ROOT
  ? require(process.env.WINEFOX_PLAYWRIGHT_ROOT) : require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const uiRoot = path.join(root, "desktop_ui");
const output = path.resolve(root, "../任务书/报告/T12_截图",
  `accessibility-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const filter = process.env.WINEFOX_A11Y_CHECK_FILTER || "";
const themes = ["light", "dark", "pink"];
const routes = ["generate", "quickdraw", "history", "favorites", "models", "lora", "settings", "diagnostics", "lab"];
const report = {
  capturedAt: new Date().toISOString(), checks: [], contrast: [], actualText: [], keyboard: [],
  media: [], accessibilityTrees: [], animationSettles: [], screenshots: [], pageErrors: [], remoteRequests: [],
  notes: [
    "Only ephemeral loopback HTTP and the repository mock API are used; no production settings or user credentials are read.",
    "Contrast specimens use the production stylesheets, computed colors and real button/badge classes. Glass is composited over paper, paper-2, black and white.",
    "Paper grain is bounded conservatively by opaque black and white noise at its computed opacity. Glass G3 includes its own additional texture layer.",
    "Every contrast specimen uses the normal-text AA threshold of 4.5:1, including text that could qualify as large text. No rounding is used for pass/fail.",
    "The actual-text audit samples visible direct text nodes, including translucent ancestors. Disabled controls are recorded as exempt, not counted as passes.",
    "Actual-text samples wait for current running finite animations to finish naturally. Infinite and paused animations are not awaited or disabled.",
    "Known paper ruling gradients are bounded at both transparent and full rule-color coverage. Images require geometric overlap with the text to count as its backdrop. Other nonuniform backgrounds remain review items.",
    "Keyboard evidence comes from actual Tab key events. Hidden native checkbox/switch inputs are assessed at their visible adjacent box or track.",
    "Accessibility evidence uses Chromium CDP Accessibility trees. It verifies decorative nodes are ignored; it is not an audio screen-reader transcript.",
  ],
};
await mkdir(output, { recursive: true });
const mime = new Map([[".html", "text/html"], [".js", "text/javascript"], [".css", "text/css"],
  [".svg", "image/svg+xml"], [".png", "image/png"], [".webp", "image/webp"], [".jpg", "image/jpeg"]]);
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block;overflow:hidden}</style></head>
<body><script>addEventListener("message",event=>{
const m=event.data;if(!m||typeof m!=="object")return;
if(m.type==="winefox-ui-debug")event.source.postMessage({type:"winefox-ui-debug-reply",id:m.id,ok:true,state:{enabled:true}},"*");
if(m.type==="winefox-ui-room")event.source.postMessage({type:"winefox-ui-room-reply",id:m.id,ok:true,state:{state:"stopped",enabled:false}},"*");
if(m.type==="winefox-ui-update")event.source.postMessage({type:"winefox-ui-update-reply",id:m.id,ok:true,state:{phase:"idle",currentVersion:"8.7.0",busyTasks:0}},"*");
});</script><iframe name="workbench" title="WineFox accessibility fixture" src="/current/index.html?mock=1&amp;scenario=success"></iframe></body></html>`);
      return;
    }
    if (/^\/api\/v1\/characters\/[^/]+\/thumbnail$/.test(url.pathname)) {
      response.writeHead(200, { "Content-Type": "image/png" });
      response.end(await readFile(path.join(uiRoot, "assets/app-logo.png")));
      return;
    }
    const filename = path.resolve(uiRoot, decodeURIComponent(url.pathname).replace(/^\/current\//, ""));
    if (!url.pathname.startsWith("/current/") || !filename.startsWith(uiRoot + path.sep)) {
      response.writeHead(403); response.end(); return;
    }
    if (!(await stat(filename)).isFile()) throw Object.assign(new Error("not a file"), { code: "ENOENT" });
    response.writeHead(200, { "Content-Type": `${mime.get(path.extname(filename)) || "application/octet-stream"}; charset=utf-8`,
      "Cache-Control": "no-store" });
    response.end(await readFile(filename));
  } catch (error) {
    response.writeHead(error.code === "ENOENT" ? 404 : 500);
    response.end("Local accessibility fixture unavailable");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
const sessions = new Set();
async function check(name, action) {
  if (filter && !filter.split(",").some((value) => name.includes(value.trim()))) return;
  try {
    const result = await action();
    report.checks.push({ name, passed: true, result });
    console.log(`PASS ${name}`);
  } catch (error) {
    report.checks.push({ name, passed: false, error: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
async function open(theme) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "zh-CN" });
  sessions.add(context);
  await context.route("**/*", async (route) => {
    if (/^https?:/.test(route.request().url()) && !route.request().url().startsWith(origin + "/")) {
      report.remoteRequests.push(route.request().url());
      await route.abort();
    } else await route.continue();
  });
  await context.addInitScript((theme) => {
    Object.defineProperty(navigator, "hardwareConcurrency", { configurable: true, value: 8 });
    Object.defineProperty(navigator, "deviceMemory", { configurable: true, value: 8 });
    localStorage.setItem("wfx-theme", theme);
    localStorage.setItem("wfx-reduced-motion", "0");
  }, theme);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", (error) => report.pageErrors.push({ theme, message: error.message }));
  await page.goto(origin);
  const frame = page.frame({ name: "workbench" });
  await frame.waitForFunction(() => document.body.classList.contains("ui-ready") &&
    document.querySelectorAll("#rail .rail-item").length === 9);
  await frame.evaluate(async () => {
    await document.fonts.ready;
    const { api } = await import("./js/api.js");
    const { store } = await import("./js/store.js");
    const { ADULT_CONTENT_VERSION } = await import("./js/adult-consent.js");
    store.set("settings", await api.saveSettings({ consents: { adult_content: ADULT_CONTENT_VERSION } }));
  });
  await frame.evaluate(() => new Promise((resolve) => setTimeout(resolve, 800)));
  const cdp = await context.newCDPSession(page);
  return { context, page, frame, cdp, theme };
}
async function close(session) {
  await session.context.close();
  sessions.delete(session.context);
}
async function navigate(session, route) {
  await session.frame.locator(`#rail a[href="#/${route}"]`).click();
  await session.frame.waitForFunction((route) => document.querySelector("#rail [aria-current='page']")?.getAttribute("href") === `#/${route}` &&
    !document.querySelector("#view-root > .wfx-loading"), route);
  await session.frame.evaluate(() => new Promise((resolve) => setTimeout(resolve, 800)));
}
async function shot(session, name) {
  const filename = `${name}.png`;
  await writeFile(path.join(output, filename), await session.page.screenshot({ animations: "disabled" }), { flag: "wx" });
  report.screenshots.push(filename);
}
function composite(front, back) {
  const alpha = front[3] ?? 1;
  return front.slice(0, 3).map((channel, index) => channel * alpha + back[index] * (1 - alpha));
}
function luminance(rgb) {
  const linear = rgb.map((channel) => channel / 255).map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
}
function contrast(front, back) {
  const first = luminance(front), second = luminance(back);
  return (Math.max(first, second) + .05) / (Math.min(first, second) + .05);
}
function textured(back, noise, opacity) {
  return noise === null ? back : composite([noise, noise, noise, opacity], back);
}
function formatColor(value) { return value.slice(0, 3).map((channel) => Math.round(channel)).join(","); }

async function specimens(session) {
  return session.frame.evaluate(() => {
    const canvas = document.createElement("canvas"), context = canvas.getContext("2d", { willReadFrequently: true });
    canvas.width = canvas.height = 1;
    const color = (value) => {
      context.clearRect(0, 0, 1, 1); context.fillStyle = value; context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const style = getComputedStyle(document.documentElement);
    const host = document.createElement("div");
    host.id = "t12-contrast-specimens";
    host.style.cssText = "position:fixed;inset:0;z-index:1000;overflow:auto;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:16px;padding:24px;background:var(--paper);";
    const surfaces = [
      ["paper", "wf-paper", ""], ["paper-2", "wf-paper", "background-color:var(--paper-2);"],
      ["G1", "wf-glass wf-glass-1", ""], ["G2", "wf-glass wf-glass-2", ""], ["G3", "wf-glass wf-glass-3", ""],
    ];
    const samples = [
      ["body", "span", "", "color:var(--ink)"], ["secondary", "span", "hint", "color:var(--ink-soft)"],
      ["button-primary", "button", "btn btn-primary", ""], ["button-secondary", "button", "btn", ""],
      ["button-danger", "button", "btn btn-danger", ""], ["link", "a", "", ""],
      ["status-success", "span", "", "color:var(--success)"], ["status-warning", "span", "", "color:var(--warn)"],
      ["status-danger", "span", "", "color:var(--danger)"], ["status-info", "span", "", "color:var(--aizome)"],
      ["badge-success", "span", "badge ok", ""], ["badge-warning", "span", "badge warn", ""],
      ["badge-danger", "span", "badge danger", ""], ["badge-primary", "span", "badge primary", ""],
      ["badge-llm", "span", "badge llm-hit", ""],
    ];
    for (const [name, classes, extra] of surfaces) {
      const surface = document.createElement("section");
      surface.className = classes; surface.dataset.surface = name;
      surface.style.cssText = `padding:16px;display:flex;flex-direction:column;align-items:flex-start;gap:14px;${extra}`;
      for (const [category, tag, className, extra] of samples) {
        const element = document.createElement(tag);
        element.className = className; element.dataset.category = category;
        element.textContent = category; element.style.cssText = `font-size:13px;${extra}`;
        if (tag === "a") element.setAttribute("href", "#t12-contrast-specimens");
        surface.append(element);
      }
      host.append(surface);
    }
    document.body.append(host);
    const result = {
      paper: color(style.getPropertyValue("--paper")), paper2: color(style.getPropertyValue("--paper-2")),
      grain: Number(style.getPropertyValue("--paper-grain-opacity")),
      rows: [...host.querySelectorAll("[data-category]")].map((element) => {
        const surface = element.parentElement, computed = getComputedStyle(element);
        const material = getComputedStyle(surface), grain = getComputedStyle(surface, "::before");
        return {
          surface: surface.dataset.surface, category: element.dataset.category,
          color: color(computed.color), rawColor: computed.color, opacity: Number(computed.opacity),
          background: color(computed.backgroundColor), rawBackground: computed.backgroundColor,
          material: color(material.backgroundColor), rawMaterial: material.backgroundColor,
          grain: grain.backgroundImage === "none" || grain.content === "none" ? 0 : Number(grain.opacity),
          fontSize: computed.fontSize, fontWeight: computed.fontWeight,
        };
      }),
    };
    host.remove();
    return result;
  });
}
async function contrastMatrix(session) {
  const samples = await specimens(session);
  const rows = [];
  for (const sample of samples.rows) {
    const backdrops = sample.surface.startsWith("G")
      ? { paper: samples.paper, "paper-2": samples.paper2, black: [0, 0, 0], white: [255, 255, 255] }
      : { paper: samples.paper };
    for (const [backdrop, base] of Object.entries(backdrops)) {
      const alternatives = [];
      for (const baseNoise of [null, 0, 255]) {
        for (const materialNoise of [null, 0, 255]) {
          const underlay = textured(base, baseNoise, samples.grain);
          let background = composite(sample.material, underlay);
          background = textured(background, materialNoise, sample.grain);
          background = composite(sample.background, background);
          const foreground = composite([...sample.color.slice(0, 3), sample.color[3] * sample.opacity], background);
          alternatives.push({ ratio: contrast(foreground, background), foreground, background, baseNoise, materialNoise });
        }
      }
      const worst = alternatives.reduce((first, next) => next.ratio < first.ratio ? next : first);
      const row = { theme: session.theme, surface: sample.surface, category: sample.category, backdrop,
        foreground: sample.rawColor, elementBackground: sample.rawBackground, surfaceBackground: sample.rawMaterial,
        grainOpacity: samples.grain, materialGrainOpacity: sample.grain, ratio: worst.ratio,
        composedForeground: worst.foreground, composedBackground: worst.background,
        worstBaseNoise: worst.baseNoise, worstMaterialNoise: worst.materialNoise, threshold: 4.5, passed: worst.ratio >= 4.5 };
      rows.push(row); report.contrast.push(row);
    }
  }
  const failures = rows.filter((row) => !row.passed);
  assert.equal(failures.length, 0, `${failures.length} contrast failures; first: ${failures.slice(0, 5).map((row) =>
    `${row.surface}/${row.category}/${row.backdrop}=${row.ratio.toFixed(2)}`).join(", ")}`);
  return { rows: rows.length, minimum: Math.min(...rows.map((row) => row.ratio)) };
}

async function actualText(session, route) {
  const settled = await session.frame.evaluate(async () => {
    const animations = document.getAnimations().filter((animation) =>
      animation.playState === "running" && Number.isFinite(animation.effect?.getComputedTiming().endTime));
    let timeout;
    try {
      await Promise.race([
        Promise.allSettled(animations.map((animation) => animation.finished)),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Finite UI animations did not settle within 10 seconds")), 10000);
        }),
      ]);
    } finally { clearTimeout(timeout); }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { finiteAnimations: animations.length };
  });
  report.animationSettles.push({ theme: session.theme, route, ...settled });
  const rows = await session.frame.evaluate(() => {
    const canvas = document.createElement("canvas"), context = canvas.getContext("2d", { willReadFrequently: true });
    canvas.width = canvas.height = 1;
    const rgba = (value) => {
      context.clearRect(0, 0, 1, 1); context.fillStyle = value; context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255];
    };
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
        rect.right > 0 && rect.left < innerWidth && getComputedStyle(element).visibility !== "hidden";
    };
    const selector = (element) => {
      if (element.id) return `#${element.id}`;
      const own = `${element.tagName.toLowerCase()}${element.classList.length ? "." + [...element.classList].join(".") : ""}`;
      if (element.classList.length || !element.parentElement) return own;
      const parent = element.parentElement;
      const parentName = parent.id ? `#${parent.id}` : `${parent.tagName.toLowerCase()}${parent.classList.length ? "." + [...parent.classList].join(".") : ""}`;
      return `${parentName} > ${own}:nth-child(${[...parent.children].indexOf(element) + 1})`;
    };
    const ruleColor = rgba(getComputedStyle(document.documentElement).getPropertyValue("--rule-line"));
    const intersects = (first, second) => first.left < second.right && first.right > second.left &&
      first.top < second.bottom && first.bottom > second.top;
    return [...document.querySelectorAll("#app-root *")].filter((element) =>
      element.namespaceURI !== "http://www.w3.org/2000/svg" && visible(element) &&
      [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim())).map((element) => {
      const layers = [], nonuniform = [], boundedRules = [], imageReview = [];
      const textRect = element.getBoundingClientRect();
      let opacity = 1;
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        const before = getComputedStyle(node, "::before");
        let rule = null;
        if (style.backgroundImage !== "none") {
          const stops = (style.backgroundImage.match(/(?:rgba?|color)\([^)]*\)/g) || []).map(rgba);
          const knownRule = node.matches(".main,#canvas-area,.model-list .model-row") &&
            /^(?:repeating-)?linear-gradient\(/.test(style.backgroundImage) && stops.length > 0 &&
            stops.every((stop) => stop[3] === 0 || stop.every((channel, index) => Math.abs(channel - ruleColor[index]) < .01));
          if (knownRule) { rule = ruleColor; boundedRules.push(selector(node)); }
          else nonuniform.push(selector(node));
        }
        if (node.matches(".img-cell,.fav-thumb,.preview-stage")) {
          for (const image of node.querySelectorAll(":scope > img")) {
            const overlap = intersects(textRect, image.getBoundingClientRect());
            imageReview.push({ container: selector(node), overlap });
            if (overlap) nonuniform.push(selector(node));
          }
        }
        opacity *= Number(style.opacity);
        layers.unshift({ background: rgba(style.backgroundColor), opacity: Number(style.opacity), rule,
          grain: before.content !== "none" && before.display !== "none"
            && before.backgroundImage.includes("feTurbulence") ? Number(before.opacity) : 0 });
      }
      const style = getComputedStyle(element);
      return { selector: selector(element), foreground: rgba(style.color), rawColor: style.color, layers,
        opacity, nonuniform, boundedRules, imageReview, exempt: !!element.closest("[disabled],[aria-disabled='true']"),
        size: parseFloat(style.fontSize), weight: parseFloat(style.fontWeight) || 400,
        material: element.closest(".wf-glass-3,.modal") ? "G3" : element.closest(".wf-glass-2,.toast,.batch-bar,.recycle-banner") ? "G2" :
          element.closest(".topbar,.rail,.wf-glass") ? "G1" : "paper",
        grain: Number(getComputedStyle(document.documentElement).getPropertyValue("--paper-grain-opacity")) };
    }).filter((row) => row.opacity > 0);
  });
  for (const row of rows) {
    const alternatives = [null, 0, 255].flatMap((noise) => [false, true].map((drawRule) => {
      const render = (index, backdrop, text) => {
        if (index >= row.layers.length) return text ? composite(row.foreground, backdrop) : backdrop;
        const layer = row.layers[index];
        let current = composite(layer.background, backdrop);
        current = textured(current, noise, layer.grain);
        if (drawRule && layer.rule) current = composite(layer.rule, current);
        return composite([...render(index + 1, current, text), layer.opacity], backdrop);
      };
      const background = render(0, [255, 255, 255], false);
      const foreground = render(0, [255, 255, 255], true);
      return { ratio: contrast(foreground, background), background, foreground, worstRule: drawRule };
    }));
    const worst = alternatives.reduce((first, next) => next.ratio < first.ratio ? next : first);
    const threshold = row.size >= 24 || row.size >= 18.6667 && row.weight >= 700 ? 3 : 4.5;
    report.actualText.push({ theme: session.theme, route, ...row, ...worst, threshold,
      passed: row.exempt ? null : row.nonuniform.length ? null : worst.ratio >= threshold });
  }
  return { sampled: rows.length };
}

async function focused(session) {
  await session.frame.evaluate(async () => {
    const focused = document.activeElement;
    if (focused?.matches(".skip-link")) {
      await Promise.allSettled(focused.getAnimations().filter((animation) =>
        animation.effect?.getComputedTiming().iterations !== Infinity).map((animation) => animation.finished));
    }
  });
  return session.frame.evaluate(() => {
    let element = document.activeElement;
    if (!element || element === document.body || element === document.documentElement) return null;
    const original = element;
    if (element.matches("input") && element.nextElementSibling?.matches(".box,.track")) element = element.nextElementSibling;
    let style = getComputedStyle(element);
    if (style.outlineStyle === "none" && element.closest(".num-group")) {
      element = element.closest(".num-group"); style = getComputedStyle(element);
    }
    const canvas = document.createElement("canvas"), context = canvas.getContext("2d", { willReadFrequently: true });
    canvas.width = canvas.height = 1;
    const rgba = (value) => {
      context.clearRect(0, 0, 1, 1); context.fillStyle = value; context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255];
    };
    const layers = [];
    for (let node = element.parentElement; node; node = node.parentElement) layers.unshift(rgba(getComputedStyle(node).backgroundColor));
    const shadowColor = style.boxShadow.match(/(?:rgba?|color)\([^)]*\)/)?.[0];
    const shadowLengths = style.boxShadow.replace(shadowColor || "", "").match(/-?[\d.]+px/g)?.map(parseFloat) || [];
    const shadowRing = Boolean(shadowColor && shadowLengths.length >= 4 && Math.abs(shadowLengths[0]) <= 1 &&
      Math.abs(shadowLengths[1]) <= 1 && shadowLengths[2] <= 1 && shadowLengths[3] >= 2);
    const path = original.id ? `#${original.id}` : `${original.tagName.toLowerCase()}.${[...original.classList].join(".")}` +
      (original.getAttribute("href")?.startsWith("#/") ? `[href="${original.getAttribute("href")}"]` : "") +
      `[index="${[...document.querySelectorAll(original.tagName)].indexOf(original)}"]`;
    const rect = element.getBoundingClientRect();
    return { selector: path, id: original.id, tag: original.tagName, role: original.getAttribute("role"),
      focusVisible: original.matches(":focus-visible"), outline: style.outlineStyle, outlineWidth: parseFloat(style.outlineWidth),
      outlineOffset: parseFloat(style.outlineOffset), outlineColor: rgba(style.outlineColor), boxShadow: style.boxShadow,
      shadowRing, shadowColor: shadowColor ? rgba(shadowColor) : null,
      visible: rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth,
      layers, inPage: !!original.closest("#view-root"),
      material: element.closest(".modal,.wf-glass-3") ? "G3" : element.closest(".toast,.wf-glass-2") ? "G2" :
        element.closest(".topbar,.rail,.wf-glass") ? "G1" : "paper",
      grain: Number(getComputedStyle(document.documentElement).getPropertyValue("--paper-grain-opacity")) };
  });
}
function assessFocus(row) {
  if (!row) return null;
  let background = [255, 255, 255];
  for (const layer of row.layers) background = composite(layer, background);
  const ratios = [null, 0, 255].map((noise) => {
    const texturedBackground = textured(background, noise, row.grain);
    const ring = row.outline !== "none" && row.outlineWidth >= 2 ? row.outlineColor : row.shadowColor || row.outlineColor;
    return contrast(composite(ring, texturedBackground), texturedBackground);
  });
  row.ratio = Math.min(...ratios);
  row.hasRing = row.outline !== "none" && row.outlineWidth >= 2 || row.shadowRing;
  row.passed = row.visible && row.focusVisible && row.hasRing && row.ratio >= 3;
  return row;
}
async function keyboardRoute(session, route, shots) {
  await navigate(session, route);
  await actualText(session, route);
  await session.frame.locator(".skip-link").focus();
  const seen = new Set(), entries = [];
  let cycleComplete = false;
  for (let step = 0; step < 420; step++) {
    await session.page.keyboard.press("Tab");
    const row = assessFocus(await focused(session));
    if (!row) continue;
    if (seen.has(row.selector)) { cycleComplete = true; break; }
    seen.add(row.selector); entries.push(row);
    if ((row.id === "g-prompt" || row.id === "theme-toggle") && !shots.has(row.material)) {
      await shot(session, `${session.theme}-keyboard-${row.material}`);
      shots.add(row.material);
    }
  }
  const result = { theme: session.theme, route, cycleComplete, entries, pageFocusCount: entries.filter((row) => row.inPage).length };
  report.keyboard.push(result);
  return result;
}
async function controlStates(session) {
  await navigate(session, "generate");
  await session.frame.locator("#g-submit").hover();
  await actualText(session, "generate:button-hover");
  await session.frame.locator("#g-submit").focus();
  await actualText(session, "generate:button-focus");
  await navigate(session, "favorites");
  const selected = session.frame.locator(".cat-chip[aria-pressed='true']").first();
  await selected.hover();
  await actualText(session, "favorites:selected-hover");
  await selected.focus();
  await actualText(session, "favorites:selected-focus");
  const unselected = session.frame.locator(".cat-chip[aria-pressed='false']").first();
  if (await unselected.count()) {
    await unselected.hover();
    await actualText(session, "favorites:unselected-hover");
    await unselected.focus();
    await actualText(session, "favorites:unselected-focus");
    await unselected.click();
    await session.frame.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
    await actualText(session, "favorites:new-selection");
  }
  return { selectedCategory: true, hoveredCategory: true, focusedCategory: true, primaryButton: true };
}
async function mediaMode(session, name, value) {
  await session.cdp.send("Emulation.setEmulatedMedia", { features: [{ name, value }] });
  await session.frame.waitForFunction(({ name, value }) => matchMedia(`(${name}: ${value})`).matches, { name, value });
  const result = { theme: session.theme, name, value, routes: [] };
  for (const route of ["generate", "settings"]) {
    await navigate(session, route);
    await session.frame.locator(".skip-link").focus();
    let paperFocus = null, glassFocus = null;
    for (let index = 0; index < 120 && !(paperFocus && glassFocus); index++) {
      await session.page.keyboard.press("Tab");
      const focus = assessFocus(await focused(session));
      if (!focus) continue;
      if (!glassFocus && focus.material === "G1") {
        glassFocus = focus;
        await shot(session, `${session.theme}-${name}-${route}-glass-focus`);
      }
      if (!paperFocus && focus.inPage && focus.material === "paper") {
        paperFocus = focus;
        await shot(session, `${session.theme}-${name}-${route}-paper-focus`);
      }
    }
    const visual = await session.frame.evaluate(() => {
      const root = getComputedStyle(document.documentElement), nodes = [...document.querySelectorAll("*")];
      const visible = (node) => {
        const rect = node.getBoundingClientRect();
        return rect.width && rect.height && rect.top < innerHeight && rect.bottom > 0 && getComputedStyle(node).visibility !== "hidden";
      };
      return {
        foreground: getComputedStyle(document.body).color, background: getComputedStyle(document.body).backgroundColor,
        grain: root.getPropertyValue("--paper-grain").trim(), grainOpacity: root.getPropertyValue("--paper-grain-opacity").trim(),
        blurred: nodes.filter(visible).filter((node) => getComputedStyle(node).backdropFilter !== "none").length,
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
      };
    });
    result.routes.push({ route, paperFocus, glassFocus, visual });
  }
  report.media.push(result);
  const failures = result.routes.flatMap((row) => [
    ...(!row.paperFocus?.passed ? [`${row.route} paper focus`] : []),
    ...(!row.glassFocus?.passed ? [`${row.route} glass focus`] : []),
    ...(row.visual.overflow ? [`${row.route} overflow`] : []),
    ...(name === "prefers-reduced-transparency" && row.visual.blurred !== 0 ? [`${row.route} blur remains`] : []),
    ...(name === "prefers-contrast" && Number(row.visual.grainOpacity) !== 0 ? [`${row.route} grain remains`] : []),
  ]);
  await session.cdp.send("Emulation.setEmulatedMedia", { features: [] });
  assert.deepEqual(failures, []);
  return { screenshots: result.routes.length * 2 };
}
function findDocument(node) {
  if (node.nodeName === "IFRAME" && node.contentDocument) return node.contentDocument;
  for (const child of node.children || []) {
    const found = findDocument(child); if (found) return found;
  }
  return null;
}
async function accessibilityTree(session, route) {
  await navigate(session, route);
  await session.cdp.send("Accessibility.enable");
  const document = findDocument((await session.cdp.send("DOM.getDocument", { depth: -1, pierce: true })).root);
  assert.ok(document, "same-origin application frame document exists");
  const ids = (await session.cdp.send("DOM.querySelectorAll", {
    nodeId: document.nodeId,
    selector: "[data-line-art],.wf-line-art,.wf-title-line,.wf-nav-ring,.wf-control-rule,.wf-section-ring",
  })).nodeIds;
  const decorations = [];
  for (const nodeId of ids) {
    const node = (await session.cdp.send("DOM.describeNode", { nodeId })).node;
    const tree = await session.cdp.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false });
    const own = tree.nodes.find((entry) => entry.backendDOMNodeId === node.backendNodeId);
    const attrs = Object.fromEntries((node.attributes || []).reduce((pairs, value, index, all) =>
      index % 2 === 0 ? [...pairs, [value, all[index + 1]]] : pairs, []));
    decorations.push({ tag: node.nodeName, className: attrs.class || "", lineArt: attrs["data-line-art"] || "",
      ariaHidden: attrs["aria-hidden"] || "", ignored: own?.ignored === true, reasons: own?.ignoredReasons?.map((reason) => reason.name) || [],
      focusable: own?.properties?.some((property) => property.name === "focusable" && property.value?.value === true) || false });
  }
  const frameTree = await session.cdp.send("Page.getFrameTree");
  const frameId = frameTree.frameTree.childFrames?.find((entry) => entry.frame.url.includes("/current/index.html"))?.frame.id;
  const full = await session.cdp.send("Accessibility.getFullAXTree", { frameId });
  const exposed = full.nodes.filter((node) => !node.ignored);
  const roles = {};
  for (const node of exposed) roles[node.role?.value || "unknown"] = (roles[node.role?.value || "unknown"] || 0) + 1;
  const result = { theme: session.theme, route, decorations, roles, exposedNodes: exposed.length };
  report.accessibilityTrees.push(result);
  assert.ok(decorations.length > 0);
  assert.ok(decorations.every((node) => node.ignored && !node.focusable), JSON.stringify(decorations.filter((node) => !node.ignored || node.focusable)));
  assert.ok(roles.button > 0 && roles.StaticText > 0, "real controls and content remain exposed");
  return { decorations: decorations.length, exposedNodes: exposed.length };
}
function csvCell(value) { return `"${String(value ?? "").replaceAll('"', '""')}"`; }
async function writeReports() {
  const fields = ["theme", "surface", "category", "backdrop", "foreground", "elementBackground", "surfaceBackground",
    "grainOpacity", "materialGrainOpacity", "worstBaseNoise", "worstMaterialNoise", "ratio", "threshold", "passed"];
  await writeFile(path.join(output, "contrast.csv"), [fields.join(","),
    ...report.contrast.map((row) => fields.map((field) => csvCell(row[field])).join(","))].join("\n") + "\n", { flag: "wx" });
  const table = ["# T12 Contrast Measurements", "", "Computed production styles; alpha composition includes black/white texture bounds. Normal-text AA requires 4.5:1.", "",
    "| Theme | Material | Text | Backdrop | Foreground RGB | Background RGB | Worst Ratio | AA |",
    "| --- | --- | --- | --- | --- | --- | ---: | --- |",
    ...report.contrast.map((row) => `| ${row.theme} | ${row.surface} | ${row.category} | ${row.backdrop} | ${formatColor(row.composedForeground)} | ${formatColor(row.composedBackground)} | ${row.ratio.toFixed(3)} | ${row.passed ? "PASS" : "FAIL"} |`)];
  await writeFile(path.join(output, "contrast.md"), table.join("\n") + "\n", { flag: "wx" });
  const actualFields = ["theme", "route", "selector", "material", "rawColor", "size", "weight",
    "opacity", "ratio", "threshold", "passed", "exempt", "nonuniform"];
  await writeFile(path.join(output, "actual-text.csv"), [actualFields.join(","),
    ...report.actualText.map((row) => actualFields.map((field) => csvCell(Array.isArray(row[field])
      ? row[field].join(";") : row[field])).join(","))].join("\n") + "\n", { flag: "wx" });
  const keyboard = ["# T12 Keyboard Walkthrough", "",
    "Each sequence below was traversed with real Tab key events. The numeric-input group may provide its visible ring through a 3px box shadow.", ""];
  for (const route of report.keyboard) {
    keyboard.push(`## ${route.theme} / ${route.route}`, "",
      `Completed focus cycle: ${route.cycleComplete}. Page controls reached: ${route.pageFocusCount}.`, "",
      "| Order | Selector | Material | Ring | Ratio | Visible | Result |", "| ---: | --- | --- | --- | ---: | --- | --- |");
    route.entries.forEach((row, index) => keyboard.push(`| ${index + 1} | \`${row.selector}\` | ${row.material} | ${
      row.shadowRing ? "box-shadow" : `${row.outlineWidth}px ${row.outline}`} | ${row.ratio.toFixed(3)} | ${row.visible} | ${row.passed ? "PASS" : "FAIL"} |`));
    keyboard.push("");
  }
  await writeFile(path.join(output, "keyboard.md"), keyboard.join("\n") + "\n", { flag: "wx" });
  report.summary = { checks: report.checks.length, passed: report.checks.filter((row) => row.passed).length,
    failed: report.checks.filter((row) => !row.passed).length, contrastRows: report.contrast.length,
    contrastFailures: report.contrast.filter((row) => !row.passed).length,
    actualTextFailures: report.actualText.filter((row) => row.passed === false).length,
    actualTextNeedsReview: report.actualText.filter((row) => row.nonuniform.length && !row.exempt).length,
    keyboardFailures: report.keyboard.flatMap((row) => row.entries).filter((row) => !row.passed).length,
    screenshots: report.screenshots.length };
  await writeFile(path.join(output, "results.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
}
try {
  browser = await chromium.launch({ channel: process.env.WINEFOX_BROWSER_CHANNEL || "chrome", headless: true });
  report.browser = browser.version();
  for (const theme of themes) {
    await check(`contrast ${theme}`, async () => {
      const session = await open(theme);
      try { return await contrastMatrix(session); } finally { await close(session); }
    });
    await check(`keyboard ${theme} all routes`, async () => {
      const session = await open(theme), shots = new Set();
      try {
        const results = [];
        for (const route of routes) results.push(await keyboardRoute(session, route, shots));
        await controlStates(session);
        const failures = results.flatMap((row) => row.entries.filter((entry) => !entry.passed).map((entry) => `${row.route} ${entry.selector}`));
        assert.ok(results.every((row) => row.cycleComplete && row.pageFocusCount > 0), "every page completes a Tab cycle through its controls");
        assert.equal(failures.length, 0, `${failures.length} focus failures: ${failures.slice(0, 12).join(", ")}`);
        return { routes: results.length, visited: results.reduce((count, row) => count + row.entries.length, 0) };
      } finally { await close(session); }
    });
    for (const [name, value] of [["prefers-reduced-transparency", "reduce"], ["prefers-contrast", "more"], ["forced-colors", "active"]]) {
      await check(`media ${theme} ${name}`, async () => {
        const session = await open(theme);
        try { return await mediaMode(session, name, value); } finally { await close(session); }
      });
    }
    for (const route of ["generate", "settings"]) {
      await check(`AX ${theme} ${route}`, async () => {
        const session = await open(theme);
        try { return await accessibilityTree(session, route); } finally { await close(session); }
      });
    }
  }
  await check("actual text AA audit", async () => {
    const failures = report.actualText.filter((row) => row.passed === false);
    assert.equal(failures.length, 0, `${failures.length} visible text samples below AA; first: ${failures.slice(0, 8).map((row) =>
      `${row.theme}/${row.route}/${row.selector}=${row.ratio.toFixed(2)}`).join(", ")}`);
    return { rows: report.actualText.length, nonuniformNeedsReview: report.actualText.filter((row) => row.nonuniform.length && !row.exempt).length };
  });
  await check("no page errors or external requests", async () => {
    assert.deepEqual(report.pageErrors, []); assert.deepEqual(report.remoteRequests, []);
  });
} finally {
  for (const context of sessions) await context.close();
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  await writeReports();
  console.log(`T12_ACCESSIBILITY_REPORT=${path.join(output, "results.json")}`);
}
if (report.summary.failed) process.exitCode = 1;
