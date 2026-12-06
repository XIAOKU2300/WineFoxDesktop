import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = process.env.WINEFOX_PLAYWRIGHT_ROOT
  ? require(process.env.WINEFOX_PLAYWRIGHT_ROOT) : require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const output = path.resolve(root, "../任务书/报告/T9_截图", stamp);
const checkFilter = process.env.WINEFOX_BROWSER_CHECK_FILTER || "";
await mkdir(output, { recursive: true });
const report = {
  capturedAt: new Date().toISOString(),
  browser: "",
  entry: "desktop_ui/dev/style_lab.html",
  screenshots: [],
  checks: [],
  matrix: [],
  contrast: [],
  grainContrast: [],
  checkFilter,
  consoleErrors: [],
  pageErrors: [],
  remoteRequests: [],
  notes: ["Visibility checks dispatch synthetic visibilitychange events with a scoped document.hidden override."],
};
const entry = pathToFileURL(path.join(root, report.entry));
const browser = await chromium.launch({ channel: process.env.WINEFOX_BROWSER_CHANNEL || "chrome", headless: true });
report.browser = browser.version();
const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "zh-CN" });
const page = await context.newPage();
page.setDefaultTimeout(8000);
page.on("console", (message) => { if (message.type() === "error") report.consoleErrors.push(message.text()); });
page.on("pageerror", (error) => report.pageErrors.push(error.message));
page.on("request", (request) => {
  if (/^https?:/i.test(request.url())) report.remoteRequests.push(request.url());
});

