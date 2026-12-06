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
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const output = path.resolve(root, "../任务书/报告/T11_截图", stamp);
const filter = process.env.WINEFOX_BROWSER_CHECK_FILTER || "";
const themes = ["light", "dark", "pink"];
const routes = ["generate", "quickdraw", "history", "favorites", "models", "lora", "settings", "diagnostics", "lab"];
const selectors = {
  generate: ["#g-prompt", "#g-submit", "#canvas-area"],
  quickdraw: ["#qd-result", "#qd-prompt", "#qd-status"],
  history: ["#h-grid", "#h-select", "#h-trash"],
  favorites: ["#f-add", "#f-cats", "#f-body"],
  models: ["#m-refresh", "#m-body"],
  lora: ["[data-lora-tab='installed']"],
  settings: ["#s-body"],
  diagnostics: ["#d-refresh", "#d-export", "#d-body"],
  lab: ["#lab-room-form", "#lab-start", "#lab-status"],
};
const report = {
  capturedAt: new Date().toISOString(), checkFilter: filter, checks: [], screenshots: [],
  matrix: [], motion: [], maxVisibleBlur: 0, consoleErrors: [], pageErrors: [],
  remoteRequests: [], failedRequests: [],
  notes: [
    "An ephemeral loopback static server serves current desktop_ui and closes in finally; all external requests are blocked.",
    "All API activity uses the repository's mock=1 scenarios. The versioned adult-content consent is seeded only in isolated in-memory mock settings.",
    "The parent frame supplies debug enabled, room stopped, and an update failure fixture. No installer, room process, or real settings API is invoked.",
    "Character thumbnail HTTP requests receive a local SVG fixture because browser image requests bypass the mock fetch wrapper.",
    "125% and 200% use CSS viewport dimensions 1280/scale by 720/scale and deviceScaleFactor=scale, matching the available layout at those scales.",
    "Motion frames pause actual CSS/Web Animations and set currentTime. Only the result reveal's fallback timeout is held during its three-frame capture.",
    "Visibility tests use a scoped document.hidden override and a synthetic visibilitychange event.",
    "The environment tab uses read-only in-memory API method fixtures; the first-run wizard saves only into the existing mock settings.",
  ],
};
await mkdir(output, { recursive: true });
const mime = new Map([
  [".html", "text/html; charset=utf-8"], [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"], [".svg", "image/svg+xml"], [".png", "image/png"],
  [".webp", "image/webp"], [".jpg", "image/jpeg"], [".woff2", "font/woff2"],
]);
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      const scenario = ["success", "queued", "fail", "offline", "unconfigured"].includes(url.searchParams.get("scenario"))
        ? url.searchParams.get("scenario") : "success";
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block;overflow:hidden}</style></head>
<body><script>
addEventListener("message",event=>{
const m=event.data;if(!m||typeof m!=="object")return;
if(m.type==="winefox-ui-debug")event.source.postMessage({type:"winefox-ui-debug-reply",id:m.id,ok:true,state:{enabled:true}},"*");
if(m.type==="winefox-ui-room")event.source.postMessage({type:"winefox-ui-room-reply",id:m.id,ok:true,state:{state:"stopped",enabled:false}},"*");
if(m.type==="winefox-ui-update")event.source.postMessage({type:"winefox-ui-update-reply",id:m.id,ok:true,state:{phase:"failed",error:"T11 mock update download failure",currentVersion:"8.7.0",busyTasks:0}},"*");
});
</script><iframe name="workbench" title="WineFox test workbench" src="/current/index.html?mock=1&amp;scenario=${scenario}"></iframe></body></html>`);
      return;
    }
    if (/^\/api\/v1\/characters\/[^/]+\/thumbnail$/.test(url.pathname)) {
      response.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
      response.end('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160"><rect width="160" height="160" fill="#c6dacb"/><circle cx="80" cy="60" r="30" fill="#536a5b"/><path d="M26 160V125Q80 72 134 125V160Z" fill="#738f7e"/></svg>');
      return;
    }
    const directory = path.join(root, "desktop_ui");
    const relative = decodeURIComponent(url.pathname).replace(/^\/current\//, "");
    const filename = path.resolve(directory, relative);
    if (!url.pathname.startsWith("/current/") || !filename.startsWith(`${directory}${path.sep}`)) {
      response.writeHead(403); response.end(); return;
    }
    if (!(await stat(filename)).isFile()) throw Object.assign(new Error("not a file"), { code: "ENOENT" });
    response.writeHead(200, { "Content-Type": mime.get(path.extname(filename)) || "application/octet-stream", "Cache-Control": "no-store" });
    response.end(await readFile(filename));
  } catch (error) {
    response.writeHead(error.code === "ENOENT" ? 404 : 500);
    response.end(error.code === "ENOENT" ? "Not found" : "Test server error");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
const sessions = new Set();
async function check(name, action) {
  if (filter && !filter.split(",").some((part) => name.includes(part.trim()))) return;
  try {
    const result = await action();
    report.checks.push({ name, passed: true, result });
    console.log(`PASS ${name}`);
  } catch (error) {
    report.checks.push({ name, passed: false, error: error.stack || error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
async function open({ theme = "light", scenario = "success", scale = 1, reducedMotion = "no-preference" } = {}) {
  const context = await browser.newContext({
    viewport: { width: Math.floor(1280 / scale), height: Math.floor(720 / scale) },
    deviceScaleFactor: scale, reducedMotion, locale: "zh-CN",
  });
  sessions.add(context);
  await context.route("**/*", async (route) => {
    if (/^https?:/.test(route.request().url()) && !route.request().url().startsWith(`${origin}/`)) {
      report.remoteRequests.push(route.request().url());
      await route.abort();
    } else await route.continue();
  });
  await context.addInitScript(({ theme }) => {
    Object.defineProperty(navigator, "hardwareConcurrency", { configurable: true, get: () => 8 });
    Object.defineProperty(navigator, "deviceMemory", { configurable: true, get: () => 8 });
    localStorage.setItem("wfx-theme", theme);
    localStorage.setItem("wfx-reduced-motion", "1");
  }, { theme });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("console", (entry) => {
    if (entry.type() === "error") report.consoleErrors.push({ theme, scenario, text: entry.text() });
  });
  page.on("pageerror", (error) => report.pageErrors.push({ theme, scenario, text: error.message }));
  page.on("requestfailed", (request) => report.failedRequests.push({ theme, scenario, url: request.url(), error: request.failure()?.errorText }));
  await page.goto(`${origin}/?scenario=${scenario}`);
  const frame = page.frame({ name: "workbench" });
  await frame.waitForFunction(() => document.body?.classList.contains("ui-ready") && document.querySelectorAll("#rail .rail-item").length === 9);
  await frame.evaluate(() => document.fonts.ready);
  if (scenario !== "offline") {
    await frame.evaluate(async () => {
      const { api } = await import("./js/api.js");
      const { store } = await import("./js/store.js");
      const { ADULT_CONTENT_VERSION } = await import("./js/adult-consent.js");
      const settings = await api.saveSettings({ consents: { adult_content: ADULT_CONTENT_VERSION } });
      store.set("settings", settings);
    });
  }
  return { context, page, frame, theme, scenario, scale };
}
async function close(session) {
  await session.context.close();
  sessions.delete(session.context);
}
async function motion(frame, preference) {
  await frame.evaluate((value) => {
    if (value === "full") {
      localStorage.setItem("wfx-reduced-motion", "0");
      window.__wfxApplyMotion();
    } else document.documentElement.dataset.motion = value;
    globalThis.WineFoxLineArt?.sync(document);
  }, preference);
}
async function settle(frame, delay = 250) {
  await frame.evaluate((time) => new Promise((resolve) => setTimeout(resolve, time)), delay);
}
async function navigate(frame, route, delay = 550) {
  await frame.locator(`#rail a[href="#/${route}"]`).click();
  await frame.waitForFunction((expected) => {
    const active = document.querySelector("#view-root");
    return document.querySelector("#rail [aria-current='page']")?.getAttribute("href") === `#/${expected}`
      && active && !active.hidden && !active.querySelector(":scope > .wfx-loading");
  }, route);
  await settle(frame, delay);
  if (await frame.locator("#adult-cancel").count()) {
    await frame.locator("#adult-cancel").click();
    throw new Error("Isolated mock consent fixture did not take effect");
  }
  await frame.waitForFunction(() => [...document.querySelectorAll("#view-root img")].every((image) => {
    const rect = image.getBoundingClientRect();
    return rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth || image.complete;
  }));
}
async function shot(session, name) {
  const filename = `${name}.png`;
  await writeFile(path.join(output, filename), await session.page.screenshot({ animations: "allow" }), { flag: "wx" });
  report.screenshots.push(filename);
}
async function audit(frame) {
  return frame.evaluate(() => {
    const visible = (element, viewport = false) => {
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return false;
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      }
      return !viewport || rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
    };
    const blur = [];
    for (const element of document.querySelectorAll("*")) {
      if (!visible(element)) continue;
      for (const pseudo of [null, "::before", "::after"]) {
        const style = getComputedStyle(element, pseudo);
        if (pseudo && (style.content === "none" || style.display === "none")) continue;
        const filter = style.backdropFilter || style.webkitBackdropFilter;
        if (filter && filter !== "none") blur.push({ tag: element.tagName, id: element.id, className: element.getAttribute("class"), pseudo, filter, inViewport: visible(element, true) });
      }
    }
    const animations = document.getAnimations().map((animation) => ({
      name: animation.animationName || animation.transitionProperty || "web-animation",
      state: animation.playState, target: animation.effect?.target?.getAttribute?.("class"),
      iterations: String(animation.effect?.getTiming().iterations),
      properties: [...new Set(animation.effect?.getKeyframes().flatMap((keyframe) =>
        Object.keys(keyframe).filter((key) => !["offset", "easing", "composite", "computedOffset"].includes(key))))],
    }));
    const main = document.querySelector("#main");
    const art = [...document.querySelectorAll(".wf-line-art")].filter((svg) => visible(svg)).map((svg) => ({
      hidden: svg.getAttribute("aria-hidden"), focusable: svg.getAttribute("focusable"), tabIndex: svg.getAttribute("tabindex"),
      lengths: [...svg.querySelectorAll("path")].map((line) => line.getAttribute("pathLength")),
    }));
    return {
      theme: document.documentElement.dataset.theme, motion: document.documentElement.dataset.motion,
      blur, animations, art, visibleBlur: blur.filter((item) => item.inViewport).length,
      running: animations.filter((item) => item.state === "running").length,
      rootOverflow: document.documentElement.scrollWidth > innerWidth + 1,
      mainOverflow: !!main && main.scrollWidth > main.clientWidth + 1,
      mainWidth: main?.clientWidth, mainScrollWidth: main?.scrollWidth,
      images: [...document.querySelectorAll("#view-root img")].filter((image) => visible(image, true)).map((image) => ({
        src: image.getAttribute("src")?.slice(0, 100), complete: image.complete, width: image.naturalWidth,
      })),
      masks: document.querySelectorAll(".wf-result-mask").length,
      overflowElements: [...document.querySelectorAll("#view-root *")].filter((element) =>
        visible(element) && element.getBoundingClientRect().right > innerWidth + 1).slice(0, 8).map((element) => ({
        tag: element.tagName, id: element.id, className: element.getAttribute("class"), right: element.getBoundingClientRect().right,
      })),
    };
  });
}
function assertPage(snapshot, { reduced = false } = {}) {
  const allowed = new Set(["transform", "opacity", "strokeDashoffset", "clipPath"]);
  report.maxVisibleBlur = Math.max(report.maxVisibleBlur, snapshot.visibleBlur);
  assert.equal(snapshot.rootOverflow, false, "document horizontal overflow");
  assert.equal(snapshot.mainOverflow, false, `workspace horizontal overflow: ${JSON.stringify(snapshot.overflowElements)}`);
  assert.ok(snapshot.visibleBlur <= 4, `glass budget: ${JSON.stringify(snapshot.blur)}`);
  for (const image of snapshot.images) assert.ok(image.complete && image.width > 0, `image failed: ${image.src}`);
  for (const art of snapshot.art) {
    assert.equal(art.hidden, "true");
    assert.equal(art.focusable, "false");
    assert.ok(art.tabIndex === null || art.tabIndex === "-1");
    assert.ok(art.lengths.length && art.lengths.every((length) => length === "1"));
  }
  for (const animation of snapshot.animations) {
    for (const property of animation.properties) assert.ok(allowed.has(property), `${animation.name}: forbidden ${property}`);
  }
  if (reduced) {
    assert.equal(snapshot.running, 0, "reduced motion has no running animations");
    assert.deepEqual(snapshot.blur, [], "reduced motion has no backdrop filter");
    assert.equal(snapshot.masks, 0, "reduced motion leaves no reveal mask");
  }
}
async function captureNext(frame, selector, holdReveal = false) {
  await frame.evaluate(({ selector, holdReveal }) => {
    window.__t11Capture?.release();
    const originalTimeout = window.setTimeout;
    const held = [];
    if (holdReveal) window.setTimeout = function (callback, delay, ...args) {
      if (delay <= 640 && new Error().stack?.includes("paper-art.js")) {
        held.push(() => callback(...args));
        return -held.length;
      }
      return originalTimeout.call(this, callback, delay, ...args);
    };
    const capture = {
      animations: [], selector,
      release() {
        observer.disconnect();
        window.setTimeout = originalTimeout;
        for (const animation of capture.animations) {
          try { animation.finish(); } catch { animation.cancel(); }
        }
        held.forEach((callback) => callback());
      },
    };
    const observer = new MutationObserver(() => {
      const target = document.querySelector(selector);
      if (!target) return;
      getComputedStyle(target).opacity;
      const found = document.getAnimations().filter((animation) =>
        animation.effect?.target === target || target.contains(animation.effect?.target));
      if (!found.length) return;
      capture.animations = found;
      found.forEach((animation) => animation.pause());
      observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
    window.__t11Capture = capture;
  }, { selector, holdReveal });
}
async function frames(session, name, times) {
  await session.frame.waitForFunction(() => window.__t11Capture?.animations.length > 0);
  const details = await session.frame.evaluate(() => window.__t11Capture.animations.map((animation) => ({
    duration: animation.effect.getTiming().duration,
    properties: [...new Set(animation.effect.getKeyframes().flatMap((frame) =>
      Object.keys(frame).filter((key) => !["offset", "easing", "composite", "computedOffset"].includes(key))))],
  })));
  for (const time of times) {
    await session.frame.evaluate((value) => window.__t11Capture.animations.forEach((animation) => { animation.currentTime = value; }), time);
    await shot(session, `motion-${name}-${time}ms`);
  }
  report.motion.push({ name, times, details });
  await session.frame.evaluate(() => { window.__t11Capture.release(); window.__t11Capture = null; });
  return details;
}
async function submit(session, view = "generate") {
  const prompt = view === "generate" ? "#g-prompt" : "#qd-prompt";
  await session.frame.locator(prompt).fill("T11 local paper illustration, soft daylight");
  await settle(session.frame, 650);
  await session.frame.locator(view === "generate" ? "#g-submit" : "#qd-submit").click();
}

try {
  browser = await chromium.launch({ channel: process.env.WINEFOX_BROWSER_CHANNEL || "chrome", headless: true });
  report.browser = browser.version();
  for (const theme of themes) {
    await check(`matrix ${theme} all routes and large views`, async () => {
      const session = await open({ theme });
      try {
        await motion(session.frame, "full");
        for (const route of routes) {
          await navigate(session.frame, route);
          for (const selector of selectors[route]) assert.equal(await session.frame.locator(selector).count(), 1, `${route}: ${selector}`);
          const snapshot = await audit(session.frame);
          report.matrix.push({ theme, route, viewport: "1280x720", ...snapshot });
          await shot(session, `${theme}-1280x720-${route}`);
          assertPage(snapshot);
        }
        await session.page.setViewportSize({ width: 1920, height: 1080 });
        for (const route of ["generate", "history", "lora"]) {
          await navigate(session.frame, route);
          const snapshot = await audit(session.frame);
          report.matrix.push({ theme, route, viewport: "1920x1080", ...snapshot });
          await shot(session, `${theme}-1920x1080-${route}`);
          assertPage(snapshot);
        }
        return { routes: routes.length, largeViews: 3 };
      } finally { await close(session); }
    });
    await check(`reduced ${theme} all routes`, async () => {
      const session = await open({ theme, reducedMotion: "reduce" });
      try {
        const results = [];
        for (const route of routes) {
          await navigate(session.frame, route);
          const snapshot = await audit(session.frame);
          assertPage(snapshot, { reduced: true });
          results.push({ route, running: snapshot.running, blur: snapshot.blur.length });
        }
        await shot(session, `${theme}-reduced-lab`);
        return results;
      } finally { await close(session); }
    });
    for (const scale of [1.25, 2]) {
      await check(`zoom ${theme} ${scale * 100}% all routes`, async () => {
        const session = await open({ theme, scale, reducedMotion: "reduce" });
        try {
          const results = [];
          for (const route of routes) {
            await navigate(session.frame, route, 100);
            const snapshot = await audit(session.frame);
            await shot(session, `${theme}-zoom${scale * 100}-${route}`);
            assertPage(snapshot, { reduced: true });
            results.push({ route, width: snapshot.mainWidth, scrollWidth: snapshot.mainScrollWidth });
          }
          return results;
        } finally { await close(session); }
      });
    }
  }
  await check("success generation reveals a loaded image in at most 640ms", async () => {
    const session = await open();
    try {
      await motion(session.frame, "full");
      await captureNext(session.frame, ".wf-result-mask", true);
      await submit(session);
      await session.frame.locator(".wf-result-mask").waitFor();
      const details = await frames(session, "result", [0, 320, 639]);
      assert.ok(details.every((item) => item.duration <= 640));
      await session.frame.waitForFunction(() => !document.querySelector(".wf-result-mask"));
      const image = await session.frame.locator('#canvas-area img[alt="生成结果预览"]').evaluate((element) => ({
        loaded: element.complete && element.naturalWidth > 0, opacity: getComputedStyle(element).opacity,
      }));
      assert.equal(image.loaded, true);
      assert.equal(image.opacity, "1");
      assertPage(await audit(session.frame));
      await shot(session, "scenario-success");
      return { image, details };
    } finally { await close(session); }
  });
  await check("reduced success is immediate for generation and quickdraw", async () => {
    const session = await open({ reducedMotion: "reduce" });
    try {
      const results = [];
      for (const route of ["generate", "quickdraw"]) {
        await navigate(session.frame, route);
        await submit(session, route);
        await session.frame.locator(route === "generate" ? '#canvas-area img[alt="生成结果预览"]' : "#qd-image-open img").waitFor({ timeout: 16000 });
        const snapshot = await audit(session.frame);
        assertPage(snapshot, { reduced: true });
        await shot(session, `${route}-reduced-success`);
        results.push({ route, masks: snapshot.masks, images: snapshot.images.length });
      }
      return results;
    } finally { await close(session); }
  });
  await check("queued waiting frames pause when hidden and stop with reduced motion", async () => {
    const session = await open({ scenario: "queued" });
    try {
      await motion(session.frame, "full");
      await captureNext(session.frame, ".gen-wait-art");
      await submit(session);
      await session.frame.locator(".gen-wait").waitFor();
      await frames(session, "waiting", [250, 750, 1250]);
      await session.frame.evaluate(() => globalThis.WineFoxLineArt.replay(document.querySelector(".gen-wait-art")));
      await session.frame.waitForFunction(() => document.getAnimations().some((animation) =>
        animation.effect?.getTiming().iterations === Infinity && animation.playState === "running"));
      await session.frame.evaluate(() => {
        Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await settle(session.frame, 50);
      const hidden = (await audit(session.frame)).animations.filter((animation) => animation.iterations === "Infinity");
      assert.ok(hidden.length && hidden.every((animation) => animation.state === "paused"), JSON.stringify(hidden));
      await session.frame.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event("visibilitychange")); });
      await session.frame.waitForFunction(() => document.getAnimations().some((animation) =>
        animation.effect?.getTiming().iterations === Infinity && animation.playState === "running"));
      await shot(session, "scenario-queued");
      await motion(session.frame, "reduce");
      await settle(session.frame, 50);
      assertPage(await audit(session.frame), { reduced: true });
      return { syntheticVisibilityEvent: true, hidden };
    } finally { await close(session); }
  });
  await check("failure preserves original sampler explanation beside its cross", async () => {
    const session = await open({ scenario: "fail" });
    try {
      await submit(session);
      const failure = session.frame.locator(".canvas-failure");
      await failure.waitFor({ timeout: 15000 });
      const text = await failure.innerText();
      assert.ok(text.includes("模拟失败：采样器在 40% 处报错（mock scenario=fail）"), text);
      assert.ok(await failure.locator('[data-line-art="cross"] svg').count());
      await shot(session, "scenario-fail");
      assertPage(await audit(session.frame));
      return { originalErrorRetained: true };
    } finally { await close(session); }
  });
  await check("offline diagnostics remain readable with original error detail", async () => {
    const session = await open({ scenario: "offline" });
    try {
      await navigate(session.frame, "diagnostics");
      const text = await session.frame.locator("#view-root").innerText();
      assert.ok(/失败|无法|不可|离线/.test(text), text);
      await shot(session, "scenario-offline");
      assertPage(await audit(session.frame));
      return { visibleError: text.slice(0, 400) };
    } finally { await close(session); }
  });
  await check("reveal cleanup responds to live reduce and hidden changes", async () => {
    const session = await open();
    try {
      const result = await session.frame.evaluate(async () => {
        const { revealResult } = await import("./js/paper-art.js");
        const image = new Image();
        image.src = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='8' height='8'%3E%3Crect width='8' height='8' fill='green'/%3E%3C/svg%3E";
        await image.decode();
        const host = document.createElement("div");
        host.style.cssText = "position:relative;width:8px;height:8px";
        host.append(image); document.querySelector("#view-root").append(host);
        document.documentElement.dataset.motion = "full";
        revealResult(image, host);
        const beforeReduce = host.querySelectorAll(".wf-result-mask").length;
        document.documentElement.dataset.motion = "reduce";
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const afterReduce = host.querySelectorAll(".wf-result-mask").length;
        document.documentElement.dataset.motion = "full";
        revealResult(image, host);
        const beforeHide = host.querySelectorAll(".wf-result-mask").length;
        Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
        document.dispatchEvent(new Event("visibilitychange"));
        const afterHide = host.querySelectorAll(".wf-result-mask").length;
        delete document.hidden; document.dispatchEvent(new Event("visibilitychange"));
        host.remove();
        return { beforeReduce, afterReduce, beforeHide, afterHide };
      });
      assert.deepEqual(result, { beforeReduce: 1, afterReduce: 0, beforeHide: 1, afterHide: 0 });
      return result;
    } finally { await close(session); }
  });
  await check("LoRA shared thumbnail keeps its flight and returns immediately after reduce", async () => {
    const session = await open();
    try {
      await motion(session.frame, "full");
      await navigate(session.frame, "lora");
      await session.frame.locator('[data-lora-tab="discover"]').click();
      await session.frame.locator("#lora-online-query").fill("Verina");
      await session.frame.locator("#lora-online-query").press("Enter");
      await session.frame.waitForFunction(() => document.querySelector(".lora-market-thumb")?.classList.contains("is-loaded"));
      const card = session.frame.locator("[data-lora-detail]").first();
      await captureNext(session.frame, ".lora-detail-flight");
      await card.click();
      const details = await frames(session, "lora", [0, 280, 559]);
      await session.frame.waitForFunction(() => document.querySelector(".lora-detail-preview")?.classList.contains("is-shared-complete"));
      assertPage(await audit(session.frame));
      await motion(session.frame, "reduce");
      await session.frame.locator("[data-lora-detail-close]").click();
      assert.equal(await session.frame.locator(".lora-detail-flight").count(), 0);
      await session.frame.locator(".lora-detail-overlay").waitFor({ state: "detached" });
      assertPage(await audit(session.frame), { reduced: true });
      return { details, returnFlightInReduce: false };
    } finally { await close(session); }
  });
  await check("characters about and environment sections retain their content", async () => {
    const session = await open();
    try {
      await navigate(session.frame, "lora");
      await session.frame.locator('[data-lora-tab="characters"]').click();
      await session.frame.locator(".character-library-item").first().waitFor();
      await settle(session.frame, 600);
      await shot(session, "characters");
      assertPage(await audit(session.frame));
      await navigate(session.frame, "settings");
      await session.frame.locator('[data-sec="about"]').click();
      await session.frame.locator("#up-status a").waitFor();
      assert.ok((await session.frame.locator("#up-status").innerText()).includes("T11 mock update download failure"));
      assert.match(await session.frame.locator("#up-status a").getAttribute("href"), /^https:\/\/github\.com\/.+\/releases/);
      await shot(session, "settings-about-failed-update");
      assertPage(await audit(session.frame));
      await session.frame.evaluate(async () => {
        const { api } = await import("./js/api.js");
        api.setupSummary = async () => ({
          state_code: "ready", root: { name: "ComfyUI", display: "ComfyUI test fixture" },
          nodes: [{ name: "Sampler", present: true }], models: [{ name: "Mock model", present: true }],
          bridge: { installed: true, version: "test" }, python: { found: true, executable: "python" },
          disk: { available: true, free_gb: 64, total_bytes: 128 * 1024 ** 3 }, manual: [],
        });
        api.setupCapabilities = async () => ({ profiles: [], mirrors: [] });
        api.setupListJobs = async () => ({ items: [] });
        api.setupMirrorPreference = async () => ({ preferred_host: "" });
      });
      await navigate(session.frame, "models");
      await session.frame.getByRole("tab", { name: "环境配置", exact: true }).click();
      await session.frame.locator("#setup-status").waitFor();
      await shot(session, "environment-ready");
      assertPage(await audit(session.frame));
      return { characters: true, manualDownloadLinkVisible: true, environmentReadOnlyFixture: true };
    } finally { await close(session); }
  });
  await check("wizard completes all eight mock steps with connected decorative circles", async () => {
    const session = await open();
    try {
      await motion(session.frame, "full");
      await session.frame.evaluate(async () => {
        const { Wizard } = await import("./js/views/wizard.js");
        document.querySelector("#app-root").hidden = true;
        window.__t11Wizard = new Wizard(() => { document.querySelector("#app-root").hidden = false; });
        window.__t11Wizard.start();
      });
      const steps = ["welcome", "comfyui", "auth", "probe", "assets", "family", "migrate", "finish"];
      for (const [index, step] of steps.entries()) {
        await session.frame.locator(`.wizard-page-${step}`).waitFor();
        if (step === "probe") await session.frame.locator(".wizard-foot .btn-primary").waitFor({ state: "visible" });
        await settle(session.frame, step === "probe" ? 900 : 400);
        assert.equal(await session.frame.locator(".wizard-step-ring svg").count(), 8);
        assertPage(await audit(session.frame));
        await shot(session, `wizard-${index + 1}-${step}`);
        if (step === "welcome") await captureNext(session.frame, ".wizard-page-comfyui");
        await session.frame.locator(".wizard-foot .btn-primary").click();
        if (step === "welcome") await frames(session, "wizard", [0, 160, 319]);
      }
      assert.equal(await session.frame.locator("#wizard-root").isVisible(), false);
      return { steps, savedOnlyToMock: true };
    } finally { await close(session); }
  });
  await check("browser diagnostics and local-only requests", async () => {
    assert.deepEqual(report.consoleErrors, [], "console errors");
    assert.deepEqual(report.pageErrors, [], "page errors");
    assert.deepEqual(report.remoteRequests, [], "outbound requests");
    assert.deepEqual(report.failedRequests.filter((item) => item.error !== "net::ERR_ABORTED"), [], "failed local assets");
    return { consoleErrors: 0, pageErrors: 0, externalRequests: 0 };
  });
} finally {
  for (const context of sessions) await context.close();
  await browser?.close();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  report.passed = report.checks.filter((item) => item.passed).length;
  report.failed = report.checks.filter((item) => !item.passed).length;
  await writeFile(path.join(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  console.log(`T11 browser: ${report.passed}/${report.checks.length}; screenshots=${report.screenshots.length}; output=${output}`);
  if (report.failed) process.exitCode = 1;
}
