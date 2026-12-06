import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

const require = createRequire(import.meta.url);
const { chromium } = process.env.WINEFOX_PLAYWRIGHT_ROOT
  ? require(process.env.WINEFOX_PLAYWRIGHT_ROOT) : require("playwright");
const execute = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const output = path.resolve(root, "../任务书/报告/T12_截图", `performance-${stamp}`);
const work = path.resolve(root, "../.work", `t12-performance-${stamp}`);
const filter = process.env.WINEFOX_PERFORMANCE_FILTER || "";
const baselineRef = "2b6045f";
const revisions = ["baseline", "current"];
const routes = ["generate", "quickdraw", "history", "favorites", "models", "lora", "settings", "diagnostics"];
const rounds = 3;
await mkdir(output, { recursive: true });
await mkdir(work, { recursive: true });
const baselineDirectory = path.join(work, "baseline");
await mkdir(baselineDirectory);
const archive = await execute("git", ["archive", "--format=tar", baselineRef, "desktop_ui"], {
  cwd: root, encoding: "buffer", maxBuffer: 64 * 1024 * 1024,
});
const archivePath = path.join(work, "baseline.tar");
await writeFile(archivePath, archive.stdout, { flag: "wx" });
await execute("tar", ["-xf", archivePath, "-C", baselineDirectory], { cwd: root });
const report = {
  capturedAt: new Date().toISOString(), filter,
  baselineCommit: (await execute("git", ["rev-parse", baselineRef], { cwd: root })).stdout.trim(),
  currentCommit: (await execute("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim(),
  workingTree: (await execute("git", ["status", "--short"], { cwd: root })).stdout,
  machine: { platform: os.platform(), architecture: os.arch(), cpu: os.cpus()[0]?.model, logicalProcessors: os.cpus().length },
  startup: { baseline: [], current: [] }, navigation: [], history: [], longTasks: [], waiting: [],
  hidden: [], glass: [], lowPower: [], errors: [], consoleErrors: [], remoteRequests: [], pageErrors: [],
  summary: {}, checks: [], historyDiagnostics: [], waitingDiagnostics: [], executedGroups: [],
  methodology: {
    viewport: "1280x720", deviceScaleFactor: 1, browserChannel: process.env.WINEFOX_BROWSER_CHANNEL || "chrome",
    systemMotion: "no-preference", cacheMotion: "1 (adaptive enabled)",
    fullProfile: { hardwareConcurrency: 8, deviceMemory: 8 },
    lowPowerProfile: { hardwareConcurrency: 4, deviceMemory: 8 },
    startup: "Three interleaved fresh contexts per revision. Ready requires ui-ready, opaque app, visible enabled prompt/submit and center-point hit testing; a fill and trial click verify readiness.",
    navigation: "Three repetitions at native and CDP 4x CPU. Each of eight navigation clicks is sampled for 700ms with requestAnimationFrame timestamps. Report combined and per-route raw intervals and p95.",
    history: "Identical 200 records generated from the same repository mock sample; real Load More control loads all records. Each native/4x stress repetition writes scrollTop over 3000ms across the initial scroll range. Lazy loading can grow the range; finalMaxScrollTop records that growth. Independent CDP tail gestures then reach the actual bottom; tailCompletion is excluded from the three-second intervals and p95.",
    longTasks: "Five real favorite modal open/close cycles and five generation LoRA drawer cycles. PerformanceObserver longtask entries plus compressed CDP timeline traces; any long task requires attribution review.",
    waiting: "Three 10s pairs per revision with an actual GenerateView fixed-running job returned by in-memory API methods. Only .gen-wait-art animation/visibility is disabled for the off half. CDP TaskDuration / Timestamp reports renderer main-thread busy percentage, not OS CPU utilization.",
    hidden: "Synthetic document.hidden=true plus visibilitychange; 40 samples every 250ms over 10s. This validates the application's visibility path, not native window occlusion.",
    isolation: "No external requests; ephemeral loopback static server and browser close in finally. No real API, files, downloads, GPU jobs, or installation actions.",
    statistics: "p95 is nearest-rank over unrounded rAF interval samples; threshold comparison allows only 1e-6ms floating-point tolerance. Startup uses the median of three raw samples.",
  },
};
const mime = new Map([
  [".html", "text/html; charset=utf-8"], [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"], [".svg", "image/svg+xml"], [".png", "image/png"],
  [".webp", "image/webp"], [".jpg", "image/jpeg"], [".woff2", "font/woff2"],
]);
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      const revision = url.searchParams.get("revision") === "baseline" ? "baseline" : "current";
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block;overflow:hidden}</style></head>
<body><script>addEventListener("message",event=>{const m=event.data;if(!m||typeof m!=="object")return;
if(m.type==="winefox-ui-debug")event.source.postMessage({type:"winefox-ui-debug-reply",id:m.id,ok:true,state:{enabled:true}},"*");
if(m.type==="winefox-ui-room")event.source.postMessage({type:"winefox-ui-room-reply",id:m.id,ok:true,state:{state:"stopped",enabled:false}},"*");
});</script><iframe name="workbench" title="WineFox performance fixture" src="/${revision}/index.html?mock=1&amp;scenario=success"></iframe></body></html>`);
      return;
    }
    const [, revision, ...parts] = decodeURIComponent(url.pathname).split("/");
    const directory = revision === "baseline" ? path.join(baselineDirectory, "desktop_ui")
      : revision === "current" ? path.join(root, "desktop_ui") : null;
    const filename = directory && path.resolve(directory, ...parts);
    if (!filename || !filename.startsWith(`${directory}${path.sep}`)) {
      response.writeHead(403); response.end(); return;
    }
    if (!(await stat(filename)).isFile()) throw Object.assign(new Error("not file"), { code: "ENOENT" });
    response.writeHead(200, { "Content-Type": mime.get(path.extname(filename)) || "application/octet-stream", "Cache-Control": "no-store" });
    response.end(await readFile(filename));
  } catch (error) {
    response.writeHead(error.code === "ENOENT" ? 404 : 500);
    response.end(error.code === "ENOENT" ? "Not found" : "Local test server error");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
const sessions = new Set();
const selected = (name) => !filter || filter.split(",").some((part) => name.includes(part.trim()));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const percentile = (values, proportion = .95) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * proportion) - 1];
const order = (round) => round % 2 ? ["current", "baseline"] : ["baseline", "current"];
function gate(name, passed, details) {
  report.checks.push({ name, passed, details });
  console.log(`${passed ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(details)}`);
}
async function run(name, action) {
  if (!selected(name)) return;
  report.executedGroups.push(name);
  try { await action(); }
  catch (error) {
    report.errors.push({ name, error: error.stack || error.message });
    console.log(`ERROR ${name}: ${error.message}`);
  }
}
async function open(revision, { cores = 8 } = {}) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1,
    reducedMotion: "no-preference", locale: "zh-CN",
  });
  sessions.add(context);
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (/^https?:/.test(url) && !url.startsWith(`${origin}/`)) {
      report.remoteRequests.push(url); await route.abort();
    } else await route.continue();
  });
  await context.addInitScript(({ cores }) => {
    Object.defineProperty(navigator, "hardwareConcurrency", { configurable: true, get: () => cores });
    Object.defineProperty(navigator, "deviceMemory", { configurable: true, get: () => 8 });
    localStorage.setItem("wfx-theme", "light");
    localStorage.setItem("wfx-reduced-motion", "1");
    let seed = 29122026;
    Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    if (!location.pathname.endsWith("/index.html")) return;
    const visible = (element) => {
      if (!element || element.disabled) return false;
      const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const hit = (element) => {
      const rect = element.getBoundingClientRect();
      const actual = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return actual === element || element.contains(actual);
    };
    const probe = () => {
      const app = document.querySelector("#app-root"), prompt = document.querySelector("#g-prompt"), submit = document.querySelector("#g-submit");
      if (document.body?.classList.contains("ui-ready") && visible(app) && Number(getComputedStyle(app).opacity) >= .99
        && visible(prompt) && visible(submit) && hit(prompt) && hit(submit)) {
        window.__t12ReadyMs = performance.now(); return;
      }
      requestAnimationFrame(probe);
    };
    requestAnimationFrame(probe);
  }, { cores });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on("console", (entry) => { if (entry.type() === "error") report.consoleErrors.push({ revision, text: entry.text() }); });
  page.on("pageerror", (error) => report.pageErrors.push({ revision, text: error.message }));
  await page.goto(`${origin}/?revision=${revision}`);
  const frame = page.frame({ name: "workbench" });
  await frame.waitForFunction(() => Number.isFinite(window.__t12ReadyMs));
  const readyMs = await frame.evaluate(() => window.__t12ReadyMs);
  const motionState = await frame.evaluate(() => ({
    cache: localStorage.getItem("wfx-reduced-motion"), dataMotion: document.documentElement.getAttribute("data-motion"),
    systemReduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
    effectiveReduced: window.__wfxReducedMotion(), cores: navigator.hardwareConcurrency,
  }));
  await frame.evaluate(() => document.fonts.ready);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  return { revision, context, page, frame, cdp, readyMs, motionState };
}
async function close(session) {
  await session.context.close();
  sessions.delete(session.context);
}
async function seedConsent(frame) {
  await frame.evaluate(async () => {
    const { api } = await import("./js/api.js"), { store } = await import("./js/store.js");
    const { ADULT_CONTENT_VERSION } = await import("./js/adult-consent.js");
    store.set("settings", await api.saveSettings({ consents: { adult_content: ADULT_CONTENT_VERSION } }));
  });
}
async function settle(frame, milliseconds = 600) {
  await frame.evaluate((delay) => new Promise((resolve) => setTimeout(resolve, delay)), milliseconds);
}
async function navigate(frame, route) {
  await frame.locator(`#rail a[href="#/${route}"]`).click();
  await frame.waitForFunction((expected) => {
    const root = document.querySelector("#view-root");
    return document.querySelector("#rail [aria-current='page']")?.getAttribute("href") === `#/${expected}`
      && root && !root.hidden && !root.querySelector(":scope > .wfx-loading");
  }, route);
  await settle(frame);
}
async function frameSample(frame, { route, scroll = false, duration = 700 }) {
  return frame.evaluate(({ route, scroll, duration }) => new Promise((resolve) => {
    const intervals = [], scroller = document.querySelector("#view-root");
    const distance = scroll ? scroller.scrollHeight - scroller.clientHeight : 0;
    if (scroll) scroller.scrollTop = 0;
    let started, previous;
    const step = (timestamp) => {
      if (started === undefined) {
        started = timestamp;
        if (route) document.querySelector(`#rail a[href="#/${route}"]`).click();
      }
      if (previous !== undefined) intervals.push(timestamp - previous);
      previous = timestamp;
      const elapsed = timestamp - started;
      if (scroll) scroller.scrollTop = distance * Math.min(1, elapsed / duration);
      if (elapsed < duration) requestAnimationFrame(step);
      else resolve({
        intervals, duration: elapsed, distance, finalScrollTop: scroller?.scrollTop,
        finalMaxScrollTop: scroller ? scroller.scrollHeight - scroller.clientHeight : null,
      });
    };
    requestAnimationFrame(step);
  }), { route, scroll, duration });
}
async function gestureSample(session) {
  const bounds = await session.frame.locator("#view-root").evaluate((element) => {
    element.scrollTop = 0;
    const rect = element.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, distance: element.scrollHeight - element.clientHeight };
  });
  await session.frame.evaluate(() => new Promise((resolve) => {
    const sample = { intervals: [], started: null, previous: null, stop: false, ended: null };
    window.__t12GestureFrames = sample;
    const tick = (timestamp) => {
      if (sample.started === null) { sample.started = timestamp; resolve(); }
      if (sample.previous !== null) sample.intervals.push(timestamp - sample.previous);
      sample.previous = timestamp;
      if (sample.stop) { sample.ended = timestamp; return; }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
  await session.cdp.send("Input.synthesizeScrollGesture", {
    x: bounds.x, y: bounds.y, yDistance: -bounds.distance, speed: Math.max(1, Math.round(bounds.distance / 3)),
    gestureSourceType: "mouse", preventFling: true, interactionMarkerName: "T12History200",
  });
  await session.frame.evaluate(() => { window.__t12GestureFrames.stop = true; });
  await session.frame.waitForFunction(() => window.__t12GestureFrames.ended !== null);
  const result = await session.frame.evaluate((bounds) => {
    const sample = window.__t12GestureFrames, scroller = document.querySelector("#view-root");
    return {
      intervals: sample.intervals, duration: sample.ended - sample.started, distance: bounds.distance,
      finalScrollTop: scroller.scrollTop, finalMaxScrollTop: scroller.scrollHeight - scroller.clientHeight,
    };
  }, bounds);
  result.completionGestures = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const remaining = await session.frame.locator("#view-root").evaluate((element) =>
      element.scrollHeight - element.clientHeight - element.scrollTop);
    if (remaining <= 1) break;
    await session.cdp.send("Input.synthesizeScrollGesture", {
      x: bounds.x, y: bounds.y, yDistance: -remaining, speed: Math.max(1, Math.round(bounds.distance / 3)),
      gestureSourceType: "mouse", preventFling: true, interactionMarkerName: "T12HistoryTail",
    });
    result.completionGestures.push({ distance: remaining, speed: Math.max(1, Math.round(bounds.distance / 3)) });
  }
  result.completion = await session.frame.locator("#view-root").evaluate((element) => ({
    scrollTop: element.scrollTop, maxScrollTop: element.scrollHeight - element.clientHeight,
  }));
  return result;
}
async function completeHistoryScroll(session, sampledDistance) {
  const started = performance.now();
  const speed = Math.max(1, Math.round(sampledDistance / 3));
  const gestures = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const bounds = await session.frame.locator("#view-root").evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return {
        x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
        remaining: element.scrollHeight - element.clientHeight - element.scrollTop,
      };
    });
    if (bounds.remaining <= 1) break;
    await session.cdp.send("Input.synthesizeScrollGesture", {
      x: bounds.x, y: bounds.y, yDistance: -bounds.remaining, speed,
      gestureSourceType: "mouse", preventFling: true, interactionMarkerName: "T12HistoryStressTail",
    });
    gestures.push({ distance: bounds.remaining, speed });
  }
  const end = await session.frame.locator("#view-root").evaluate((element) => ({
    scrollTop: element.scrollTop, maxScrollTop: element.scrollHeight - element.clientHeight,
  }));
  return {
    excludedFromFrameStatistics: true, gestures, durationMs: performance.now() - started, ...end,
    reachedBottom: Math.abs(end.maxScrollTop - end.scrollTop) <= 1,
  };
}
async function installHistory200(frame) {
  return frame.evaluate(async () => {
    const { api } = await import("./js/api.js"), { store } = await import("./js/store.js");
    const response = await api.history({ limit: 24 });
    const sample = response.items.filter((item) => item.image?.url);
    if (!sample.length) throw new Error("History fixture has no mock images");
    const items = Array.from({ length: 200 }, (_,index) => ({
      ...structuredClone(sample[index % sample.length]),
      id: `t12-history-${index}`, prompt: `T12 shared history fixture ${index + 1}`, favorite: index % 7 === 0,
    }));
    api.history = async (query = {}) => {
      const start = Number(query.cursor || 0), limit = Number(query.limit || 24);
      return { items: items.slice(start, start + limit), total: 200, next_cursor: start + limit < 200 ? start + limit : null };
    };
    store.set("history", null); store.set("historyDirty", true);
    return { count: items.length, sampleImages: sample.length, first: items[0].id, last: items.at(-1).id };
  });
}
async function loadHistory200(frame) {
  await navigate(frame, "history");
  while (await frame.locator("#h-grid .img-cell").count() < 200) {
    const count = await frame.locator("#h-grid .img-cell").count();
    await frame.locator("#h-body .load-more button").click();
    await frame.waitForFunction((previous) => document.querySelectorAll("#h-grid .img-cell").length > previous, count);
  }
  await frame.evaluate(() => { document.querySelector("#view-root").scrollTop = 0; });
  await settle(frame, 800);
  assert.equal(await frame.locator("#h-grid .img-cell").count(), 200);
}
async function surfaceSnapshot(frame) {
  return frame.evaluate(() => {
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) return false;
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      }
      return true;
    };
    const blur = [];
    for (const element of document.querySelectorAll("*")) {
      if (!visible(element)) continue;
      for (const pseudo of [null, "::before", "::after"]) {
        const style = getComputedStyle(element, pseudo);
        if (pseudo && (style.content === "none" || style.display === "none")) continue;
        const filter = style.backdropFilter || style.webkitBackdropFilter;
        if (filter && filter !== "none") blur.push({ id: element.id, tag: element.tagName, className: element.getAttribute("class"), pseudo, filter });
      }
    }
    const grain = getComputedStyle(document.body, "::before");
    return {
      blur, running: document.getAnimations().filter((animation) => animation.playState === "running").length,
      dataMotion: document.documentElement.getAttribute("data-motion"), effectiveReduced: window.__wfxReducedMotion(),
      grain: { display: grain.display, image: grain.backgroundImage, opacity: grain.opacity },
      background: getComputedStyle(document.body).backgroundColor,
    };
  });
}
async function startTrace(cdp) {
  await cdp.send("Tracing.start", {
    categories: "devtools.timeline,blink.user_timing,toplevel,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.stack,v8.execute",
    transferMode: "ReturnAsStream",
  });
}
async function stopTrace(cdp, filename) {
  const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.end");
  const { stream } = await done;
  const chunks = [];
  while (true) {
    const part = await cdp.send("IO.read", { handle: stream });
    chunks.push(part.base64Encoded ? Buffer.from(part.data, "base64") : Buffer.from(part.data));
    if (part.eof) break;
  }
  await cdp.send("IO.close", { handle: stream });
  const buffer = Buffer.concat(chunks);
  await writeFile(path.join(output, filename), gzipSync(buffer), { flag: "wx" });
  return JSON.parse(buffer.toString("utf8")).traceEvents || [];
}
function unionDuration(events) {
  const intervals = events.map((event) => [event.ts, event.ts + event.dur]).sort((a, b) => a[0] - b[0]);
  let total = 0, end = -Infinity;
  for (const [start, finish] of intervals) {
    total += Math.max(0, finish - Math.max(start, end));
    end = Math.max(end, finish);
  }
  return total / 1000;
}
function attributeTrace(events) {
  const rendererThreads = new Set(events.filter((event) => event.name === "thread_name" && event.args?.name === "CrRendererMain")
    .map((event) => `${event.pid}:${event.tid}`));
  const names = new Set(["RunTask", "ThreadControllerImpl::RunTask", "ThreadControllerImpl::DoWork"]);
  const styleNames = new Set(["UpdateLayoutTree", "RecalculateStyles", "Layout", "PrePaint", "Paint", "CompositeLayers", "Animation"]);
  const scriptNames = new Set(["FunctionCall", "EvaluateScript", "RunMicrotasks", "V8.Execute"]);
  return events.filter((event) => rendererThreads.has(`${event.pid}:${event.tid}`) && names.has(event.name) && event.dur > 50000).map((task) => {
    const nested = events.filter((event) => event.pid === task.pid && event.tid === task.tid && event.dur > 0
      && event.ts >= task.ts && event.ts + event.dur <= task.ts + task.dur && event !== task);
    const styleMs = unionDuration(nested.filter((event) => styleNames.has(event.name)));
    const scriptMs = unionDuration(nested.filter((event) => scriptNames.has(event.name)));
    return {
      name: task.name, durationMs: task.dur / 1000, styleLayoutPaintMs: styleMs, scriptMs,
      classification: styleMs >= 50 && styleMs >= task.dur / 2000 ? "style-animation-dominant" : "requires-review",
      nestedEvents: nested.filter((event) => event.dur >= 1000).map((event) => ({
        name: event.name, durationMs: event.dur / 1000, url: event.args?.data?.url,
      })).sort((a, b) => b.durationMs - a.durationMs).slice(0, 16),
    };
  });
}
function summarizeTrace(events) {
  const names = ["UpdateLayoutTree", "Layout", "PrePaint", "Paint", "RasterTask", "Animation", "FunctionCall"];
  return names.map((name) => {
    const entries = events.filter((event) => event.name === name && event.dur > 0);
    return {
      name, count: entries.length, totalMs: entries.reduce((sum, event) => sum + event.dur / 1000, 0),
      maxMs: Math.max(0, ...entries.map((event) => event.dur / 1000)),
      largest: [...entries].sort((a, b) => b.dur - a.dur).slice(0, 5).map((event) => ({
        durationMs: event.dur / 1000, args: event.args,
      })),
    };
  });
}
async function waitingFixture(frame) {
  await frame.evaluate(async () => {
    const { api } = await import("./js/api.js");
    const job = { id: "t12-running-fixture", status: "running", progress: .42, created_at: new Date().toISOString(), queue_position: 0, meta: {} };
    api.submitJob = async () => ({ ...job });
    api.job = async () => ({ ...job });
  });
  await frame.locator("#g-prompt").fill("T12 fixed-running local performance fixture");
  await settle(frame, 700);
  await frame.locator("#g-submit").click();
  await frame.locator(".gen-wait-art").waitFor();
  await settle(frame, 800);
}
async function toggleWaiting(frame, enabled) {
  await frame.evaluate((on) => {
    document.querySelector("#t12-waiting-off")?.remove();
    if (!on) {
      const style = document.createElement("style");
      style.id = "t12-waiting-off";
      style.textContent = ".gen-wait-art{visibility:hidden!important}.gen-wait-art,.gen-wait-art *,.gen-wait-art::before,.gen-wait-art::after,.gen-wait-art *::before,.gen-wait-art *::after{animation:none!important;transition:none!important}";
      document.head.append(style);
    }
  }, enabled);
  await settle(frame, 250);
}
async function busySample(cdp) {
  const before = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((metric) => [metric.name, metric.value]));
  await new Promise((resolve) => setTimeout(resolve, 10000));
  const after = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((metric) => [metric.name, metric.value]));
  const delta = {};
  for (const name of ["Timestamp", "TaskDuration", "ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "TaskOtherDuration"]) {
    if (Number.isFinite(before[name]) && Number.isFinite(after[name])) delta[name] = after[name] - before[name];
  }
  return { durationSeconds: delta.Timestamp, mainThreadBusyPercent: 100 * delta.TaskDuration / delta.Timestamp, delta };
}

