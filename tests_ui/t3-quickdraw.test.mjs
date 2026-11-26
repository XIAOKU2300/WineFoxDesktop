import test from "node:test";
import assert from "node:assert/strict";
import { workspace, deferred, Element } from "./support/workspace.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const readySettings = () => ({
  defaults: { family: "illus", workflow: "portrait", width: 768, height: 1024 },
  ai_provider: { enabled: true, tested: true },
  consents: { adult_content: "adult-content-v1" },
});
const readyCatalog = () => ({
  workflows: [{
    id: "portrait", family: "illus", mode: "txt2img", valid: true,
    compatible: true, missing_nodes: [], missing_models: [],
  }],
  checkpoints: [{ name: "illustration.safetensors", family: "illus", compat: "ready" }],
  loras: [{ name: "characters/alpha.safetensors", family: "illus" }],
});

async function fixture(settings = readySettings(), catalog = readyCatalog()) {
  const env = await workspace(settings);
  const exports = await env.view("quickdraw");
  let currentSettings = settings;
  let currentCatalog = catalog;
  env.api.settings = async () => currentSettings;
  env.api.comfyui = async () => ({ online: true, ok: true });
  env.api.catalog = async () => currentCatalog;
  env.api.history = async () => ({ items: [] });
  env.api.historyStats = async () => ({ generated_24h: 8 });
  env.api.loraLibraryList = async () => ({ items: [] });
  const view = new exports.QuickDrawView();
  view.root = new Element();
  return {
    ...env, ...exports, view,
    setSettings(value) { currentSettings = value; },
    setCatalog(value) { currentCatalog = value; },
  };
}

for (let bits = 0; bits < 16; bits++) {
  test(`T3 readiness combination ${bits.toString(2).padStart(4, "0")}`, async () => {
    const env = await workspace(readySettings());
    const { deriveQuickdrawReadiness, QuickDrawView } = await env.view("quickdraw");
    const [connected, checkpoint, workflow, promptAi] = [1, 2, 4, 8].map((mask) => Boolean(bits & mask));
    const catalog = readyCatalog();
    if (!checkpoint) catalog.checkpoints = [];
    if (!workflow) catalog.workflows = [];
    const settings = readySettings();
    settings.ai_provider.tested = promptAi;
    const status = deriveQuickdrawReadiness({
      comfyui: { connected }, catalog, settings, family: "illus",
    });
    assert.equal(status.comfyui, connected);
    assert.equal(status.checkpoint, checkpoint);
    assert.equal(status.workflow, workflow);
    assert.equal(status.promptAi, promptAi);
    assert.equal(status.ready, connected && checkpoint && workflow);
    const view = new QuickDrawView();
    view.root = new Element();
    view.state.checking = false;
    view.state.readiness = status;
    view.state.defaults = { family: "illus", workflow: "portrait", params: { width: 768, height: 1024 } };
    view.render();
    assert.equal(Boolean(view.root.querySelector("#qd-prompt")), status.ready);
    assert.equal(Boolean(view.root.querySelector("#qd-guide")), !status.ready);
  });
}

test("T3 workflows must match the current family and have complete nodes and models", async () => {
  const env = await workspace();
  const { deriveQuickdrawReadiness } = await env.view("quickdraw");
  const invalid = [
    { family: "anima" }, { mode: "img2img" }, { valid: false },
    { compatible: false }, { missing_nodes: ["CheckpointLoaderSimple"] },
    { missing_models: ["illustration.safetensors"] },
  ];
  for (const patch of invalid) {
    const catalog = readyCatalog();
    Object.assign(catalog.workflows[0], patch);
    const status = deriveQuickdrawReadiness({
      comfyui: { connected: true }, catalog, settings: readySettings(), family: "illus",
    });
    assert.equal(status.workflow, false, JSON.stringify(patch));
    assert.equal(status.ready, false, JSON.stringify(patch));
  }
});

test("T3 a checkpoint must be installed in the selected family", async () => {
  const env = await workspace();
  const { deriveQuickdrawReadiness } = await env.view("quickdraw");
  for (const patch of [{ family: "anima" }, { family: "unknown" }, { compat: "missing" }, { installed: false }]) {
    const catalog = readyCatalog();
    Object.assign(catalog.checkpoints[0], patch);
    const status = deriveQuickdrawReadiness({
      comfyui: { connected: true }, catalog, settings: readySettings(), family: "illus",
    });
    assert.equal(status.checkpoint, false, JSON.stringify(patch));
    assert.equal(status.ready, false, JSON.stringify(patch));
  }
});

