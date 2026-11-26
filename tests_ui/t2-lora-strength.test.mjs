import { test } from "node:test";
import assert from "node:assert/strict";
import { Element, workspace } from "./support/workspace.mjs";

async function generation(settings) {
  const env = await workspace(settings); const { GenerateView } = await env.view("generate");
  const view = new GenerateView(); view.root = new Element(); view.render = () => {};
  view.refreshAutoLoraPanel = () => {}; view.poller.watch = () => {}; view.state.params.prompt = "初音未来";
  env.api.submitJob = async (payload) => { env.submitted = payload; return { id: "job", status: "queued" }; };
  return { env, view };
}

test("T2 selects up to three manual LoRAs without replacing earlier selections", async () => {
  const { view } = await generation();
  for (const id of ["a", "b", "c", "d"]) view.loraChip({ id }).querySelector(".lora-chip").listeners.click();
  assert.deepEqual([...view.state.loras.keys()], ["a", "b", "c"]);
  view.loraChip({ id: "b" }).querySelector(".lora-chip").listeners.click();
  assert.deepEqual([...view.state.loras.keys()], ["a", "c"]);
});

test("T2 manual slider submits linked model and CLIP strengths", async () => {
  const { env, view } = await generation(); const item = { id: "miku.safetensors", strength_model: .8, strength_clip: .7 };
  view.loraChip(item).querySelector(".lora-chip").listeners.click();
  const controls = view.loraChip(item); const slider = controls.querySelector(".lora-strength-range");
  assert.ok(slider); assert.equal(slider.min, "0"); assert.equal(slider.max, "1.5"); assert.equal(slider.step, "0.05");
  slider.listeners.input({ target: { value: "0.5" } });
  await view.submit();
  assert.equal(env.submitted.loras[0].strength_model, .5);
  assert.equal(env.submitted.loras[0].strength_clip, .5);
  assert.equal(view.state.lastParams.loras[0].strength_model, .5);
});

test("T2 split strengths survive prompt edits and restore defaults explicitly", async () => {
  const { view } = await generation(); const item = { id: "a", strength_model: .8, strength_clip: .7 };
  view.setLoraStrength(item, "strength_model", .5);
  view.setLoraStrengthLinked(item, false);
  view.setLoraStrength(item, "strength_clip", .35);
  view.state.params.prompt = "another prompt"; view.scheduleAutoLoraPreview();
  assert.equal(view.loraStrengthState(item).strength_model, .5);
  assert.equal(view.loraStrengthState(item).strength_clip, .35);
  view.resetLoraStrength(item);
  assert.equal(view.loraStrengthState(item).strength_model, .8);
  assert.equal(view.loraStrengthState(item).strength_clip, .7);
  assert.equal(view.loraStrengthState(item).linked, true);
  assert.equal(view.loraStrengthState({ id: "missing" }).strength_model, .75);
  view.setLoraStrength(item, "strength_model", 0);
  assert.equal(view.loraStrengthState(item).strength_model, .8);
});

test("T2 automatic confirmation uses edited strengths after a new preview", async () => {
  const { env, view } = await generation(); const match = { name: "miku.safetensors", strength_model: .8, strength_clip: .7 };
  env.api.characterPreview = async () => ({ matches: [match] });
  view.setLoraStrength(match, "strength_model", .5);
  view.scheduleAutoLoraPreview(); await view.runAutoLoraPreview(view._autoPreviewPending);
  await view.submit();
  assert.equal(env.submitted.auto_lora_confirmations[0].strength_model, .5);
  assert.equal(env.submitted.auto_lora_confirmations[0].strength_clip, .5);
});

test("T2 regeneration restores the actual capped model and CLIP strengths", async () => {
  const { env, view } = await generation();
  view.loraChip({ id: "a", strength: .9 }).querySelector(".lora-chip").listeners.click();
  await view.submit();
  view.onJobDone({ id: "job", status: "completed", image: { url: "/result.png" }, meta: {
    prompt_debug: { loras: [{ name: "a", strength_model: .65, strength_clip: .72 }] },
  } });
  view.setLoraStrength({ id: "a" }, "strength_model", 1.2);
  view.restoreLastParams(); await view.submit();
  assert.equal(env.submitted.loras[0].strength_model, .65);
  assert.equal(env.submitted.loras[0].strength_clip, .72);
});

test("T2 Chinese prompt warning links to settings and disappears for configured AI", async () => {
  const { env, view } = await generation({ ai_provider: { enabled: false } });
  const warning = view.rightPanel().querySelector("#g-prompt-ai-warning");
  assert.ok(warning); assert.match(warning.textContent, /未配置提示词 AI/);
  assert.equal(warning.querySelector("a").getAttribute("href"), "#/settings");
  env.store.set("settings", { ai_provider: { enabled: true, base_url: "http://localhost:8080/v1", model: "local" } });
  assert.equal(view.promptAiWarning().hidden, true);
});

test("T2 strength warnings remain visible outside debug mode", async () => {
  const { view } = await generation();
  view.state.result = { job: { meta: { prompt_debug: { warnings: ["多个 LoRA 叠加，强度已从 0.9 降到 0.65 以免互相干扰"] } } } };
  assert.match(view.promptWarningsPanel().textContent, /强度已从 0.9 降到 0.65/);
});

test("T2 workbench edits and saves both profile strength defaults", async () => {
  const env = await workspace(); const { LoraLibraryView } = await env.view("lora");
  const view = new LoraLibraryView(); view.root = new Element(); view.load = async () => {};
  let patch; env.api.loraLibraryUpdate = async (_, value) => { patch = value; };
  view.editDialog({ id: 42, name: "miku", strength_model: .8, strength_clip: .7 });
  const dialog = env.document.body.querySelector(".overlay");
  const model = dialog.querySelector("#le-strength-model"), clip = dialog.querySelector("#le-strength-clip");
  assert.ok(model); assert.equal(model.value, "0.8"); assert.equal(clip.value, "0.7");
  model.value = "0.55"; clip.value = "0.45";
  await dialog.querySelector("#le-save").listeners.click();
  assert.equal(patch.strength_model, .55); assert.equal(patch.strength_clip, .45);
  assert.equal(env.store.get("catalog"), null);
});

