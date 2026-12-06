import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

export class Element {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase(); this.nodeType = 1; this.children = [];
    this.attrs = {}; this.dataset = {}; this.style = { setProperty() {} }; this.listeners = {};
    this.classList = { add() {}, remove() {}, toggle() {} }; this.isConnected = true;
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (["value", "type", "min", "max", "step"].includes(name)) this[name] = String(value);
    if (["checked", "disabled", "hidden", "open"].includes(name)) this[name] = true;
  }
  getAttribute(name) { return this.attrs[name] ?? null; }
  append(...nodes) {
    nodes.forEach((item) => {
      const node = typeof item === "string" ? { nodeType: 3, textContent: item } : item;
      node.parentNode = this;
      this.children.push(node);
    });
  }
  prepend(...nodes) { this.children.unshift(...nodes); }
  replaceChildren(...nodes) { this.children = []; delete this._text; this.append(...nodes); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((node) => node !== this); }
  replaceWith(node) {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    this.parentNode.children[index] = node; node.parentNode = this.parentNode;
  }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  removeEventListener() {}
  focus() {}
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    const found = [];
    const parts = selector.split(" ");
    const matches = (node, part) => part.startsWith("#") ? node.attrs?.id === part.slice(1)
      : part.startsWith(".") ? (node.attrs?.class || node.className || "").split(" ").includes(part.slice(1))
      : node.tagName?.toLowerCase() === part;
    const walk = (node) => { for (const child of node.children || []) {
      if (matches(child, parts.at(-1))) {
        let ancestor = child.parentNode, index = parts.length - 2;
        while (ancestor && index >= 0) {
          if (matches(ancestor, parts[index])) index--;
          ancestor = ancestor.parentNode;
        }
        if (index < 0) found.push(child);
      }
      walk(child);
    } };
    walk(this); return found;
  }
  set innerHTML(value) { this.children = []; }
  get textContent() { return this._text ?? this.children.map((node) => node.textContent || "").join(""); }
  set textContent(value) { this._text = String(value); this.children = []; }
}

export async function workspace(settings = {}) {
  const timers = new Map(); const timerDelays = new Map(); const frames = new Map(); let nextTimer = 0; let clock = 1000;
  const document = {
    querySelector() { return null; }, querySelectorAll() { return []; },
    createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    addEventListener() {}, removeEventListener() {}, body: new Element("body"),
  };
  const window = { addEventListener() {}, removeEventListener() {}, location: { hash: "" } }; window.parent = window;
  const context = vm.createContext({
    console, document, window, navigator: {}, AbortController, FormData, URL, URLSearchParams,
    setTimeout: (fn, delay) => { const id = ++nextTimer; timers.set(id, fn); timerDelays.set(id, delay); return id; },
    clearTimeout: (id) => timers.delete(id),
    requestAnimationFrame: (fn) => { const id = ++nextTimer; frames.set(id, fn); return id; },
    cancelAnimationFrame: (id) => frames.delete(id), performance: { now: () => clock },
    localStorage: { getItem() { return null; }, setItem() {} },
  });
  const modules = new Map();
  async function load(filename) {
    filename = path.resolve(filename);
    if (modules.has(filename)) return modules.get(filename);
    // Shared imports must wait for the same link operation before reuse.
    const linked = (async () => {
      const mod = new vm.SourceTextModule(await readFile(filename, "utf8"), { context, identifier: filename });
      await mod.link((name, parent) => load(path.resolve(path.dirname(parent.identifier), name)));
      return mod;
    })();
    modules.set(filename, linked);
    return linked;
  }
  const apiModule = await load(path.join(root, "desktop_ui/js/api.js")); await apiModule.evaluate();
  const storeModule = await load(path.join(root, "desktop_ui/js/store.js")); await storeModule.evaluate();
  storeModule.namespace.store.set("settings", settings);
  return {
    api: apiModule.namespace.api, JobPoller: apiModule.namespace.JobPoller,
    store: storeModule.namespace.store, timers, timerDelays, document, window,
    setFetch(handler) { context.fetch = handler; },
    setTime(value) { clock = value; },
    flushFrames() { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach((fn) => fn()); },
    async module(relative) { const mod = await load(path.join(root, relative)); await mod.evaluate(); return mod.namespace; },
    async view(name) { const mod = await load(path.join(root, `desktop_ui/js/views/${name}.js`)); await mod.evaluate(); return mod.namespace; },
  };
}
