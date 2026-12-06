import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const key = "winefox-shell-appearance";
const files = ["main.js", "index.html", "styles.css"];
const source = Object.fromEntries(await Promise.all(files.map(async (name) => [
  name,
  process.env.WINEFOX_SHELL_BASELINE
    ? execFileSync("git", ["show", `44dc4a9:desktop_shell/src/${name}`], { cwd: root, encoding: "utf8" })
    : await readFile(path.join(root, "desktop_shell/src", name), "utf8"),
])));

async function shell({ appearance, storageFailure = false, animations = [] } = {}) {
  const events = new Map();
  const windowEvents = new Map();
  const writes = [];
  const commands = [];
  const nodes = new Map();
  const storage = new Map(appearance === undefined ? [] : [[key, appearance]]);
  const document = {
    hidden: false,
    documentElement: { dataset: {} },
    getAnimations: () => animations,
    addEventListener: (name, action) => events.set(name, action),
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, {
        dataset: {},
        hidden: false,
        contentWindow: {},
        classList: { add() {}, remove() {} },
      });
      return nodes.get(id);
    },
  };
  const window = {
    addEventListener: (name, action) => windowEvents.set(name, action),
    __TAURI__: {
      core: { invoke: async (name) => { commands.push(name); return { state: "starting" }; } },
      event: { listen: async () => () => {} },
    },
  };
  const context = vm.createContext({
    document, window, console,
    localStorage: {
      getItem(name) {
        if (storageFailure) throw new Error("storage denied");
        return storage.get(name) ?? null;
      },
      setItem(name, value) {
        if (storageFailure) throw new Error("storage denied");
        writes.push({ name, value });
        storage.set(name, value);
      },
    },
    requestAnimationFrame: (action) => action(),
  });
  vm.runInContext(source["main.js"], context);
  await events.get("DOMContentLoaded")();
  return {
    document, events, windowEvents, storage, writes, commands,
    panel: document.getElementById("panel"),
    send(data, overrides = {}) {
      windowEvents.get("message")({
        source: document.getElementById("panel").contentWindow,
        origin: "http://winefox-panel.localhost",
        data,
        ...overrides,
      });
    },
  };
}

test("T10 shell restores only approved appearance fields before the stylesheet under its CSP", async () => {
  const markup = source["index.html"];
  const script = markup.indexOf('<script src="main.js"></script>');
  const stylesheet = markup.indexOf('<link rel="stylesheet" href="styles.css">');
  assert.ok(script >= 0 && script < stylesheet, "appearance must restore before first styled paint");
  assert.equal((markup.match(/<script\b/g) || []).length, 1, "no CSP-blocked inline bootstrap");
  const host = await shell({
    appearance: JSON.stringify({ theme: "pink", motion: "reduce", extra: "discard-me" }),
  });
  assert.equal(host.document.documentElement.dataset.theme, "pink");
  assert.equal(host.document.documentElement.dataset.motion, "reduce");
  assert.deepEqual(JSON.parse(host.storage.get(key)), { theme: "pink", motion: "reduce" });
  assert.deepEqual(host.commands, ["get_status"]);
});

test("T10 shell appearance messages require both the existing panel source and exact origin", async () => {
  const host = await shell();
  const data = { type: "winefox-ui-appearance", theme: "dark", motion: "reduce" };
  host.send(data, { source: {} });
  host.send(data, { origin: "https://untrusted.invalid" });
  assert.equal(host.document.documentElement.dataset.theme, undefined);
  assert.equal(host.writes.length, 0);
  host.send(data);
  assert.equal(host.document.documentElement.dataset.theme, "dark");
  assert.equal(host.document.documentElement.dataset.motion, "reduce");
  assert.deepEqual(JSON.parse(host.storage.get(key)), { theme: "dark", motion: "reduce" });
  assert.deepEqual(host.commands, ["get_status"], "appearance never invokes a backend command");
});

test("T10 shell rejects unsupported appearance values and clears the explicit motion override", async () => {
  const host = await shell({ appearance: JSON.stringify({ theme: "light", motion: "full" }) });
  for (const data of [
    { theme: "blue", motion: "reduce" },
    { theme: "pink", motion: "automatic" },
    { theme: { value: "dark" }, motion: "reduce" },
    { theme: "dark" },
  ]) host.send({ type: "winefox-ui-appearance", ...data });
  assert.equal(host.document.documentElement.dataset.theme, "light");
  assert.equal(host.document.documentElement.dataset.motion, "full");
  host.send({ type: "winefox-ui-appearance", theme: "pink", motion: "" });
  assert.equal(host.document.documentElement.dataset.theme, "pink");
  assert.equal(host.document.documentElement.dataset.motion, undefined);
});

test("T10 malformed or unavailable appearance storage cannot interrupt shell boot", async () => {
  for (const options of [{ appearance: "{" }, { storageFailure: true }]) {
    const host = await shell(options);
    assert.deepEqual(host.commands, ["get_status"]);
    host.send({ type: "winefox-ui-appearance", theme: "dark", motion: "full" });
    assert.equal(host.document.documentElement.dataset.theme, "dark");
    assert.equal(host.document.documentElement.dataset.motion, "full");
  }
});

test("T10 shell resumes only animations it paused and leaves cancelled or independently paused work alone", async () => {
  const animation = (state) => ({
    playState: state, pauseCalls: 0, playCalls: 0,
    pause() { this.pauseCalls++; this.playState = "paused"; },
    play() { this.playCalls++; this.playState = "running"; },
  });
  const running = animation("running");
  const cancelled = animation("running");
  const independent = animation("paused");
  const host = await shell({ animations: [running, cancelled, independent] });
  host.document.hidden = true;
  host.events.get("visibilitychange")();
  assert.equal(host.document.documentElement.dataset.pageHidden, "true");
  assert.equal(running.pauseCalls, 1);
  assert.equal(cancelled.pauseCalls, 1);
  assert.equal(independent.pauseCalls, 0);
  cancelled.playState = "idle";
  host.document.hidden = false;
  host.events.get("visibilitychange")();
  assert.equal(host.document.documentElement.dataset.pageHidden, "false");
  assert.equal(running.playCalls, 1);
  assert.equal(cancelled.playCalls, 0);
  assert.equal(independent.playCalls, 0);
});

test("T10 shell static artwork and system accessibility modes survive reduced motion", () => {
  const css = source["styles.css"];
  assert.match(css, /html\[data-motion="reduce"\][\s\S]*?animation:\s*none\s*!important/);
  assert.match(css, /html:not\(\[data-motion="full"\]\)/);
  assert.match(css, /backdrop-filter:\s*none\s*!important/);
  assert.match(css, /prefers-reduced-transparency:\s*reduce/);
  assert.match(css, /forced-colors:\s*active/);
  assert.match(css, /:focus-visible\s*\{[^}]*outline:/);
  for (const element of source["index.html"].matchAll(/<(?:path|circle)\b[^>]*>/g)) {
    assert.match(element[0], /pathLength="1"/, "each decorative stroke uses normalized length");
  }
  assert.match(css, /--paper-grain:/);
});