test("T3 an Anima UNET is usable only by the compatible workflow that references it", async () => {
  const env = await workspace();
  const { deriveQuickdrawReadiness } = await env.view("quickdraw");
  const catalog = readyCatalog();
  catalog.workflows[0].family = "anima";
  catalog.checkpoints = [{
    name: "anima/model.safetensors", family: "anima", kind: "unet", compat: "ready",
    workflow_ids: ["different-workflow"],
  }];
  const input = { comfyui: { connected: true }, catalog, settings: readySettings(), family: "anima" };
  assert.equal(deriveQuickdrawReadiness(input).ready, false);
  catalog.checkpoints[0].workflow_ids = ["portrait"];
  assert.equal(deriveQuickdrawReadiness(input).ready, true);
});

test("T3 prompt AI needs both enabled and a successful test but never blocks readiness", async () => {
  const env = await workspace();
  const { deriveQuickdrawReadiness } = await env.view("quickdraw");
  for (const provider of [{}, { enabled: true }, { enabled: false, tested: true }, { enabled: true, tested: false }]) {
    const settings = readySettings();
    settings.ai_provider = provider;
    const status = deriveQuickdrawReadiness({
      comfyui: { connected: true }, catalog: readyCatalog(), settings, family: "illus",
    });
    assert.equal(status.promptAi, false);
    assert.equal(status.ready, true);
  }
});

test("T3 readiness errors fail the affected required check without accepting stale data", async () => {
  const env = await workspace();
  const { deriveQuickdrawReadiness } = await env.view("quickdraw");
  for (const errors of [{ comfyui: "offline" }, { catalog: "offline" }]) {
    const status = deriveQuickdrawReadiness({
      comfyui: { connected: true }, catalog: readyCatalog(), settings: readySettings(),
      family: "illus", errors,
    });
    assert.equal(status.ready, false, JSON.stringify(errors));
  }
});

test("T3 readiness uses the real ComfyUI probe response and respects an explicit offline result", async () => {
  const env = await workspace();
  const { deriveQuickdrawReadiness } = await env.view("quickdraw");
  const input = { catalog: readyCatalog(), settings: readySettings(), family: "illus" };
  for (const comfyui of [{ online: true, ok: true }, { ok: true }]) {
    assert.equal(deriveQuickdrawReadiness({ ...input, comfyui }).ready, true);
  }
  const offline = deriveQuickdrawReadiness({
    ...input, comfyui: { online: false, ok: true, connected: true },
  });
  assert.equal(offline.comfyui, false);
  assert.equal(offline.ready, false);
});

test("T3 submitting uses configured defaults and leaves LoRA decisions to the backend", async () => {
  const env = await fixture();
  const { view } = env;
  const submitted = [];
  env.api.submitJob = async (payload) => { submitted.push(plain(payload)); return { id: "job-one", status: "queued" }; };
  view.poller.watch = () => {};
  env.store.set("genParams", {
    loras: ["stale.safetensors"], auto_lora_confirmations: [{ name: "stale.safetensors" }],
  });
  await view.checkReadiness();
  view.state.prompt = "Alpha standing beside the window";
  await view.submit();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].prompt, view.state.prompt);
  assert.equal(submitted[0].mode, "txt2img");
  assert.equal(submitted[0].family, "illus");
  assert.equal(submitted[0].workflow, "portrait");
  assert.equal(submitted[0].width, 768);
  assert.equal(submitted[0].height, 1024);
  assert.equal(Object.hasOwn(submitted[0], "loras"), false);
  assert.equal(Object.hasOwn(submitted[0], "auto_lora_confirmations"), false);
  assert.equal(Object.hasOwn(submitted[0], "params"), false);
});

test("T3 valid last generation chooses its family workflow and dimensions", async () => {
  const catalog = readyCatalog();
  catalog.workflows.push({
    id: "landscape", family: "anima", mode: "txt2img", valid: true,
    compatible: true, missing_nodes: [], missing_models: [],
  });
  catalog.checkpoints.push({ name: "anima.safetensors", family: "anima", compat: "ready" });
  const env = await fixture(readySettings(), catalog);
  env.store.set("genParams", {
    family: "anima", workflow: "landscape", params: { width: 1024, height: 768 },
    mode: "img2img", input_image: "old-image.png",
  });
  await env.view.checkReadiness();
  const defaults = env.view.getDefaults();
  assert.equal(defaults.family, "anima");
  assert.equal(defaults.workflow, "landscape");
  assert.deepEqual(plain(defaults.params), { width: 1024, height: 768 });
  assert.equal(defaults.mode, "txt2img");
  assert.equal(Object.hasOwn(defaults, "input_image"), false);
});