try {
  browser = await chromium.launch({ channel: process.env.WINEFOX_BROWSER_CHANNEL || "chrome", headless: true });
  report.browser = browser.version();
  await run("startup", async () => {
    for (let round = 0; round < rounds; round++) {
      for (const revision of order(round)) {
        const session = await open(revision);
        try {
          assert.equal(session.motionState.effectiveReduced, false, "normal profile must measure full motion");
          await session.frame.locator("#g-prompt").fill("T12 ready probe");
          await session.frame.locator("#g-submit").click({ trial: true });
          report.startup[revision].push({ round, readyMs: session.readyMs, motion: session.motionState });
          console.log(`SAMPLE startup ${revision} ${round + 1}: ${session.readyMs.toFixed(1)}ms`);
        } finally { await close(session); }
      }
    }
    const baseline = median(report.startup.baseline.map((item) => item.readyMs));
    const current = median(report.startup.current.map((item) => item.readyMs));
    report.summary.startup = { baselineMedianMs: baseline, currentMedianMs: current, ratio: current / baseline, thresholdRatio: 1.1 };
    gate("startup <= baseline 110%", current <= baseline * 1.1, report.summary.startup);
  });
  await run("frames", async () => {
    for (const rate of [1, 4]) {
      for (let round = 0; round < rounds; round++) {
        for (const revision of order(round)) {
          const session = await open(revision);
          try {
            assert.equal(session.motionState.effectiveReduced, false);
            await seedConsent(session.frame);
            await session.cdp.send("Emulation.setCPUThrottlingRate", { rate });
            const samples = [];
            for (const route of [...routes.slice(1), "generate"]) {
              const sample = await frameSample(session.frame, { route });
              samples.push({ route, ...sample, p95Ms: percentile(sample.intervals) });
            }
            const intervals = samples.flatMap((item) => item.intervals);
            report.navigation.push({ revision, rate, round, motion: session.motionState, samples, p95Ms: percentile(intervals) });
            const fixture = await installHistory200(session.frame);
            await loadHistory200(session.frame);
            const sample = await frameSample(session.frame, { scroll: true, duration: 3000 });
            assert.ok(sample.distance > 1000 && Math.abs(sample.finalScrollTop - sample.distance) < 2, "history stress sample reaches its initial scroll range");
            // Tail completion runs after sampling and never contributes frame intervals.
            const tailCompletion = await completeHistoryScroll(session, sample.distance);
            report.history.push({ revision, rate, round, fixture, ...sample, tailCompletion, p95Ms: percentile(sample.intervals) });
            assert.equal(tailCompletion.reachedBottom, true, "independent history tail reaches the actual bottom");
            console.log(`SAMPLE frames ${revision} ${rate}x ${round + 1}: nav=${percentile(intervals).toFixed(3)}ms history=${percentile(sample.intervals).toFixed(3)}ms`);
          } finally { await close(session); }
        }
      }
    }
    for (const [name, records] of [["navigation", report.navigation], ["history", report.history]]) {
      report.summary[name] = [];
      for (const rate of [1, 4]) {
        const result = { rate, thresholdMs: rate === 1 ? 16.7 : 33 };
        for (const revision of revisions) {
          const items = records.filter((item) => item.rate === rate && item.revision === revision);
          const intervals = items.flatMap((item) => name === "navigation" ? item.samples.flatMap((sample) => sample.intervals) : item.intervals);
          result[revision] = { p95Ms: percentile(intervals), maxMs: Math.max(...intervals), count: intervals.length, perRoundP95Ms: items.map((item) => item.p95Ms) };
        }
        report.summary[name].push(result);
        gate(`${name} ${rate}x p95`, result.current.p95Ms <= result.thresholdMs + 1e-6, result);
      }
    }
  });
  await run("longtasks", async () => {
    for (const revision of revisions) {
      const session = await open(revision);
      try {
        await seedConsent(session.frame);
        await navigate(session.frame, "favorites");
        await session.frame.evaluate(() => {
          window.__t12LongTasks = [];
          window.__t12LongTaskObserver = new PerformanceObserver((list) => {
            window.__t12LongTasks.push(...list.getEntries().map((entry) => ({
              startTime: entry.startTime, duration: entry.duration,
              attribution: entry.attribution.map((item) => ({ name: item.name, containerType: item.containerType, containerName: item.containerName })),
            })));
          });
          window.__t12LongTaskObserver.observe({ entryTypes: ["longtask"] });
        });
        await startTrace(session.cdp);
        for (let cycle = 0; cycle < 5; cycle++) {
          await session.frame.locator("#f-add").click();
          await session.frame.locator("#fl-note").waitFor();
          await settle(session.frame, 350);
          await session.frame.locator("#fl-cancel").click();
          await settle(session.frame, 250);
        }
        await navigate(session.frame, "generate");
        for (let cycle = 0; cycle < 5; cycle++) {
          await session.frame.locator("#g-lora-toggle").click();
          await session.frame.locator("#g-lora-drawer").waitFor({ state: "visible" });
          await settle(session.frame, 350);
          await session.frame.locator("#g-lora-toggle").click();
          await settle(session.frame, 250);
        }
        const filename = `${revision}-modal-drawer-trace.json.gz`;
        const trace = await stopTrace(session.cdp, filename);
        const entries = await session.frame.evaluate(() => {
          window.__t12LongTaskObserver.disconnect();
          return window.__t12LongTasks;
        });
        const attribution = attributeTrace(trace);
        report.longTasks.push({ revision, modalCycles: 5, drawerCycles: 5, entries, attribution, trace: filename });
        console.log(`SAMPLE longtasks ${revision}: observer=${entries.length} trace=${attribution.length}`);
      } finally { await close(session); }
    }
    const current = report.longTasks.find((item) => item.revision === "current");
    gate("modal/drawer long-task attribution", current.entries.length === 0 && current.attribution.length === 0, {
      observerCount: current.entries.length, tracedCount: current.attribution.length,
      styleDominant: current.attribution.filter((item) => item.classification === "style-animation-dominant").length,
      requiresManualAttribution: current.entries.length > 0 || current.attribution.length > 0,
    });
  });
  await run("waiting", async () => {
    for (const revision of revisions) {
      const session = await open(revision);
      try {
        assert.equal(session.motionState.effectiveReduced, false);
        await waitingFixture(session.frame);
        for (let round = 0; round < rounds; round++) {
          for (const enabled of round % 2 ? [false, true] : [true, false]) {
            await toggleWaiting(session.frame, enabled);
            const result = await busySample(session.cdp);
            report.waiting.push({ revision, round, enabled, ...result });
            console.log(`SAMPLE waiting ${revision} ${round + 1} ${enabled ? "on" : "off"}: ${result.mainThreadBusyPercent.toFixed(3)}%`);
          }
        }
      } finally { await close(session); }
    }
    report.summary.waiting = revisions.map((revision) => {
      const on = report.waiting.filter((item) => item.revision === revision && item.enabled).map((item) => item.mainThreadBusyPercent);
      const off = report.waiting.filter((item) => item.revision === revision && !item.enabled).map((item) => item.mainThreadBusyPercent);
      return { revision, onMedianPercent: median(on), offMedianPercent: median(off), addedPercentagePoints: median(on) - median(off), on, off };
    });
    console.log(`RESULT waiting: ${JSON.stringify(report.summary.waiting)}`);
  });
  await run("visibility-glass-lowpower", async () => {
    for (const revision of revisions) {
      const session = await open(revision);
      try {
        await seedConsent(session.frame);
        for (const route of routes.concat("lab")) {
          await navigate(session.frame, route);
          report.glass.push({ revision, route, ...await surfaceSnapshot(session.frame) });
        }
        await navigate(session.frame, "generate");
        await waitingFixture(session.frame);
        const before = await surfaceSnapshot(session.frame);
        assert.ok(before.running > 0, "waiting animations run before hiding");
        const samples = await session.frame.evaluate(async () => {
          Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
          document.dispatchEvent(new Event("visibilitychange"));
          const samples = [], started = performance.now();
          for (let index = 0; index < 40; index++) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            samples.push({ elapsedMs: performance.now() - started, running: document.getAnimations().filter((animation) => animation.playState === "running").length });
          }
          delete document.hidden; document.dispatchEvent(new Event("visibilitychange"));
          return samples;
        });
        report.hidden.push({ revision, syntheticEvent: true, beforeRunning: before.running, samples, maxRunning: Math.max(...samples.map((item) => item.running)) });
      } finally { await close(session); }
    }
    const currentGlass = report.glass.filter((item) => item.revision === "current");
    gate("all routes visible blur <= 4", currentGlass.every((item) => item.blur.length <= 4),
      currentGlass.map((item) => ({ route: item.route, count: item.blur.length })));
    const currentHidden = report.hidden.find((item) => item.revision === "current");
    gate("hidden 10s zero running animations", currentHidden.maxRunning === 0,
      { samples: currentHidden.samples.length, elapsedMs: currentHidden.samples.at(-1).elapsedMs, maxRunning: currentHidden.maxRunning, syntheticEvent: true });
    const low = await open("current", { cores: 4 });
    try {
      assert.equal(low.motionState.effectiveReduced, true);
      await seedConsent(low.frame);
      for (const route of routes.concat("lab")) {
        await navigate(low.frame, route);
        report.lowPower.push({ route, ...await surfaceSnapshot(low.frame) });
      }
      await low.page.screenshot().then((buffer) => writeFile(path.join(output, "low-power-paper.png"), buffer, { flag: "wx" }));
      gate("four-core automatic reduced paper UI", report.lowPower.every((item) =>
        item.effectiveReduced && item.running === 0 && item.blur.length === 0 && item.grain.display !== "none" && item.grain.image !== "none"),
      { motion: low.motionState, pages: report.lowPower.map((item) => ({ route: item.route, running: item.running, blur: item.blur.length, grain: item.grain.display })) });
    } finally { await close(low); }
  });
  const historyDiagnostic = ["history-diagnostics", "history-layout", "history-layers"].find((name) => filter.includes(name));
  if (historyDiagnostic) await run(historyDiagnostic, async () => {
    const variants = historyDiagnostic === "history-layers" ? [
      { name: "unchanged", css: "" },
      { name: "grain-compositor-layer", css: "body::before{will-change:transform!important}" },
      { name: "grid-containment", css: "#h-grid{contain:layout paint style!important}" },
      { name: "body-compositor-layer", css: "#h-body{will-change:transform!important}" },
      { name: "view-scroll-hint", css: "#view-root{will-change:scroll-position!important}" },
    ] : historyDiagnostic === "history-layout" ? [
      { name: "unchanged", css: "" },
      { name: "remember-intrinsic-size", css: ".img-cell{contain-intrinsic-size:auto 240px!important}" },
      { name: "visible-content", css: ".img-cell{content-visibility:visible!important}" },
    ] : [
      { name: "unchanged", css: "" },
      { name: "no-card-grain", css: ".history-paper #h-grid.img-grid > .img-cell::before{background-image:none!important}" },
      { name: "no-card-shadow", css: ".history-paper #h-grid.img-grid > .img-cell{box-shadow:none!important}" },
      { name: "paint-containment", css: ".history-paper #h-grid.img-grid > .img-cell{contain:paint!important}" },
    ];
    for (let round = 0; round < rounds; round++) {
      const sequence = round % 2 ? [...variants].reverse() : variants;
      for (const variant of sequence) {
        const session = await open("current");
        try {
          await seedConsent(session.frame);
          await session.cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
          const fixture = await installHistory200(session.frame);
          if (variant.css) await session.frame.addStyleTag({ content: variant.css });
          await loadHistory200(session.frame);
          const sample = await frameSample(session.frame, { scroll: true, duration: 3000 });
          report.historyDiagnostics.push({ round, variant: variant.name, cssOverride: variant.css, fixture, ...sample, p95Ms: percentile(sample.intervals) });
          console.log(`DIAGNOSTIC history ${round + 1} ${variant.name}: p95=${percentile(sample.intervals).toFixed(3)}ms`);
        } finally { await close(session); }
      }
    }
    const session = await open("current");
    try {
      await seedConsent(session.frame);
      await session.cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await installHistory200(session.frame);
      await loadHistory200(session.frame);
      const computed = await session.frame.locator("#h-grid .img-cell").first().evaluate((cell) => {
        const css = getComputedStyle(cell), before = getComputedStyle(cell, "::before");
        return {
          cards: document.querySelectorAll("#h-grid .img-cell").length,
          gridColumns: getComputedStyle(document.querySelector("#h-grid")).columnCount,
          card: { isolation: css.isolation, contentVisibility: css.contentVisibility, contain: css.contain, boxShadow: css.boxShadow },
          pseudo: { image: before.backgroundImage, opacity: before.opacity },
        };
      });
      await startTrace(session.cdp);
      const sample = await frameSample(session.frame, { scroll: true, duration: 3000 });
      const trace = await stopTrace(session.cdp, "history-200-4x-trace.json.gz");
      report.summary.historyTrace = { computed, sample, p95Ms: percentile(sample.intervals), timeline: summarizeTrace(trace), longTasks: attributeTrace(trace) };
      report.summary.historyDiagnostics = variants.map(({ name }) => {
        const items = report.historyDiagnostics.filter((item) => item.variant === name);
        const intervals = items.flatMap((item) => item.intervals);
        return { variant: name, p95Ms: percentile(intervals), perRound: items.map((item) => item.p95Ms), count: intervals.length };
      });
      console.log(`RESULT history diagnostics: ${JSON.stringify(report.summary.historyDiagnostics)}`);
    } finally { await close(session); }
  });
  const waitingDiagnostic = ["waiting-diagnostics", "waiting-steps"].find((name) => filter.includes(name));
  if (waitingDiagnostic) await run(waitingDiagnostic, async () => {
    const variants = waitingDiagnostic === "waiting-steps" ? [
      { name: "unchanged", css: "" },
      { name: "steps36", css: ".gen-wait-art .wf-line-stroke{animation-timing-function:steps(36,end)!important}" },
      { name: "steps48", css: ".gen-wait-art .wf-line-stroke{animation-timing-function:steps(48,end)!important}" },
    ] : [
      { name: "unchanged", css: "" },
      { name: "art-paint-containment", css: ".gen-wait-art{contain:layout style paint!important;overflow:clip!important}" },
      { name: "waiting-paint-containment", css: ".gen-wait{contain:layout style paint!important}" },
      { name: "svg-compositor-layer", css: ".gen-wait-art svg{transform:translateZ(0)!important;will-change:transform}" },
    ];
    const repeat = waitingDiagnostic === "waiting-steps" ? 2 : 1;
    for (let round = 0; round < repeat; round++) {
      for (const variant of round % 2 ? [...variants].reverse() : variants) {
        const session = await open("current");
        try {
          if (variant.css) await session.frame.addStyleTag({ content: variant.css });
          await waitingFixture(session.frame);
          const result = await busySample(session.cdp);
          report.waitingDiagnostics.push({ round, variant: variant.name, cssOverride: variant.css, ...result });
          console.log(`DIAGNOSTIC waiting ${round + 1} ${variant.name}: ${result.mainThreadBusyPercent.toFixed(3)}%`);
        } finally { await close(session); }
      }
    }
    const session = await open("current");
    try {
      await waitingFixture(session.frame);
      await startTrace(session.cdp);
      await settle(session.frame, 2500);
      const trace = await stopTrace(session.cdp, "waiting-2500ms-trace.json.gz");
      report.summary.waitingTrace = { timeline: summarizeTrace(trace), longTasks: attributeTrace(trace) };
    } finally { await close(session); }
  });
  if (filter.includes("history-gesture")) await run(filter.includes("history-gesture-current") ? "history-gesture-current" : "history-gesture", async () => {
    const variants = [
      { revision: "current", name: "original-rAF-stress", gesture: false, dimensions: false },
      { revision: "current", name: "dimensions-rAF-stress", gesture: false, dimensions: true },
      { revision: "baseline", name: "original-native-gesture", gesture: true, dimensions: false },
      { revision: "current", name: "original-native-gesture", gesture: true, dimensions: false },
      { revision: "current", name: "dimensions-native-gesture", gesture: true, dimensions: true },
    ];
    for (const variant of variants) {
      if (filter.includes("history-gesture-current") && (!variant.gesture || variant.revision !== "current")) continue;
      const session = await open(variant.revision);
      try {
        await seedConsent(session.frame);
        await session.cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        const fixture = await installHistory200(session.frame);
        await loadHistory200(session.frame);
        if (variant.dimensions) {
          await session.frame.addStyleTag({ content: ".img-cell{contain-intrinsic-size:auto 240px!important}" });
          await session.frame.evaluate(() => {
            for (const image of document.querySelectorAll("#h-grid img")) {
              image.setAttribute("width", "832"); image.setAttribute("height", "1216");
            }
          });
          await settle(session.frame, 400);
        }
        const sample = variant.gesture ? await gestureSample(session) : await frameSample(session.frame, { scroll: true, duration: 3000 });
        const result = { ...variant, fixture, ...sample, p95Ms: percentile(sample.intervals) };
        report.historyDiagnostics.push(result);
        console.log(`DIAGNOSTIC history gesture ${variant.revision} ${variant.name}: p95=${result.p95Ms.toFixed(3)}ms end=${sample.finalScrollTop}/${sample.finalMaxScrollTop}`);
      } finally { await close(session); }
    }
  });
} finally {
  for (const context of sessions) await context.close();
  await browser?.close();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  gate("local browser diagnostics", !report.consoleErrors.length && !report.pageErrors.length && !report.remoteRequests.length,
    { console: report.consoleErrors.length, page: report.pageErrors.length, external: report.remoteRequests.length });
  if (!report.executedGroups.length) report.errors.push({ name: "scenario selection", error: `No performance group selected by ${JSON.stringify(filter)}` });
  report.passed = report.checks.filter((item) => item.passed).length;
  report.failed = report.checks.filter((item) => !item.passed).length + report.errors.length;
  await writeFile(path.join(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  console.log(`T12 performance: passed=${report.passed} failed=${report.failed}; output=${output}`);
  if (report.failed) process.exitCode = 1;
}