test("T2 history replay restores recorded strengths on the cached generation view", async () => {
  const { env, view } = await generation();
  const { HistoryView } = await env.view("history"); const history = new HistoryView();
  history.preview({ id: 42, prompt: "历史提示词", family: "anima", metadata: {
    loras: [{ name: "a", strength_model: .65, strength_clip: .72 }],
  } });
  const replay = env.document.body.querySelector("#pv-reuse");
  assert.ok(replay); replay.listeners.click();
  env.store.set("catalog", { loras: [], workflows: [] });
  await view.activate(); await view.submit();
  assert.equal(env.submitted.prompt, "历史提示词");
  assert.equal(env.submitted.loras[0].strength_model, .65);
  assert.equal(env.submitted.loras[0].strength_clip, .72);
});

test("T2 recorded off-step strength remains exact in accessible slider text", async () => {
  const { view } = await generation();
  const control = view.loraStrengthControls({ name: "a", strength_model: .65, strength_clip: .72 });
  assert.equal(control.querySelector(".lora-strength_clip-range").getAttribute("aria-valuetext"), "0.72");
  assert.ok(control.querySelectorAll("output").some((node) => node.textContent === "0.72"));
});

test("T2 history distinguishes same-named LoRAs in safe relative subfolders", async () => {
  const env = await workspace(); const { HistoryView } = await env.view("history");
  const view = new HistoryView();
  view.preview({ id: 7, prompt: "two characters", metadata: { loras: [
    { name: "a/char.safetensors", strength_model: .65, strength_clip: .72 },
    { name: "b/char.safetensors", strength_model: .65, strength_clip: .72 },
  ] } });
  const text = env.document.body.textContent;
  assert.match(text, /a\/char.safetensors/); assert.match(text, /b\/char.safetensors/);
});

test("T2 history replay edits the next draft without replacing a running job", async () => {
  const { env, view } = await generation();
  env.store.set("catalog", { loras: [], workflows: [] });
  view.state.job = { id: "running", status: "running" };
  env.store.set("generationReplay", {
    prompt: "下一张", family: "anima", loras: [{ name: "a", strength_model: .5, strength_clip: .4 }],
  });
  await view.activate();
  assert.equal(view.state.params.prompt, "下一张");
  assert.equal(view.state.job.id, "running");
  assert.equal(view.state.loras.get("a").strength_clip, .4);
  assert.equal(env.store.get("generationReplay"), null);
});

test("T2 history replay preserves an explicitly empty actual LoRA selection", async () => {
  const { env, view } = await generation();
  const { HistoryView } = await env.view("history"); const history = new HistoryView();
  history.preview({ id: 42, prompt: "初音未来", family: "anima", metadata: {
    loras: [], auto_lora: { reason: "removed", source: "none" },
  } });
  env.document.body.querySelector("#pv-reuse").listeners.click();
  env.store.set("catalog", { loras: [], workflows: [] });
  env.api.characterPreview = async () => ({ matches: [{ name: "a", strength_model: .8 }] });
  await view.activate();
  if (view._autoPreviewPending) await view.runAutoLoraPreview(view._autoPreviewPending);
  await view.submit();
  assert.equal(env.submitted.auto_lora_confirmations.length, 0);
});

test("T2 preview preserves the full source prompt while limiting matching text", async () => {
  const { env, view } = await generation();
  const source = "初音未来\n  在海边\t" + "a".repeat(2200);
  view.state.params.prompt = `  ${source}  `;
  let preview;
  env.api.characterPreview = async (payload) => { preview = payload; return { matches: [] }; };
  view.scheduleAutoLoraPreview();
  await view.runAutoLoraPreview(view._autoPreviewPending);
  assert.equal(preview.source_prompt, source);
  assert.equal(preview.prompt, source.replace(/\s+/g, " ").slice(0, 2000));
  await view.submit();
  assert.equal(preview.source_prompt, env.submitted.prompt);
});

test("T2 prompts over 4000 characters skip preview and cannot reuse prior confirmations", async () => {
  const { env, view } = await generation(); let calls = 0;
  env.api.characterPreview = async () => { calls++; return { matches: [{ name: "a", strength_model: .8 }] }; };
  view.scheduleAutoLoraPreview();
  await view.runAutoLoraPreview(view._autoPreviewPending);
  view.state.params.prompt = "初".repeat(4001);
  view.scheduleAutoLoraPreview();
  if (view._autoPreviewPending) await view.runAutoLoraPreview(view._autoPreviewPending);
  await view.submit();
  assert.equal(calls, 1);
  assert.equal(view.state.autoLoraPreviewReady, false);
  assert.equal(Object.hasOwn(env.submitted, "auto_lora_confirmations"), false);
});

test("T2 preview API sends source_prompt unchanged over HTTP", async () => {
  const env = await workspace(); let request;
  env.setFetch(async (url, options) => {
    request = { url, body: JSON.parse(options.body) };
    return { ok: true, headers: { get: () => "application/json" }, json: async () => ({ matches: [] }) };
  });
  await env.api.loraMatchPreview({ prompt: "初音未来 在海边", source_prompt: "初音未来\n  在海边", family: "anima" });
  assert.equal(request.url, "/api/v1/lora/library/match-preview");
  assert.equal(request.body.source_prompt, "初音未来\n  在海边");
});