test("T3 unavailable last workflow falls back to the freshly read settings", async () => {
  const env = await fixture();
  env.store.set("genParams", {
    family: "anima", workflow: "deleted-workflow", params: { width: 2048, height: 2048 },
  });
  await env.view.checkReadiness();
  const defaults = env.view.getDefaults();
  assert.equal(defaults.family, "illus");
  assert.equal(defaults.workflow, "portrait");
  assert.deepEqual(plain(defaults.params), { width: 768, height: 1024 });
  assert.equal(env.view.state.readiness.ready, true);
});

test("T3 the guide replaces input until all required checks are ready", async () => {
  const env = await fixture();
  env.api.comfyui = async () => ({ connected: false });
  await env.view.checkReadiness();
  env.view.render();
  assert.ok(env.view.root.querySelector("#qd-guide"));
  assert.equal(env.view.root.querySelector("#qd-prompt"), null);
  env.api.comfyui = async () => ({ connected: true });
  await env.view.checkReadiness();
  env.view.render();
  assert.ok(env.view.root.querySelector("#qd-prompt"));
  assert.equal(env.view.root.querySelector("#qd-guide"), null);
});

test("T3 disabled AI displays an optional hint while generation stays usable", async () => {
  const settings = readySettings();
  settings.ai_provider.enabled = false;
  const env = await fixture(settings);
  await env.view.checkReadiness();
  env.view.render();
  assert.ok(env.view.root.querySelector("#qd-prompt"));
  assert.ok(env.view.root.querySelector("#qd-ai-hint"));
  assert.equal(env.view.state.readiness.ready, true);
});

test("T3 both Enter shortcuts submit once and composing text does not submit", async () => {
  const env = await fixture();
  await env.view.checkReadiness();
  env.view.render();
  let submits = 0;
  env.view.submit = async () => { submits++; };
  const input = env.view.root.querySelector("#qd-prompt");
  assert.equal(input.getAttribute("type"), "text");
  assert.equal(input.getAttribute("maxlength"), "4000");
  assert.equal(typeof input.listeners.keydown, "function");
  for (const ctrlKey of [false, true]) {
    let prevented = false;
    await input.listeners.keydown({ key: "Enter", ctrlKey, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  }
  await input.listeners.keydown({ key: "Enter", isComposing: true, preventDefault() {} });
  assert.equal(submits, 2);
});

test("T3 empty and overlong prompts are rejected while exactly 4000 characters submit", async () => {
  const env = await fixture();
  const submitted = [];
  env.api.submitJob = async (payload) => { submitted.push(payload); return { id: "limit-job", status: "queued" }; };
  env.view.poller.watch = () => {};
  await env.view.checkReadiness();
  for (const prompt of ["", " \t ", "x".repeat(4001)]) {
    env.view.state.prompt = prompt;
    await env.view.submit();
  }
  assert.equal(submitted.length, 0);
  env.view.state.prompt = "x".repeat(4000);
  await env.view.submit();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].prompt.length, 4000);
});

test("T3 duplicate submission shares the active pending operation", async () => {
  const env = await fixture();
  const response = deferred();
  let calls = 0;
  env.api.submitJob = () => { calls++; return response.promise; };
  env.view.poller.watch = () => {};
  await env.view.checkReadiness();
  env.view.state.prompt = "Alpha";
  const first = env.view.submit();
  await new Promise(setImmediate);
  const second = env.view.submit();
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  response.resolve({ id: "deduplicated-job", status: "queued" });
  await Promise.all([first, second]);
  assert.equal(env.view.state.submitting, false);
});

test("T3 page cancellation keeps failed requests observable and prevents duplicate cancels", async () => {
  const env = await fixture();
  await env.view.checkReadiness();
  const response = deferred();
  let calls = 0;
  env.api.cancelJob = () => { calls++; return response.promise; };
  env.view.state.job = { id: "running-job", status: "running" };
  env.view.poller.active.add("running-job");
  const first = env.view.cancel();
  const second = env.view.cancel();
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  assert.equal(env.view.poller.active.has("running-job"), true);
  response.reject(new Error("connection lost"));
  await Promise.allSettled([first, second]);
  assert.equal(env.view.poller.active.has("running-job"), true);
  assert.equal(env.view.state.job.status, "running");
  assert.equal(env.view.state.cancelling, false);
});

