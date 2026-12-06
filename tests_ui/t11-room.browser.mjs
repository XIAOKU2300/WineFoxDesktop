import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const { chromium } = process.env.WINEFOX_PLAYWRIGHT_ROOT
  ? require(process.env.WINEFOX_PLAYWRIGHT_ROOT) : require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const roomRoot = path.join(root, "desktop_room/room_ui");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const output = path.resolve(root, "../任务书/报告/T11_截图", `room-${stamp}`);
const report = {
  capturedAt: new Date().toISOString(),
  checks: [], screenshots: [], pageErrors: [], remoteRequests: [], mediaSamples: [],
  notes: [
    "The unchanged room application runs against a local fixture HTTP service and a fixture WebSocket.",
    "No live room, ComfyUI service or user credentials are used. Request bodies are never logged.",
    "Hidden-page checks override document.hidden and dispatch visibilitychange.",
    "125% and 200% layout checks use 1024x576 and 640x360 CSS viewports, respectively.",
    "Accessibility media samples record resolved tokens, keyboard focus and sRGB contrast over each ancestor background.",
  ],
};
await mkdir(output, { recursive: true });
const execute = promisify(execFile);
const baselineHtml = (await execute("git", ["show", "cee7e93:desktop_room/room_ui/index.html"], { cwd: root })).stdout;
const currentHtml = await readFile(path.join(roomRoot, "index.html"), "utf8");
const ids = (source) => [...source.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
assert.deepEqual(ids(currentHtml), ids(baselineHtml), "all original room IDs remain in order");
const baselineApp = (await execute("git", ["show", "cee7e93:desktop_room/room_ui/app.js"], { cwd: root })).stdout;
assert.equal((await readFile(path.join(roomRoot, "app.js"), "utf8")).replace(/\r\n/g, "\n"),
  baselineApp.replace(/\r\n/g, "\n"), "room request and event logic remains unchanged");
report.checks.push({ name: "original selectors and app.js remain unchanged", passed: true, ids: ids(currentHtml).length });

let fixture = {};
const member = { id: "guest-1", displayName: "测试访客", role: "guest" };
const room = { id: "test-room", name: "WineFox 测试画室", state: "online", ownerName: "测试房主" };
const messages = [
  { id: 1, type: "text", senderId: "host-1", text: "欢迎来到画室。", createdAt: "2026-12-06T07:00:00Z" },
  { id: 2, type: "text", senderId: "guest-1", text: "一起试试新的纸张与线条。", createdAt: "2026-12-06T07:01:00Z" },
];
function json(response, payload, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(payload));
}
async function body(request) {
  let value = "";
  for await (const chunk of request) value += chunk;
  return value ? JSON.parse(value) : {};
}
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/favicon.ico") { response.writeHead(204); response.end(); return; }
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(currentHtml);
      return;
    }
    if (url.pathname.startsWith("/assets/")) {
      const filename = path.resolve(roomRoot, url.pathname.slice("/assets/".length));
      if (!filename.startsWith(roomRoot + path.sep)) { response.writeHead(403); response.end(); return; }
      const type = filename.endsWith(".js") ? "text/javascript" : "text/css";
      response.writeHead(200, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store" });
      response.end(await readFile(filename));
      return;
    }
    if (url.pathname.startsWith("/room/v1/attachments/")) {
      response.writeHead(200, { "Content-Type": "image/png" });
      response.end(await readFile(path.join(root, "desktop_ui/assets/app-logo.png")));
      return;
    }
    if (url.pathname === "/room/v1/info") return json(response, { room });
    if (url.pathname === "/room/v1/session") return json(response,
      fixture.joined ? { member, room } : { errorCode: "AUTH_REQUIRED" }, fixture.joined ? 200 : 401);
    if (url.pathname === "/room/v1/join") {
      const payload = await body(request);
      assert.equal(payload.name, member.displayName);
      assert.ok(typeof payload.password === "string" && payload.password.length > 0);
      fixture.joinCalls++;
      if (fixture.rejectJoin) { fixture.rejectJoin = false; return json(response, { errorCode: "WRONG_PASSWORD" }, 403); }
      fixture.joined = true;
      return json(response, { member, room });
    }
    if (url.pathname === "/room/v1/catalog") return json(response, {
      settings: {}, capabilities: ["txt2img", "img2img", "uploads", "promptEnhancement"],
      families: [{ id: "anima", label: "Anima" }],
      workflows: [{ id: "test-workflow", label: "测试工作流", family: "anima", mode: "any" }],
      loras: [],
    });
    if (url.pathname === "/room/v1/messages" && request.method === "GET") return json(response, { messages });
    if (url.pathname === "/room/v1/messages" && request.method === "POST") {
      const payload = await body(request);
      fixture.chatText = payload.text;
      return json(response, { message: { id: 3, type: "text", senderId: member.id, text: payload.text, createdAt: "2026-12-06T07:02:00Z" } });
    }
    if (url.pathname === "/room/v1/generations") {
      const payload = await body(request);
      fixture.submissions.push({ mode: payload.request.mode, prompt: payload.request.prompt, workflow: payload.request.workflow });
      return json(response, { created: true, job: { id: `job-${fixture.submissions.length}`, memberId: member.id, state: "queued", queuePosition: 1 } });
    }
    response.writeHead(404); response.end("No fixture route");
  } catch {
    response.writeHead(500); response.end("Fixture request failed");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
async function check(name, action) {
  try {
    const result = await action();
    report.checks.push({ name, passed: true, result });
    console.log(`PASS ${name}`);
  } catch (error) {
    report.checks.push({ name, passed: false, error: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
async function screenshot(page, name) {
  const filename = `${name}.png`;
  await page.screenshot({ path: path.join(output, filename), animations: "disabled" });
  report.screenshots.push(filename);
}
async function noOverflow(page) {
  const state = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const overflow = [...document.querySelectorAll(".input, .btn, .pane-head, .gen-actions, .canvas-area, .join-card")]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" &&
          (rect.right > width + 1 || rect.left < -1);
      }).map((element) => element.id || element.className);
    return { width, scrollWidth: document.documentElement.scrollWidth, overflow };
  });
  assert.ok(state.scrollWidth <= state.width + 1, JSON.stringify(state));
  assert.deepEqual(state.overflow, []);
  return state;
}
async function open(theme, options = {}) {
  fixture = { joined: false, joinCalls: 0, rejectJoin: true, submissions: [], chatText: "" };
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 }, locale: "zh-CN",
    colorScheme: options.colorScheme || "dark", reducedMotion: options.reducedMotion || "no-preference",
  });
  await context.route("**/*", async (route) => {
    if (/^https?:/.test(route.request().url()) && !route.request().url().startsWith(origin + "/")) {
      report.remoteRequests.push(route.request().url());
      await route.abort();
    } else await route.continue();
  });
  await context.addInitScript(({ theme, motion, cores, memory, snapshot }) => {
    if (theme) localStorage.setItem("wfx-theme", theme);
    if (motion != null) localStorage.setItem("wfx-reduced-motion", motion);
    Object.defineProperty(navigator, "hardwareConcurrency", { configurable: true, value: cores });
    Object.defineProperty(navigator, "deviceMemory", { configurable: true, value: memory });
    class RoomSocket {
      static OPEN = 1;
      constructor() {
        this.readyState = 1;
        window.__roomTestSocket = this;
        setTimeout(() => { this.onopen?.(); this.emit("room.snapshot", snapshot); }, 30);
      }
      send() {}
      close() { this.readyState = 3; }
      emit(event, data) { this.onmessage?.({ data: JSON.stringify({ event, data }) }); }
    }
    window.WebSocket = RoomSocket;
  }, {
    theme, motion: Object.hasOwn(options, "motion") ? options.motion : "0",
    cores: options.cores ?? 8, memory: options.memory ?? 8,
    snapshot: { room, members: [{ id: "host-1", displayName: "测试房主", role: "owner" }, member], messages,
      capabilities: ["txt2img", "img2img", "uploads", "promptEnhancement"], settings: {} },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  await page.goto(origin);
  await page.locator("#screen-join").waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelectorAll(".room-line-art").length >= 5);
  return { context, page };
}
async function join(page) {
  await page.locator("#join-name").fill(member.displayName);
  await page.locator("#join-password").fill("fixture-value");
  await page.locator("#join-submit").click();
  await page.getByText("密码错误", { exact: true }).waitFor();
  await page.locator("#join-submit").click();
  await page.locator("#screen-workspace").waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelector("#g-family").options.length > 0);
  assert.equal(fixture.joinCalls, 2);
}
async function emit(page, event, data) {
  await page.evaluate(({ event, data }) => window.__roomTestSocket.emit(event, data), { event, data });
}
function rgba(value) {
  if (value === "transparent") return [0, 0, 0, 0];
  const rgb = value.match(/^rgba?\(([^)]+)\)$/);
  if (rgb) {
    const values = rgb[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    return [values[0], values[1], values[2], values[3] ?? 1];
  }
  const srgb = value.match(/^color\(srgb\s+([^)]+)\)$/);
  assert.ok(srgb, `unsupported computed color: ${value}`);
  const values = srgb[1].split(/[\s/]+/).filter(Boolean).map(Number);
  return [values[0] * 255, values[1] * 255, values[2] * 255, values[3] ?? 1];
}
function over(foreground, background) {
  return foreground.slice(0, 3).map((value, index) =>
    value * foreground[3] + background[index] * (1 - foreground[3]));
}
function contrast(first, second) {
  const luminance = (color) => color.map((value) => {
    const channel = value / 255;
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
  const values = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (values[0] + .05) / (values[1] + .05);
}
async function mediaFocus(page, name, selector) {
  await page.keyboard.press("Tab");
  let reached = false;
  for (let index = 0; index < 80; index++) {
    reached = await page.locator(selector).evaluate((element) =>
      document.activeElement === element && element.matches(":focus-visible"));
    if (reached) break;
    await page.keyboard.press("Tab");
  }
  assert.ok(reached, `${name}: keyboard can reach ${selector}`);
  const state = await page.locator(selector).evaluate((element) => {
    const rootStyle = getComputedStyle(document.documentElement);
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    const backgrounds = [];
    for (let node = element.parentElement; node; node = node.parentElement) {
      backgrounds.unshift(getComputedStyle(node).backgroundColor);
    }
    return {
      theme: document.documentElement.dataset.theme || "system",
      scheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
      more: matchMedia("(prefers-contrast: more)").matches,
      forced: matchMedia("(forced-colors: active)").matches,
      tokens: Object.fromEntries(["paper", "paper-2", "paper-edge", "glass-border", "ink", "ink-soft",
        "pen-rose", "paper-grain", "paper-grain-opacity"].map((name) =>
        [name, rootStyle.getPropertyValue(`--${name}`).trim()])),
      focus: {
        id: element.id, visible: element.matches(":focus-visible"),
        outlineStyle: style.outlineStyle, outlineWidth: Number.parseFloat(style.outlineWidth),
        outlineColor: style.outlineColor, foreground: style.color, background: style.backgroundColor,
        backgrounds, fullyVisible: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
      },
      topbarBlur: getComputedStyle(document.querySelector(".topbar")).backdropFilter,
    };
  });
  const outside = state.focus.backgrounds.reduce((background, color) => over(rgba(color), background), [255, 255, 255]);
  const inside = over(rgba(state.focus.background), outside);
  state.focus.textContrast = contrast(over(rgba(state.focus.foreground), inside), inside);
  state.focus.outlineContrast = contrast(over(rgba(state.focus.outlineColor), outside), outside);
  report.mediaSamples.push({ name, ...state });
  await screenshot(page, name);
  assert.ok(state.focus.visible && state.focus.fullyVisible && state.focus.outlineWidth >= 1 &&
    !["none", "hidden"].includes(state.focus.outlineStyle), `${name}: visible keyboard focus`);
  assert.ok(state.focus.textContrast >= 4.5, `${name}: text contrast ${state.focus.textContrast.toFixed(3)}`);
  assert.ok(state.focus.outlineContrast >= 3, `${name}: focus contrast ${state.focus.outlineContrast.toFixed(3)}`);
  assert.equal(state.tokens["paper-grain"], "none");
  assert.equal(Number(state.tokens["paper-grain-opacity"]), 0);
  if (state.more) {
    assert.equal(state.tokens["paper-edge"], state.tokens.ink, "high contrast paper edges follow ink");
    assert.equal(state.tokens["glass-border"], state.tokens.ink, "high contrast glass edges follow ink");
  }
  if (state.forced) {
    assert.equal(state.tokens.paper, "Canvas");
    assert.equal(state.tokens["paper-2"], "Canvas");
    assert.equal(state.tokens["paper-edge"], "CanvasText");
    assert.equal(state.tokens.ink, "CanvasText");
    assert.equal(state.tokens["ink-soft"], "CanvasText");
    assert.equal(state.tokens["pen-rose"], "Highlight");
    assert.equal(state.topbarBlur, "none");
  }
  await noOverflow(page);
  return state;
}
try {
  browser = await chromium.launch({ channel: process.env.WINEFOX_BROWSER_CHANNEL || "chrome", headless: true });
  report.browser = browser.version();
  const paperColors = { light: "rgb(248, 247, 243)", dark: "rgb(34, 37, 35)", pink: "rgb(255, 241, 245)" };
  for (const theme of ["light", "dark", "pink"]) {
    await check(`${theme}: join, workspace, queued, result, failure and closed`, async () => {
      const { context, page } = await open(theme);
      try {
        await page.waitForTimeout(700);
        assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), paperColors[theme]);
        assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), "solid");
        const artwork = await page.evaluate(() => [...document.querySelectorAll(".room-line-art")].map((svg) => ({
          hidden: svg.getAttribute("aria-hidden"), focusable: svg.getAttribute("focusable"),
          paths: [...svg.querySelectorAll("path")].map((path) => path.getAttribute("pathLength")),
        })));
        assert.ok(artwork.every((art) => art.hidden === "true" && art.focusable === "false" && art.paths.every((length) => length === "1")));
        assert.match(await page.evaluate(() => getComputedStyle(document.body, "::before").backgroundImage), /data:image\/svg\+xml/);
        await noOverflow(page);
        await screenshot(page, `${theme}-join-1280`);
        await join(page);
        await page.locator("#chat-input").fill("纸面聊天测试");
        await page.locator("#chat-send").click();
        await page.locator("#ws-messages").getByText("纸面聊天测试", { exact: true }).waitFor();
        assert.equal(fixture.chatText, "纸面聊天测试");
        await noOverflow(page);
        await screenshot(page, `${theme}-workspace-1280`);
        await page.locator("#g-prompt").fill("Test paper composition");
        await page.locator("#g-submit").click();
        await page.locator("#g-progress").waitFor({ state: "visible" });
        assert.deepEqual(fixture.submissions[0], { mode: "txt2img", prompt: "Test paper composition", workflow: "test-workflow" });
        await screenshot(page, `${theme}-queued-1280`);
        const hidden = await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
          document.dispatchEvent(new Event("visibilitychange"));
          return { hidden: document.documentElement.dataset.pageHidden, running: document.getAnimations().filter((animation) => animation.playState === "running").length };
        });
        assert.deepEqual(hidden, { hidden: "true", running: 0 });
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
          document.dispatchEvent(new Event("visibilitychange"));
          document.documentElement.dataset.motion = "reduce";
        });
        const reduced = await page.evaluate(() => ({
          running: document.getAnimations().filter((animation) => animation.playState === "running").length,
          blur: getComputedStyle(document.querySelector(".topbar")).backdropFilter,
          grain: getComputedStyle(document.body, "::before").backgroundImage !== "none",
        }));
        assert.deepEqual(reduced, { running: 0, blur: "none", grain: true });
        await screenshot(page, `${theme}-reduced-1280`);
        await emit(page, "job.completed", { job: { id: "job-1", memberId: member.id, state: "completed" } });
        await emit(page, "message.created", { id: 4, senderId: member.id, type: "generation_result",
          generationJobId: "job-1", attachments: [{ url: "/room/v1/attachments/1", thumbUrl: "/room/v1/attachments/1/thumb" }] });
        await page.waitForFunction(() => document.querySelector(".canvas-img")?.naturalWidth > 0);
        assert.equal(await page.locator("#g-save").isVisible(), true);
        await screenshot(page, `${theme}-result-1280`);
        await page.locator("#g-submit").click();
        await page.locator("#g-progress").waitFor({ state: "visible" });
        await emit(page, "job.failed", { job: { id: "job-2", memberId: member.id, state: "failed" }, error: "测试任务失败：节点不可用" });
        await page.getByText("测试任务失败：节点不可用", { exact: true }).waitFor();
        await screenshot(page, `${theme}-failed-1280`);
        for (const [scale, width, height] of [["125", 1024, 576], ["200", 640, 360], ["mobile", 360, 640]]) {
          await page.setViewportSize({ width, height });
          if (width <= 860) {
            for (const pane of ["pane-chat", "pane-canvas", "pane-params"]) {
              await page.locator(`[data-pane="${pane}"]`).click();
              await noOverflow(page);
            }
            await page.locator('[data-pane="pane-canvas"]').click();
          } else await noOverflow(page);
          await screenshot(page, `${theme}-${scale}`);
        }
        await page.setViewportSize({ width: 1280, height: 720 });
        await emit(page, "room.closing", { reason: "host-closed" });
        await page.locator("#screen-closed").waitFor({ state: "visible" });
        assert.equal(await page.locator("#closed-reason").textContent(), "房主已关闭房间。");
        await screenshot(page, `${theme}-closed-1280`);
        return { artwork: artwork.length, hidden, reduced, joinRequests: fixture.joinCalls, submissions: fixture.submissions.length };
      } finally { await context.close(); }
    });
  }
  await check("system dark and reduced-motion preferences work without cached overrides", async () => {
    const { context, page } = await open(null, { motion: null, colorScheme: "dark", reducedMotion: "reduce" });
    try {
      assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), paperColors.dark);
      assert.equal(await page.evaluate(() => document.getAnimations().filter((animation) => animation.playState === "running").length), 0);
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".topbar")).backdropFilter), "none");
      return { paper: paperColors.dark, running: 0 };
    } finally { await context.close(); }
  });
  await check("adaptive motion follows media changes and explicit full-motion storage overrides", async () => {
    const { context, page } = await open("light", { motion: "1" });
    try {
      assert.equal(await page.evaluate(() => document.documentElement.dataset.motion), undefined);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.waitForFunction(() => document.documentElement.dataset.motion === "reduce");
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".topbar")).backdropFilter), "none");
      assert.equal(await page.evaluate(() => document.getAnimations().filter((animation) => animation.playState === "running").length), 0);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.waitForFunction(() => !document.documentElement.dataset.motion);
      await page.evaluate(() => {
        localStorage.setItem("wfx-reduced-motion", "0");
        dispatchEvent(new StorageEvent("storage", { key: "wfx-reduced-motion" }));
      });
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.equal(await page.evaluate(() => document.documentElement.dataset.motion), "full");
      assert.notEqual(await page.evaluate(() => getComputedStyle(document.querySelector(".topbar")).backdropFilter), "none");
      await page.evaluate(() => {
        localStorage.setItem("wfx-reduced-motion", "1");
        dispatchEvent(new StorageEvent("storage", { key: "wfx-reduced-motion" }));
      });
      assert.equal(await page.evaluate(() => document.documentElement.dataset.motion), "reduce");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.waitForFunction(() => !document.documentElement.dataset.motion);
      await page.evaluate(() => {
        localStorage.removeItem("wfx-reduced-motion");
        dispatchEvent(new StorageEvent("storage", { key: "wfx-reduced-motion" }));
      });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.waitForFunction(() => document.documentElement.dataset.motion === "reduce");
      return { mediaChanges: 5, explicitFullOverridesSystem: true, absentPreference: "adaptive" };
    } finally { await context.close(); }
  });
  await check("adaptive motion reduces for low core or memory counts and permits explicit full motion", async () => {
    const cases = [
      { cores: 4, memory: 8, motion: "1" },
      { cores: 8, memory: 4, motion: "1" },
      { cores: 8, memory: 0, motion: "1" },
      { cores: 4, memory: 8, motion: null },
    ];
    for (const device of cases) {
      const { context, page } = await open("light", device);
      try {
        assert.equal(await page.evaluate(() => document.documentElement.dataset.motion), "reduce");
        assert.equal(await page.evaluate(() => document.getAnimations().filter((animation) => animation.playState === "running").length), 0);
        assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".topbar")).backdropFilter), "none");
        await page.evaluate(() => {
          localStorage.setItem("wfx-reduced-motion", "0");
          dispatchEvent(new StorageEvent("storage", { key: "wfx-reduced-motion" }));
        });
        assert.equal(await page.evaluate(() => document.documentElement.dataset.motion), "full");
        assert.notEqual(await page.evaluate(() => getComputedStyle(document.querySelector(".topbar")).backdropFilter), "none");
      } finally { await context.close(); }
    }
    return { devices: cases.length, explicitFullOverridesDevice: true };
  });
  for (const theme of ["dark", "pink", null]) {
    for (const [feature, value, mode] of [
      ["prefers-contrast", "more", "high-contrast"],
      ["forced-colors", "active", "forced-colors"],
    ]) {
      const themeName = theme || "system-dark";
      await check(`${themeName}: ${mode} tokens, keyboard focus and readability`, async () => {
        const { context, page } = await open(theme, { colorScheme: "dark" });
        try {
          const cdp = await context.newCDPSession(page);
          await cdp.send("Emulation.setEmulatedMedia", { features: [
            { name: "prefers-color-scheme", value: "dark" }, { name: feature, value },
          ] });
          await page.waitForFunction(({ feature, value }) => matchMedia(`(${feature}: ${value})`).matches, { feature, value });
          await page.waitForTimeout(700);
          const joinFocus = await mediaFocus(page, `${themeName}-${mode}-join-focus`, "#join-name");
          assert.equal(joinFocus.theme, theme || "system");
          assert.equal(joinFocus.scheme, "dark");
          await join(page);
          const workspaceFocus = await mediaFocus(page, `${themeName}-${mode}-workspace-focus`, "#ws-leave");
          return { joinFocus, workspaceFocus };
        } finally { await context.close(); }
      });
    }
  }
  await check("no page errors or remote dependencies", async () => {
    assert.deepEqual(report.pageErrors, []);
    assert.deepEqual(report.remoteRequests, []);
  });
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  await writeFile(path.join(output, "results.json"), JSON.stringify(report, null, 2), { flag: "wx" });
}
console.log(`ROOM_REPORT=${path.join(output, "results.json")}`);
if (report.checks.some((entry) => !entry.passed)) process.exitCode = 1;