async function check(name, action) {
  if (checkFilter && !name.includes(checkFilter)) return;
  try {
    const result = await action();
    report.checks.push({ name, passed: true, result });
    console.log(`PASS ${name}`);
  } catch (error) {
    report.checks.push({ name, passed: false, error: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}

async function open(theme = "light", motion = "full") {
  const url = new URL(entry);
  url.searchParams.set("theme", theme);
  if (motion) url.searchParams.set("motion", motion);
  await page.goto(url.href);
  await page.waitForFunction(() => document.documentElement.dataset.labReady === "true");
  await page.evaluate(() => document.fonts.ready);
}

async function saveScreenshot(name, options = {}) {
  const filename = `${name}.png`;
  const bytes = await page.screenshot({ animations: "allow", ...options });
  await writeFile(path.join(output, filename), bytes, { flag: "wx" });
  report.screenshots.push(filename);
  return filename;
}

async function waitingPose(pause) {
  await page.evaluate((paused) => {
    for (const animation of document.getAnimations()) {
      if (!animation.effect?.target?.closest(".wf-line-waiting")) continue;
      if (paused) { animation.pause(); animation.currentTime = 2200; }
      else animation.play();
    }
  }, pause);
}

async function audit() {
  return page.evaluate(() => {
    const rendered = (node) => {
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height) return false;
      for (let el = node; el; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      }
      return true;
    };
    const blur = [];
    const visibleBlur = [];
    for (const element of document.querySelectorAll("*")) {
      if (!rendered(element)) continue;
      for (const pseudo of [null, "::before", "::after"]) {
        const style = getComputedStyle(element, pseudo);
        if (pseudo && (style.content === "none" || style.display === "none")) continue;
        const filter = style.backdropFilter || style.webkitBackdropFilter;
        if (!filter || filter === "none") continue;
        const item = { tag: element.tagName, id: element.id, className: element.getAttribute("class"), pseudo, filter };
        blur.push(item);
        const rect = element.getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth) visibleBlur.push(item);
      }
    }
    const animations = document.getAnimations().map((animation) => ({
      name: animation.animationName || animation.transitionProperty || "web-animation",
      state: animation.playState,
      waiting: Boolean(animation.effect?.target?.closest(".wf-line-waiting")),
      iterations: String(animation.effect?.getTiming().iterations),
      properties: [...new Set(animation.effect?.getKeyframes().flatMap((frame) =>
        Object.keys(frame).filter((key) => !["offset", "easing", "composite", "computedOffset"].includes(key))) || [])],
    }));
    const grain = getComputedStyle(document.body, "::before");
    return {
      theme: document.documentElement.dataset.theme || "light",
      motion: document.documentElement.dataset.motion || "system",
      running: animations.filter((animation) => animation.state === "running").length,
      animations,
      blur,
      visibleBlur,
      images: [...document.images].map((img) => ({ src: img.getAttribute("src"), complete: img.complete, width: img.naturalWidth })),
      overflow: document.documentElement.scrollWidth > innerWidth,
      paperGrain: { display: grain.display, image: grain.backgroundImage, opacity: grain.opacity },
    };
  });
}

const allowedAnimationProperties = new Set(["transform", "opacity", "strokeDashoffset", "clipPath"]);
function assertMotionProperties(snapshot) {
  for (const animation of snapshot.animations) {
    for (const property of animation.properties) {
      assert.ok(allowedAnimationProperties.has(property), `${animation.name} animates ${property}`);
    }
    if (animation.iterations === "Infinity") assert.equal(animation.waiting, true, "loops belong only to waiting state");
  }
}
function assertReduced(snapshot) {
  assert.equal(snapshot.running, 0, "reduced motion has no running animations");
  assert.equal(snapshot.blur.length, 0, "reduced motion has no rendered blur, including pseudo-elements");
  assert.notEqual(snapshot.paperGrain.display, "none", "paper texture remains visible");
  assert.notEqual(snapshot.paperGrain.image, "none", "paper texture is retained");
}

function color(value) {
  const text = value.trim();
  if (/^#[0-9a-f]{6}$/i.test(text)) return [...[1, 3, 5].map((i) => parseInt(text.slice(i, i + 2), 16)), 1];
  const values = text.match(/[\d.]+/g)?.map(Number);
  assert.ok(values?.length >= 3, `unsupported color ${value}`);
  return [...values.slice(0, 3), values[3] ?? 1];
}
function composite(front, back) {
  const alpha = front[3];
  return front.slice(0, 3).map((channel, index) => channel * alpha + back[index] * (1 - alpha));
}
function luminance(rgb) {
  const linear = rgb.slice(0, 3).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}
function contrast(front, back) {
  const first = luminance(front);
  const second = luminance(back);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

try {
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }]) {
    await page.setViewportSize(viewport);
    for (const theme of ["light", "dark", "pink"]) {
      for (const motion of ["full", "reduce"]) {
        const name = `${theme}-${viewport.width}x${viewport.height}-${motion}`;
        await check(`matrix ${name}`, async () => {
          await open(theme, motion);
          const snapshot = await audit();
          report.matrix.push({ viewport, ...snapshot });
          assert.equal(snapshot.overflow, false, "horizontal overflow");
          assert.ok(snapshot.images.every((image) => image.complete && image.width > 0), "all local images render");
          assertMotionProperties(snapshot);
          if (motion === "reduce") assertReduced(snapshot);
          else {
            assert.ok(snapshot.running > 0, "waiting animation is running");
            assert.ok(snapshot.visibleBlur.length <= 4, "visible blur budget");
            assert.equal(snapshot.blur.length, 3, "three sample glass levels");
          }
          await waitingPose(true);
          await saveScreenshot(name);
          await saveScreenshot(`${name}-full`, { fullPage: true });
          await waitingPose(false);
          return { running: snapshot.running, blur: snapshot.blur.length };
        });
      }
    }
  }

  await page.setViewportSize({ width: 1280, height: 720 });
  await check("theme switch, grain control and motion preference", async () => {
    await open();
    await page.locator('[data-theme-choice="pink"]').click();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "pink");
    await page.locator("#grain").focus();
    await page.keyboard.press("End");
    assert.equal(await page.locator("#grain").getAttribute("aria-valuetext"), "浓");
    await page.locator("label:has(#reduce-motion)").click();
    assertReduced(await audit());
    await page.locator("label:has(#reduce-motion)").click();
    assert.equal(await page.locator("html").getAttribute("data-motion"), "full");
    assert.ok((await audit()).running > 0);
    await page.locator('[data-theme-choice="light"]').click();
    assert.equal(await page.locator("html").getAttribute("data-theme"), null);
  });
  await check("line replay, stable SVG geometry and glass reveal", async () => {
    await open();
    const before = await page.locator("#line-gallery path").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("d")));
    await page.locator("#replay-lines").click();
    const drawing = await audit();
    assert.ok(drawing.animations.some((animation) => animation.name === "wf-ink-draw"));
    assertMotionProperties(drawing);
    await page.locator("#lift-glass").click();
    assert.equal(await page.locator("#lift-glass").getAttribute("aria-pressed"), "true");
    assert.equal((await audit()).blur.length, 0);
    await page.locator("#lift-glass").click();
    assert.equal((await audit()).blur.length, 3);
    assert.deepEqual(await page.locator("#line-gallery path").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("d"))), before);
  });
  await check("form, chips, switches and semantic progress update", async () => {
    await open();
    await page.locator("#sample-title").fill("新月稿纸");
    await page.locator("#sample-format").selectOption("square");
    await page.getByRole("button", { name: "水彩", exact: true }).click();
    assert.equal(await page.locator("#card-title").textContent(), "新月稿纸");
    assert.match(await page.locator("#card-format").textContent(), /方幅.*线描.*水彩/);
    await page.locator("label:has(#keep-draft)").click();
    await page.locator("label:has(#sample-enhance)").click();
    await page.locator("#sample-progress").focus();
    await page.keyboard.press("End");
    for (let index = 0; index < 13; index++) await page.keyboard.press("ArrowLeft");
    assert.equal(await page.locator("#progress-value").textContent(), "87%");
    assert.equal(await page.locator("#sample-progress-bar").getAttribute("aria-valuenow"), "87");
    await page.locator("#sample-card").click();
    assert.equal(await page.locator("#dialog-art-title").textContent(), "新月稿纸");
    assert.match(await page.locator("#dialog-details").textContent(), /方幅.*不保留草稿.*标准描绘/);
    await page.keyboard.press("Escape");
  });
  await check("toast creation, close control and blur budget", async () => {
    await open();
    await page.locator("#sample-toast").click();
    assert.match(await page.locator("#toast-region").textContent(), /画面已完成/);
    const snapshot = await audit();
    assert.ok(snapshot.blur.length <= 4);
    assertMotionProperties(snapshot);
    await page.getByRole("button", { name: "关闭通知", exact: true }).click();
    assert.equal(await page.locator("#toast-region").textContent(), "");
    assert.equal((await audit()).blur.length, 3);
  });
  await check("toast dismissal restores its source without stealing focus", async () => {
    await open();
    await page.locator("#sample-dialog").click();
    await page.locator("#dialog-save").click();
    await page.getByRole("button", { name: "关闭通知", exact: true }).focus();
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.id), "sample-dialog",
      "keyboard dismissal after a modal save restores the original modal trigger");

    await page.locator("#sample-save").click();
    await page.getByRole("button", { name: "关闭通知", exact: true }).focus();
    await page.waitForFunction(() => document.querySelector("#toast-region").childElementCount === 0);
    assert.equal(await page.evaluate(() => document.activeElement.id), "sample-save",
      "expiry restores the source when keyboard focus was inside the toast");

    await page.locator("#sample-toast").click();
    await page.locator("#sample-title").focus();
    await page.waitForFunction(() => document.querySelector("#toast-region").childElementCount === 0);
    assert.equal(await page.evaluate(() => document.activeElement.id), "sample-title",
      "expiry does not move focus away from another control");
  });
  await check("modal focuses, traps Tab, closes with Escape and restores focus", async () => {
    await open();
    await page.locator("#sample-dialog").click();
    assert.equal(await page.locator("#sample-modal").evaluate((node) => node.open), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), "dialog-close");
    await page.locator("#dialog-save").focus();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "dialog-close");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "dialog-save");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#sample-modal").evaluate((node) => node.open), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), "sample-dialog");
  });
  await check("simultaneous modal and programmatic toast stay within blur budget", async () => {
    await open();
    await page.locator("#sample-dialog").click();
    await page.evaluate(() => document.querySelector("#sample-toast").click());
    assert.equal(await page.locator("#sample-modal").evaluate((node) => node.open), true);
    assert.equal(await page.locator(".sample-toast").count(), 1);
    const snapshot = await audit();
    assert.ok(snapshot.blur.length <= 4);
    assert.ok(snapshot.visibleBlur.length <= 4);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "关闭通知", exact: true }).click();
    return { renderedBlur: snapshot.blur.length, visibleBlur: snapshot.visibleBlur.length };
  });
  await check("waiting controls and synthetic document visibility pause and resume", async () => {
    await open();
    await page.locator("#toggle-wait").click();
    assert.equal((await audit()).running, 0);
    await page.locator("#toggle-wait").click();
    assert.ok((await audit()).running > 0);
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const hidden = await audit();
    assert.equal(hidden.running, 0);
    assert.ok(hidden.animations.some((animation) => animation.state === "paused"));
    assert.equal(await page.locator("html").getAttribute("data-page-hidden"), "true");
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    assert.ok((await audit()).running > 0);
  });
  await check("system reduce is honored and explicit full overrides it", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open("light", null);
    assertReduced(await audit());
    assert.equal(await page.locator("#reduce-motion").isChecked(), true);
    await open("light", "full");
    const full = await audit();
    assert.ok(full.running > 0);
    assert.equal(full.blur.length, 3);
    await page.emulateMedia({ reducedMotion: "no-preference" });
  });
  await check("390px mobile layout and long title have no horizontal overflow", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open("pink", "reduce");
    await page.locator("#sample-title").fill("这是一张用于确认移动端边界和长标题换行效果的酒狐稿纸");
    assert.equal((await audit()).overflow, false);
    await saveScreenshot("mobile-390x844", { fullPage: true });
    await page.locator("#sample-card").click();
    assert.equal((await audit()).overflow, false);
    const dialog = await page.locator("#sample-modal").boundingBox();
    assert.ok(dialog.x >= 0 && dialog.x + dialog.width <= 390);
    await saveScreenshot("mobile-390x844-dialog");
    await page.keyboard.press("Escape");
  });

  await page.setViewportSize({ width: 1280, height: 720 });
  for (const theme of ["light", "dark", "pink"]) {
    await check(`contrast ${theme} all glass levels and action button`, async () => {
      await open(theme);
      const tokens = await page.evaluate(() => {
        const style = getComputedStyle(document.documentElement);
        const names = ["paper", "paper-2", "ink", "ink-soft", "action-bg", "action-fg", "paper-grain-opacity",
          "glass-1-bg", "glass-2-bg", "glass-3-bg", "glass-1-blur", "glass-2-blur", "glass-3-blur"];
        const tokens = Object.fromEntries(names.map((name) => [name, style.getPropertyValue(`--${name}`).trim()]));
        const slider = document.querySelector("#grain");
        const previous = slider.value;
        slider.value = slider.max;
        slider.dispatchEvent(new Event("input", { bubbles: true }));
        tokens.maxGrainOpacity = getComputedStyle(document.documentElement).getPropertyValue("--paper-grain-opacity").trim();
        slider.value = previous;
        slider.dispatchEvent(new Event("input", { bubbles: true }));
        return tokens;
      });
      const rows = [];
      const grainRows = [];
      for (const level of [1, 2, 3]) {
        for (const [background, value] of Object.entries({
          paper: tokens.paper, "paper-2": tokens["paper-2"], black: "#000000", white: "#FFFFFF",
        })) {
          const composed = composite(color(tokens[`glass-${level}-bg`]), color(value));
          const body = contrast(color(tokens.ink), composed);
          const secondary = contrast(color(tokens["ink-soft"]), composed);
          const row = { theme, level, background, glass: tokens[`glass-${level}-bg`], composed, body, secondary };
          rows.push(row);
          report.contrast.push(row);
          assert.ok(body >= 4.5, `${theme} G${level} body on ${background}: ${body}`);
          assert.ok(secondary >= 4.5, `${theme} G${level} secondary on ${background}: ${secondary}`);
          if (level === 3) {
            for (const [grain, opacity] of Object.entries({
              default: Number(tokens["paper-grain-opacity"]), maximum: Number(tokens.maxGrainOpacity),
            })) {
              for (const [noise, channel] of [["black", 0], ["white", 255]]) {
                const textured = composite([channel, channel, channel, opacity], composed);
                const grainBody = contrast(color(tokens.ink), textured);
                const grainSecondary = contrast(color(tokens["ink-soft"]), textured);
                const grainRow = { theme, level, background, grain, opacity, noise, composed: textured, body: grainBody, secondary: grainSecondary };
                grainRows.push(grainRow);
                report.grainContrast.push(grainRow);
                assert.ok(grainBody >= 4.5, `${theme} G3 body on ${background}/${grain}/${noise}: ${grainBody}`);
                assert.ok(grainSecondary >= 4.5, `${theme} G3 secondary on ${background}/${grain}/${noise}: ${grainSecondary}`);
              }
            }
          }
        }
      }
      const button = contrast(color(tokens["action-fg"]), color(tokens["action-bg"]));
      report.contrast.push({ theme, button, foreground: tokens["action-fg"], background: tokens["action-bg"] });
      assert.ok(button >= 4.5, `${theme} primary action: ${button}`);
      return {
        tokens, worstSecondary: Math.min(...rows.map((row) => row.secondary)),
        worstTexturedSecondary: Math.min(...grainRows.map((row) => row.secondary)), button,
      };
    });
  }

  async function captureMotion(name, trigger, selector, duration, clipSelector) {
    await open();
    await page.locator("#toggle-wait").click();
    await page.locator(clipSelector).scrollIntoViewIfNeeded();
    await trigger();
    const count = await page.evaluate((selected) => {
      const node = document.querySelector(selected);
      const animations = node.getAnimations({ subtree: true });
      animations.forEach((animation) => animation.pause());
      return animations.length;
    }, selector);
    assert.ok(count > 0, `${name} needs a real CSS animation`);
    const snapshot = await audit();
    assertMotionProperties(snapshot);
    for (const [phase, fraction] of [["start", 0], ["middle", 0.5], ["end", 1]]) {
      await page.evaluate(({ selected, time }) => {
        document.querySelector(selected).getAnimations({ subtree: true }).forEach((animation) => { animation.currentTime = time; });
      }, { selected: selector, time: duration * fraction });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await saveScreenshot(`${name}-${phase}`);
    }
    return { duration, animations: snapshot.animations };
  }
  await check("stroke storyboard at start, middle and end", () =>
    captureMotion("stroke", () => page.locator("#replay-lines").click(), "#line-gallery", 620, "#line-gallery"));
  await check("glass bloom storyboard at start, middle and end", () =>
    captureMotion("bloom", () => page.locator("#sample-toast").click(), ".sample-toast", 300, ".component-section"));
  await check("image development storyboard at start, middle and end", () =>
    captureMotion("develop", () => page.locator("#replay-develop").click(), "#reveal-mask", 1100, ".component-section"));

  await check("console, runtime and network stay local and error-free", async () => {
    assert.deepEqual(report.consoleErrors, []);
    assert.deepEqual(report.pageErrors, []);
    assert.deepEqual(report.remoteRequests, []);
  });
} finally {
  await browser.close();
  report.summary = {
    checks: report.checks.length,
    passed: report.checks.filter((item) => item.passed).length,
    failed: report.checks.filter((item) => !item.passed).length,
    screenshots: report.screenshots.length,
  };
  await writeFile(path.join(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
}
console.log(JSON.stringify({ output, ...report.summary }));
if (report.summary.failed) process.exitCode = 1;