test("T3 returning to quickdraw refreshes settings and readiness", async () => {
  const env = await fixture();
  await env.view.checkReadiness();
  assert.equal(env.view.state.readiness.ready, true);
  env.view.deactivate();
  env.setCatalog({ ...readyCatalog(), workflows: [] });
  await env.view.activate();
  assert.equal(env.view.state.readiness.ready, false);
  env.setCatalog(readyCatalog());
  const settings = readySettings();
  settings.ai_provider.tested = false;
  env.setSettings(settings);
  await env.view.activate();
  assert.equal(env.view.state.readiness.ready, true);
  assert.equal(env.view.state.readiness.promptAi, false);
});

test("T3 advanced replay preserves actual LoRA values instead of requested values", async () => {
  const env = await fixture();
  const item = {
    id: "history-one", prompt: "Alpha", family: "illus", workflow: "portrait", width: 768, height: 1024,
    metadata: {
      loras: [{ name: "characters/alpha.safetensors", strength_model: 0.65, strength_clip: 0.72 }],
      requested_loras: [{ name: "characters/alpha.safetensors", strength: 0.9 }],
    },
  };
  env.view.openAdvanced(item);
  const replay = env.store.get("generationReplay");
  assert.equal(replay.prompt, "Alpha");
  assert.equal(replay.family, "illus");
  assert.equal(replay.workflow, "portrait");
  assert.equal(replay.loras[0].id, "characters/alpha.safetensors");
  assert.equal(replay.loras[0].strength_model, 0.65);
  assert.equal(replay.loras[0].strength_clip, 0.72);
  assert.equal(env.window.location.hash, "#/generate");
});

test("T3 advanced replay preserves an explicit empty actual LoRA list", async () => {
  const env = await fixture();
  env.view.openAdvanced({
    id: "plain-image", prompt: "Landscape", family: "illus", workflow: "portrait",
    metadata: { loras: [], auto_lora: { loras: [{ name: "stale.safetensors" }] } },
  });
  const replay = env.store.get("generationReplay");
  assert.deepEqual(plain(replay.loras), []);
  assert.deepEqual(plain(replay.auto_lora_confirmations), []);
});

test("T3 quickdraw loads recent history and counts then toggles favorites by history id", async () => {
  const env = await fixture();
  const history = {
    id: "history-one", status: "completed", prompt: "Alpha", favorite: false,
    image: { url: "/images/one.png" }, metadata: { loras: [] },
  };
  env.api.history = async () => ({ items: [history] });
  const actions = [];
  env.api.favoriteHistory = async (id) => { actions.push(["favorite", id]); return {}; };
  env.api.unfavoriteHistory = async (id) => { actions.push(["unfavorite", id]); return {}; };
  await env.view.mount(env.view.root);
  assert.equal(env.view.state.history[0].id, "history-one");
  assert.equal(env.view.state.generated24h, 8);
  await env.view.toggleFavorite(history);
  assert.equal(history.favorite, true);
  await env.view.toggleFavorite(history);
  assert.equal(history.favorite, false);
  assert.deepEqual(actions, [["favorite", "history-one"], ["unfavorite", "history-one"]]);
  assert.equal(env.store.get("favoritesDirty"), true);
});

test("T3 submitting cannot bypass unready setup", async () => {
  const env = await fixture();
  env.api.comfyui = async () => ({ connected: false });
  await env.view.checkReadiness();
  env.api.submitJob = async () => assert.fail("unready setup must not submit");
  env.view.state.prompt = "Alpha";
  await env.view.submit();
});

test("T3 quickdraw invokes the shared consent gate before submitting", { timeout: 2000 }, async () => {
  const settings = readySettings();
  settings.consents = {};
  const env = await fixture(settings);
  await env.view.checkReadiness();
  let submitted = false;
  env.api.submitJob = async () => { submitted = true; return { id: "consent-job", status: "queued" }; };
  env.view.poller.watch = () => {};
  env.view.state.prompt = "Alpha";
  const pending = env.view.submit();
  await new Promise(setImmediate);
  assert.equal(submitted, false);
  assert.ok(env.document.body.querySelector("#adult-check"));
  env.document.body.querySelector("#adult-cancel").listeners.click();
  await pending;
  assert.equal(submitted, false);
  assert.equal(env.view.state.submitting, false);
});
