import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const { chromium } = process.env.WINEFOX_PLAYWRIGHT_ROOT
  ? require(process.env.WINEFOX_PLAYWRIGHT_ROOT) : require("playwright");
const execute = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const output = path.resolve(root, "../任务书/报告/T10_截图", stamp);
const work = path.resolve(root, "../.work", `t10-browser-${stamp}`);
const baselineRef = "2b6045f";
const filter = process.env.WINEFOX_BROWSER_CHECK_FILTER || "";
const routes = ["generate", "quickdraw", "history", "favorites", "models", "lora", "settings", "diagnostics", "lab"];
const themes = ["light", "dark", "pink"];
await mkdir(output, { recursive: true });
await mkdir(work, { recursive: true });
const baselineDirectory = path.join(work, "baseline");
await mkdir(baselineDirectory);
const archive = await execute("git", ["archive", "--format=tar", baselineRef, "desktop_ui"],
  { cwd: root, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
const archivePath = path.join(work, "baseline.tar");
await writeFile(archivePath, archive.stdout, { flag: "wx" });
await execute("tar", ["-xf", archivePath, "-C", baselineDirectory], { cwd: root });
const baselineCommit = (await execute("git", ["rev-parse", baselineRef], { cwd: root })).stdout.trim();
const currentCommit = (await execute("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
const report = {
  capturedAt: new Date().toISOString(),
  browser: "",
  baselineCommit,
  currentCommit,
  currentWorkingTree: (await execute("git", ["status", "--short"], { cwd: root })).stdout,
  checkFilter: filter,
  checks: [],
  screenshots: [],
  matrix: [],
  startup: {},
  openStates: [],
  maxObservedBlur: 0,
  consoleErrors: [],
  pageErrors: [],
  remoteRequests: [],
  failedRequests: [],
  notes: [
    "Local HTTP server serves an unchanged git archive baseline and the current desktop_ui; it closes after the run.",
    "Only mock=1 scenario=success is used. A local parent frame replies to debug/room getState; room remains stopped.",
    "Visibility checks use a scoped document.hidden override and synthetic visibilitychange events.",
    "Startup uses three fresh contexts per revision, interleaved, with identical hardware hints, mock, viewport and readiness probe.",
    "Readiness requires the app to be opaque, warmup not to block hit testing, and the prompt and submit controls visible and enabled.",
    "The existing Quick Draw adult-content dialog is cancelled through its visible control; the test does not grant consent.",
  ],
};
const mime = new Map([
  [".html", "text/html; charset=utf-8"], [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"], [".svg", "image/svg+xml"], [".png", "image/png"],
  [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"],
  [".woff2", "font/woff2"], [".json", "application/json"],
]);
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      const revision = url.searchParams.get("revision") === "baseline" ? "baseline" : "current";
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block;overflow:hidden}</style></head>
<body><script>
addEventListener("message",event=>{
 const message=event.data;
 if(!message||typeof message!=="object")return;
 if(message.type==="winefox-ui-debug")event.source.postMessage({type:"winefox-ui-debug-reply",id:message.id,ok:true,state:{enabled:true}},"*");
 if(message.type==="winefox-ui-room")event.source.postMessage({type:"winefox-ui-room-reply",id:message.id,ok:true,state:{state:"stopped",enabled:false}},"*");
});
</script><iframe name="workbench" title="WineFox test workbench" src="/${revision}/index.html?mock=1&amp;scenario=success"></iframe></body></html>`);
      return;
    }
    const [, revision, ...parts] = decodeURIComponent(url.pathname).split("/");
    const directory = revision === "baseline" ? path.join(baselineDirectory, "desktop_ui")
      : revision === "current" ? path.join(root, "desktop_ui") : null;
    const filename = directory && path.resolve(directory, ...parts);
    if (!filename || !filename.startsWith(`${directory}${path.sep}`)) {
      response.writeHead(403);
      response.end();
      return;
    }
    const info = await stat(filename);
    if (!info.isFile()) throw Object.assign(new Error("not a file"), { code: "ENOENT" });
    response.writeHead(200, { "Content-Type": mime.get(path.extname(filename)) || "application/octet-stream", "Cache-Control": "no-store" });
    response.end(await readFile(filename));
  } catch (error) {
    response.writeHead(error.code === "ENOENT" ? 404 : 500);
    response.end(error.code === "ENOENT" ? "Not found" : "Test server error");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: process.env.WINEFOX_BROWSER_CHANNEL || "chrome", headless: true });
report.browser = browser.version();
report.machine = { platform: os.platform(), architecture: os.arch(), cpu: os.cpus()[0]?.model, logicalProcessors: os.cpus().length };

async function check(name, action) {
  if (filter && !name.includes(filter)) return;
  try {
    const result = await action();
    report.checks.push({ name, passed: true, result });
    console.log(`PASS ${name}`);
  } catch (error) {
    report.checks.push({ name, passed: false, error: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}

async function open({ revision = "current", theme = "light", reducedMotion = "no-preference", viewport = { width: 1280, height: 720 } } = {}) {
  const context = await browser.newContext({ viewport, locale: "zh-CN", reducedMotion });
  await context.route("**/*", async (route) => {
    if (/^https?:/.test(route.request().url()) && !route.request().url().startsWith(`${origin}/`)) {
      report.remoteRequests.push(route.request().url());
      await route.abort();
    } else await route.continue();
  });
  await context.addInitScript(({ selectedTheme }) => {
    Object.defineProperty(navigator, "hardwareConcurrency", { configurable: true, get: () => 8 });
    Object.defineProperty(navigator, "deviceMemory", { configurable: true, get: () => 8 });
    localStorage.setItem("wfx-theme", selectedTheme);
    localStorage.setItem("wfx-reduced-motion", "1");
    let seed = 29062026;
    Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    if (!location.pathname.endsWith("/index.html")) return;
    const visible = (element) => {
      if (!element || element.disabled) return false;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    };
    const unblocked = (element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return hit === element || element.contains(hit);
    };
    const probe = () => {
      const app = document.querySelector("#app-root");
      const prompt = document.querySelector("#g-prompt");
      const submit = document.querySelector("#g-submit");
      if (document.body?.classList.contains("ui-ready") && visible(app) &&
          Number(getComputedStyle(app).opacity) >= .99 && visible(prompt) && visible(submit) &&
          unblocked(prompt) && unblocked(submit)) {
        window.__t10ReadyMs = performance.now();
        return;
      }
      requestAnimationFrame(probe);
    };
    requestAnimationFrame(probe);
  }, { selectedTheme: theme });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("console", (message) => {
    if (message.type() === "error") report.consoleErrors.push({ revision, message: message.text() });
  });
  page.on("pageerror", (error) => report.pageErrors.push({ revision, message: error.message }));
  page.on("requestfailed", (request) => report.failedRequests.push({ revision, url: request.url(), failure: request.failure()?.errorText }));
  await page.goto(`${origin}/?revision=${revision}`);
  const frame = page.frame({ name: "workbench" });
  assert.ok(frame, "workbench iframe");
  await frame.waitForFunction(() => Number.isFinite(window.__t10ReadyMs), null, { timeout: 12000 });
  const readyMs = await frame.evaluate(() => window.__t10ReadyMs);
  const motionState = await frame.evaluate(() => ({
    cachePreference: localStorage.getItem("wfx-reduced-motion"),
    dataMotion: document.documentElement.getAttribute("data-motion"),
    systemReducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    effectiveReducedMotion: window.__wfxReducedMotion(),
  }));
  report.openStates.push({ revision, theme, ...motionState });
  await frame.evaluate(() => document.fonts.ready);
  return { context, page, frame, readyMs, motionState };
}

async function setMotion(frame, motion) {
  await frame.evaluate((value) => {
    if (value === "full") {
      localStorage.setItem("wfx-reduced-motion", "0");
      window.__wfxApplyMotion();
    } else document.documentElement.dataset.motion = value;
    globalThis.WineFoxLineArt?.sync(document);
  }, motion);
}

async function navigate(frame, route) {
  await frame.locator(`#rail a[href="#/${route}"]`).click();
  await frame.waitForFunction((expected) => {
    const selected = document.querySelector("#rail [aria-current='page']");
    const active = document.querySelector("#view-root");
    return selected?.getAttribute("href") === `#/${expected}` && active && !active.hidden &&
      !active.querySelector(":scope > .wfx-loading");
  }, route);
  await frame.waitForFunction(() => [...document.querySelectorAll("#view-root img")].every((image) => image.complete));
  await frame.evaluate(() => new Promise((resolve) => setTimeout(resolve, 700)));
  if (await frame.locator("#adult-cancel").count()) {
    await frame.locator("#adult-cancel").click();
    await frame.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));
  }
}

async function screenshot(page, name) {
  const filename = `${name}.png`;
  await writeFile(path.join(output, filename), await page.screenshot({ animations: "allow" }), { flag: "wx" });
  report.screenshots.push(filename);
}

async function audit(frame) {
  return frame.evaluate(() => {
    const visible = (element, inViewport = false) => {
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return false;
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      }
      return !inViewport || rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
    };
    const blur = [];
    const visibleBlur = [];
    for (const element of document.querySelectorAll("*")) {
      if (!visible(element)) continue;
      for (const pseudo of [null, "::before", "::after"]) {
        const style = getComputedStyle(element, pseudo);
        if (pseudo && (style.content === "none" || style.display === "none")) continue;
        const backdrop = style.backdropFilter || style.webkitBackdropFilter;
        if (!backdrop || backdrop === "none") continue;
        const item = { tag: element.tagName, id: element.id, className: element.getAttribute("class"), pseudo, filter: backdrop };
        blur.push(item);
        if (visible(element, true)) visibleBlur.push(item);
      }
    }
    const animations = document.getAnimations().map((animation) => ({
      name: animation.animationName || animation.transitionProperty || "web-animation",
      state: animation.playState,
      target: animation.effect?.target?.getAttribute?.("class") || animation.effect?.target?.tagName,
      iterations: String(animation.effect?.getTiming().iterations),
      properties: [...new Set(animation.effect?.getKeyframes().flatMap((keyframe) =>
        Object.keys(keyframe).filter((key) => !["offset", "easing", "composite", "computedOffset"].includes(key))) || [])],
    }));
    const rings = [...document.querySelectorAll("#rail .rail-item")].map((link) => ({
      route: link.getAttribute("href"), current: link.getAttribute("aria-current") === "page",
      count: link.querySelectorAll(".wf-nav-ring").length,
      ariaHidden: link.querySelector(".wf-nav-ring")?.getAttribute("aria-hidden"),
      focusable: link.querySelector(".wf-nav-ring")?.getAttribute("focusable"),
      paths: [...link.querySelectorAll(".wf-nav-ring path")].map((line) => ({
        offset: getComputedStyle(line).strokeDashoffset, opacity: getComputedStyle(line).opacity,
        length: line.getAttribute("pathLength"),
      })),
    }));
    const bounds = ["#app-root", ".topbar", ".rail", "#main", "#view-root"].map((selector) => {
      const element = document.querySelector(selector);
      const rect = element?.getBoundingClientRect();
      return { selector, left: rect?.left, right: rect?.right, top: rect?.top, bottom: rect?.bottom };
    });
    const grain = getComputedStyle(document.body, "::before");
    const shell = [...document.querySelectorAll(".topbar, .rail")].map((element) => {
      const style = getComputedStyle(element);
      return { className: element.className, background: style.backgroundColor, border: style.borderColor,
        foreground: style.color, blur: style.backdropFilter };
    });
    return {
      theme: document.documentElement.dataset.theme, motion: document.documentElement.dataset.motion || "system",
      blur, visibleBlur, animations, running: animations.filter((animation) => animation.state === "running").length,
      rings, bounds, shell,
      rootOverflow: document.documentElement.scrollWidth > innerWidth,
      mainOverflow: document.querySelector("#main").scrollWidth > document.querySelector("#main").clientWidth + 1,
      images: [...document.querySelectorAll("#view-root img")].filter((image) => visible(image)).map((image) =>
        ({ src: image.getAttribute("src")?.slice(0, 120), complete: image.complete, naturalWidth: image.naturalWidth })),
      grain: { display: grain.display, image: grain.backgroundImage, opacity: grain.opacity },
    };
  });
}

function assertRings(snapshot) {
  assert.equal(snapshot.rings.length, 9, "all eight navigation routes and debug lab");
  assert.equal(snapshot.rings.filter((ring) => ring.current).length, 1);
  let drawn = 0;
  for (const ring of snapshot.rings) {
    assert.equal(ring.count, 1, `${ring.route} has one ring`);
    assert.equal(ring.ariaHidden, "true");
    assert.equal(ring.focusable, "false");
    assert.ok(ring.paths.length > 0);
    for (const line of ring.paths) {
      assert.equal(line.length, "1");
      assert.equal(Number.parseFloat(line.offset), ring.current ? 0 : 1, `${ring.route} stroke state`);
      assert.equal(Number(line.opacity), ring.current ? 1 : 0, `${ring.route} opacity`);
    }
    if (ring.paths.every((line) => Number.parseFloat(line.offset) === 0 && Number(line.opacity) === 1)) drawn++;
  }
  assert.equal(drawn, 1, "only current navigation circle is drawn");
}

function assertPage(snapshot) {
  const allowed = new Set(["transform", "opacity", "strokeDashoffset", "clipPath"]);
  report.maxObservedBlur = Math.max(report.maxObservedBlur, snapshot.visibleBlur.length);
  assert.equal(snapshot.rootOverflow, false, "document horizontal overflow");
  assert.equal(snapshot.mainOverflow, false, "workspace horizontal overflow");
  assert.ok(snapshot.visibleBlur.length <= 4, `visible blur budget exceeded: ${JSON.stringify(snapshot.visibleBlur)}`);
  for (const image of snapshot.images) assert.ok(image.complete && image.naturalWidth > 0, `image failed: ${image.src}`);
  for (const animation of snapshot.animations) {
    for (const property of animation.properties) {
      assert.ok(allowed.has(property), `${animation.name} animates ${property}`);
    }
  }
}

function assertReduced(snapshot) {
  assert.equal(snapshot.running, 0, "no animation running in reduced motion");
  assert.deepEqual(snapshot.blur, [], "all rendered elements and pseudo-elements have no blur");
  assert.notEqual(snapshot.grain.display, "none", "static paper grain retained");
  assert.notEqual(snapshot.grain.image, "none", "static paper image retained");
  assertRings(snapshot);
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
let session;
try {
  await check("startup same-machine three-run baseline comparison", async () => {
    const samples = { baseline: [], current: [] };
    const motionStates = { baseline: [], current: [] };
    for (let index = 0; index < 3; index++) {
      for (const revision of index % 2 ? ["current", "baseline"] : ["baseline", "current"]) {
        const loaded = await open({ revision });
        try {
          await loaded.frame.locator("#g-prompt").fill("T10 startup readiness");
          assert.equal(await loaded.frame.locator("#g-prompt").inputValue(), "T10 startup readiness");
          await loaded.frame.locator("#g-submit").click({ trial: true });
          samples[revision].push(loaded.readyMs);
          motionStates[revision].push(loaded.motionState);
          assert.equal(loaded.motionState.effectiveReducedMotion, false, "adaptive default remains full on this high-power test profile");
        } finally { await loaded.context.close(); }
      }
    }
    report.startup = {
      samples, motionStates, baselineMedianMs: median(samples.baseline), currentMedianMs: median(samples.current),
      readiness: "ui-ready; app opacity >= 0.99; visible enabled prompt and submit; center-point hit test; fill and trial click verified",
      mock: "success", viewport: "1280x720", reducedMotion: "no-preference", hardwareHints: { cores: 8, memoryGiB: 8 },
      cachePreference: "1 (adaptive enabled; no reduction with these hardware hints and system preference)",
    };
    report.startup.changeMs = report.startup.currentMedianMs - report.startup.baselineMedianMs;
    await writeFile(path.join(output, "startup.json"), `${JSON.stringify(report.startup, null, 2)}\n`, { flag: "wx" });
    assert.ok(report.startup.currentMedianMs <= report.startup.baselineMedianMs,
      `current median ${report.startup.currentMedianMs.toFixed(1)}ms > baseline ${report.startup.baselineMedianMs.toFixed(1)}ms`);
    return report.startup;
  });

  for (const theme of themes) {
    session = await open({ theme });
    await setMotion(session.frame, "full");
    for (const route of routes) {
      await check(`matrix ${theme} 1280x720 ${route}`, async () => {
        await navigate(session.frame, route);
        const snapshot = await audit(session.frame);
        report.matrix.push({ theme, route, viewport: "1280x720", ...snapshot });
        await screenshot(session.page, `${theme}-1280x720-${route}`);
        assertPage(snapshot);
        assertRings(snapshot);
        return { visibleBlur: snapshot.visibleBlur.length, images: snapshot.images.length };
      });
    }
    await check(`overview ${theme} 1920x1080`, async () => {
      await session.page.setViewportSize({ width: 1920, height: 1080 });
      await navigate(session.frame, "generate");
      const snapshot = await audit(session.frame);
      await screenshot(session.page, `${theme}-1920x1080-overview`);
      assertPage(snapshot);
      assertRings(snapshot);
      return { visibleBlur: snapshot.visibleBlur.length };
    });
    await check(`reduced ${theme} all navigation`, async () => {
      await session.page.setViewportSize({ width: 1280, height: 720 });
      await setMotion(session.frame, "reduce");
      const results = [];
      for (const route of routes) {
        await navigate(session.frame, route);
        const snapshot = await audit(session.frame);
        assertPage(snapshot);
        assertReduced(snapshot);
        results.push({ route, running: snapshot.running, blur: snapshot.blur.length });
      }
      await navigate(session.frame, "generate");
      await screenshot(session.page, `${theme}-1280x720-reduced`);
      return results;
    });
    await session.context.close();
    session = null;
  }

  session = await open();
  await setMotion(session.frame, "full");
  await check("modal and notification preserve glass budget and keyboard focus", async () => {
    await session.frame.locator('#rail a[href="#/quickdraw"]').click();
    await session.frame.locator("#adult-cancel").waitFor({ state: "visible" });
    await session.frame.evaluate(async () => {
      const { toast } = await import("./js/utils.js");
      toast("T10 modal notification", "ok", 10000);
    });
    await session.frame.evaluate(() => new Promise((resolve) => setTimeout(resolve, 750)));
    const snapshot = await audit(session.frame);
    assertPage(snapshot);
    assertRings(snapshot);
    const modal = await session.frame.locator(".modal").evaluate((element) => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, blur: style.backdropFilter };
    });
    assert.notEqual(modal.blur, "none", "full modal uses G3 glass");
    await screenshot(session.page, "light-modal-notification");
    await session.frame.locator("#adult-cancel").focus();
    await session.page.keyboard.press("Escape");
    assert.equal(await session.frame.locator("#adult-cancel").count(), 0);
    assert.equal(await session.frame.evaluate(() => document.activeElement?.getAttribute("href")), "#/quickdraw");
    await session.frame.evaluate(() => document.querySelectorAll(".toast").forEach((toast) => toast.remove()));
    await navigate(session.frame, "generate");
    return { visibleBlur: snapshot.visibleBlur.length, modal, focusReturned: true };
  });
  await check("switching to reduced motion stops active CSS and Web Animations", async () => {
    await setMotion(session.frame, "full");
    const before = await session.frame.evaluate(async () => {
      const { store } = await import("./js/store.js");
      const { loadingState } = await import("./js/utils.js");
      const fixture = loadingState("T10 reduced transition fixture");
      fixture.id = "t10-reduce-fixture";
      document.querySelector("#view-root").append(fixture);
      store.setJobTally(2, 1);
      return document.getAnimations().map((animation) => ({
        type: animation.constructor.name, state: animation.playState,
      }));
    });
    assert.ok(before.some((animation) => animation.type === "Animation" && animation.state === "running"),
      "badge Web Animation actually starts in full mode");
    assert.ok(before.some((animation) => animation.type === "CSSAnimation" && animation.state === "running"),
      "CSS loading animation actually starts in full mode");
    await setMotion(session.frame, "reduce");
    await session.frame.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));
    const after = await audit(session.frame);
    assertReduced(after);
    await session.frame.evaluate(async () => {
      document.querySelector("#t10-reduce-fixture").remove();
      const { store } = await import("./js/store.js");
      store.setJobTally(0, 0);
    });
    await setMotion(session.frame, "full");
    return { before, after: { running: after.running, blur: after.blur.length } };
  });
  await check("hidden waiting animations pause and resume", async () => {
    await session.frame.evaluate(async () => {
      const { loadingState } = await import("./js/utils.js");
      const fixture = loadingState("T10 waiting fixture");
      fixture.id = "t10-waiting-fixture";
      document.querySelector("#view-root").append(fixture);
      document.querySelector("#conn-status").className = "conn warn";
    });
    await session.frame.waitForFunction(() => document.getAnimations().some((animation) =>
      animation.effect?.getTiming().iterations === Infinity && animation.playState === "running"));
    const running = (await audit(session.frame)).animations.filter((animation) => animation.iterations === "Infinity");
    assert.ok(running.length > 0, "a real loading/warn loop is running before hiding");
    await session.frame.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await session.frame.waitForFunction(() => document.documentElement.dataset.pageHidden === "true");
    const hidden = (await audit(session.frame)).animations.filter((animation) => animation.iterations === "Infinity");
    assert.ok(hidden.length > 0);
    assert.ok(hidden.every((animation) => animation.state === "paused"), JSON.stringify(hidden));
    await session.frame.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await session.frame.waitForFunction(() => document.getAnimations().some((animation) =>
      animation.effect?.getTiming().iterations === Infinity && animation.playState === "running"));
    const resumed = (await audit(session.frame)).animations.filter((animation) => animation.iterations === "Infinity");
    await session.frame.evaluate(() => {
      document.querySelector("#t10-waiting-fixture").remove();
      document.querySelector("#conn-status").className = "conn ok";
    });
    return { method: "synthetic visibilitychange", running, hidden, resumed };
  });
  await check("theme switch retains a single selected ring", async () => {
    const observed = [];
    for (let index = 0; index < 3; index++) {
      await session.frame.locator("#theme-toggle").click();
      await session.frame.evaluate(() => new Promise((resolve) => setTimeout(resolve, 750)));
      const snapshot = await audit(session.frame);
      assertPage(snapshot);
      assertRings(snapshot);
      observed.push(snapshot.theme);
      await session.frame.evaluate(() => document.querySelectorAll(".toast").forEach((toast) => toast.remove()));
    }
    assert.deepEqual(new Set(observed), new Set(themes));
    return observed;
  });
  await check("shared input and notification decorations", async () => {
    await session.frame.locator("#g-prompt").focus();
    const focus = await session.frame.locator("#g-prompt").evaluate((element) => ({
      transform: getComputedStyle(element).transform, focused: document.activeElement === element,
      controlBottom: element.getBoundingClientRect().bottom,
      ruleTop: element.closest(".field")?.querySelector(".wf-control-rule")?.getBoundingClientRect().top,
    }));
    assert.equal(focus.focused, true);
    assert.equal(focus.transform, "none", "focused field does not translate");
    assert.ok(Math.abs(focus.controlBottom - 1 - focus.ruleTop) <= 1, "focus rule follows the actual control bottom");
    await session.frame.evaluate(async () => {
      const { toast } = await import("./js/utils.js");
      toast("T10 success", "ok", 10000);
      toast("T10 failure", "err", 10000);
    });
    await session.frame.waitForFunction(() => document.querySelectorAll(".toast .wf-line-art").length === 2);
    const paths = await session.frame.locator(".toast .wf-line-art path").evaluateAll((lines) =>
      lines.map((line) => line.getAttribute("pathLength")));
    assert.ok(paths.length >= 2 && paths.every((value) => value === "1"));
    const snapshot = await audit(session.frame);
    assertPage(snapshot);
    await screenshot(session.page, "light-notifications");
    await setMotion(session.frame, "reduce");
    await session.frame.evaluate(async () => {
      const { store } = await import("./js/store.js");
      store.setJobTally(1, 1);
    });
    assertReduced(await audit(session.frame));
    await session.frame.evaluate(() => document.querySelectorAll(".toast").forEach((toast) => toast.remove()));
    return { focus, notificationPaths: paths.length, fullBlurCount: snapshot.visibleBlur.length };
  });
  await check("LoRA detail closes after switching full motion to reduce", async () => {
    await setMotion(session.frame, "full");
    await navigate(session.frame, "lora");
    await session.frame.locator('[data-lora-tab="discover"]').click();
    await session.frame.locator("#lora-online-query").fill("Verina");
    await session.frame.locator("#lora-online-query").press("Enter");
    const card = session.frame.locator("[data-lora-detail]").first();
    await card.waitFor({ state: "visible" });
    await session.frame.waitForFunction(() => document.querySelector(".lora-market-thumb")?.classList.contains("is-loaded"));
    await card.click();
    await session.frame.locator(".lora-detail-overlay").waitFor({ state: "visible" });
    await session.frame.waitForFunction(() => document.querySelector(".lora-detail-preview")?.classList.contains("is-shared-complete"));
    await setMotion(session.frame, "reduce");
    assertReduced(await audit(session.frame));
    await session.frame.locator("[data-lora-detail-close]").click();
    const immediate = await session.frame.evaluate(() => ({
      flight: document.querySelectorAll(".lora-detail-flight").length,
      running: document.getAnimations().filter((animation) => animation.playState === "running").length,
    }));
    assert.equal(immediate.flight, 0, "reduced-motion close creates no return flight");
    assert.equal(immediate.running, 0, "reduced-motion close starts no new animation");
    await session.frame.locator(".lora-detail-overlay").waitFor({ state: "detached" });
    assert.equal(await card.evaluate((element) => document.activeElement === element), true);
    await navigate(session.frame, "generate");
    return { ...immediate, focusReturned: true };
  });
  await session.context.close();
  session = null;

  await check("system reduced motion and explicit full override", async () => {
    session = await open({ reducedMotion: "reduce" });
    const reduced = await audit(session.frame);
    assertReduced(reduced);
    await setMotion(session.frame, "full");
    await navigate(session.frame, "settings");
    const full = await audit(session.frame);
    assert.equal(full.motion, "full");
    assert.ok(full.visibleBlur.length > 0, "explicit full restores static glass over OS reduce");
    assertRings(full);
    await session.context.close();
    session = null;
    return { systemReduced: { running: reduced.running, blur: reduced.blur.length }, explicitFull: { blur: full.visibleBlur.length } };
  });
  await check("transparency and contrast media preferences", async () => {
    session = await open();
    await setMotion(session.frame, "full");
    const cdp = await session.context.newCDPSession(session.page);
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
    });
    assert.equal(await session.frame.evaluate(() => matchMedia("(prefers-reduced-transparency: reduce)").matches), true);
    const reduced = await audit(session.frame);
    assert.deepEqual(reduced.blur, []);
    const surfaces = await session.frame.locator(".topbar, .rail").evaluateAll((elements) =>
      elements.map((element) => getComputedStyle(element).backgroundColor));
    assert.ok(surfaces.every((color) => color.startsWith("rgb(")), "transparency preference makes shell surfaces opaque");
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-contrast", value: "more" }] });
    assert.equal(await session.frame.evaluate(() => matchMedia("(prefers-contrast: more)").matches), true);
    const contrast = await audit(session.frame);
    assert.ok(contrast.grain.image === "none" || Number(contrast.grain.opacity) === 0, "more contrast suppresses paper texture");
    await cdp.detach();
    await session.context.close();
    session = null;
    return { reducedTransparency: { blur: reduced.blur.length, surfaces }, contrastGrain: contrast.grain };
  });
  await check("browser diagnostics and local-only requests", async () => {
    assert.deepEqual(report.consoleErrors, [], "browser console errors");
    assert.deepEqual(report.pageErrors, [], "uncaught browser errors");
    assert.deepEqual(report.remoteRequests, [], "external network request");
    assert.deepEqual(report.failedRequests.filter((item) => item.failure !== "net::ERR_ABORTED"), [], "failed asset requests");
    return { consoleErrors: 0, pageErrors: 0, externalRequests: 0 };
  });
} finally {
  await session?.context.close();
  await browser.close();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  report.passed = report.checks.filter((item) => item.passed).length;
  report.failed = report.checks.filter((item) => !item.passed).length;
  await writeFile(path.join(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  console.log(`RESULT ${report.passed}/${report.checks.length} passed; ${report.screenshots.length} screenshots; ${output}`);
}
if (report.failed) process.exitCode = 1;
