import test from "node:test";
import assert from "node:assert/strict";
import { workspace, Element, deferred } from "./support/workspace.mjs";

const character = (tag = "hatsune_miku", matched_name = "初音未来") => ({
  tag, name: tag, zh_names: [matched_name], matched_name, work_tag: "vocaloid",
  appearance_tags: ["aqua_hair"], source: "cache", thumbnail_url: `/api/v1/characters/${tag}/thumbnail`,
});
const plain = (value) => JSON.parse(JSON.stringify(value));
async function fixture(settings = {}) {
  const env = await workspace(settings);
  const { GenerateView } = await env.view("generate");
  const view = new GenerateView();
  view.root = new Element(); view.render = () => {};
  view.refreshAutoLoraPanel = () => {}; view.refreshCharacterPanel = () => {};
  view.poller.watch = () => {}; view.state.params.prompt = "初音未来\n  在海边";
  const requests = [], submissions = [];
  env.api.characterPreview = async (payload) => {
    requests.push(payload);
    return { matches: [{ name: "miku.safetensors", strength_model: .8 }], character_recognition: { matches: [character()], candidates: [] } };
  };
  env.api.submitJob = async (payload) => { submissions.push(payload); return { id: "job", status: "queued" }; };
  return { ...env, view, requests, submissions };
}

test("T4 one debounced preview resolves characters and LoRAs with the original source", async () => {
  const env = await fixture();
  env.api.loraMatchPreview = () => assert.fail("must not issue a second LoRA request");
  env.view.scheduleAutoLoraPreview();
  assert.equal(env.timers.size, 1);
  await env.view.runAutoLoraPreview(env.view._autoPreviewPending);
  assert.equal(env.requests.length, 1);
  assert.equal(env.requests[0].prompt, "初音未来 在海边");
  assert.equal(env.requests[0].source_prompt, "初音未来\n  在海边");
  assert.equal(env.requests[0].include_character_appearance, false);
  assert.equal(env.view.state.characterMatches[0].tag, "hatsune_miku");
  assert.equal(env.view.state.autoLoraMatches[0].name, "miku.safetensors");
});

test("T4 manual LoRA choices still resolve characters without automatic LoRA confirmations", async () => {
  const env = await fixture();
  env.view.state.loras.set("manual.safetensors", { strength_model: .6, strength_clip: .7 });
  env.view.scheduleAutoLoraPreview();
  await env.view.runAutoLoraPreview(env.view._autoPreviewPending);
  await env.view.submit();
  assert.equal(env.requests.length, 1);
  assert.deepEqual(plain(env.submissions[0].character_confirmations), ["hatsune_miku"]);
  assert.equal(Object.hasOwn(env.submissions[0], "auto_lora_confirmations"), false);
  assert.equal(env.submissions[0].loras[0].id, "manual.safetensors");
});

test("T4 removing all recognized characters sends an explicit empty confirmation", async () => {
  const env = await fixture();
  env.view.scheduleAutoLoraPreview(); await env.view.runAutoLoraPreview(env.view._autoPreviewPending);
  env.view.removeCharacter("hatsune_miku");
  await env.view.submit();
  assert.deepEqual(plain(env.submissions[0].character_confirmations), []);
  assert.equal(env.submissions[0].auto_lora_confirmations[0].name, "miku.safetensors");
});

test("T4 ambiguous candidates require selection and each matched name has one choice", async () => {
  const env = await fixture();
  env.api.characterPreview = async () => ({
    matches: [], character_recognition: { matches: [], candidates: [character("alice_a", "爱丽丝"), character("alice_b", "爱丽丝")] },
  });
  env.view.scheduleAutoLoraPreview(); await env.view.runAutoLoraPreview(env.view._autoPreviewPending);
  assert.equal(env.view.state.characterMatches.length, 0);
  env.view.selectCharacter(env.view.state.characterCandidates[0]);
  env.view.selectCharacter(env.view.state.characterCandidates[1]);
  await env.view.submit();
  assert.deepEqual(plain(env.submissions[0].character_confirmations), ["alice_b"]);
});

test("T4 appearance defaults and toggles participate in the preview fingerprint", async () => {
  const env = await fixture({ character_recognition: { appearance_default: true } });
  const response = deferred();
  env.api.characterPreview = () => response.promise;
  assert.equal(env.view.state.includeCharacterAppearance, true);
  env.view.scheduleAutoLoraPreview();
  const pending = env.view.runAutoLoraPreview(env.view._autoPreviewPending);
  env.view.setCharacterAppearance(false);
  response.resolve({ matches: [], character_recognition: { matches: [character()], candidates: [] } });
  await pending;
  assert.equal(env.view.state.characterMatches.length, 0);
  assert.equal(env.view.state.characterPreviewReady, false);
});

test("T4 failed preview and overlong sources omit character confirmations", async () => {
  const env = await fixture();
  env.api.characterPreview = async () => { throw new Error("offline"); };
  env.view.scheduleAutoLoraPreview(); await env.view.runAutoLoraPreview(env.view._autoPreviewPending);
  await env.view.submit();
  assert.equal(Object.hasOwn(env.submissions[0], "character_confirmations"), false);
  env.view.state.job = null;
  env.view.state.params.prompt = "x".repeat(4001);
  env.view.scheduleAutoLoraPreview();
  await env.view.submit();
  assert.equal(Object.hasOwn(env.submissions[1], "character_confirmations"), false);
});

test("T4 a late preview cannot restore removed characters after cancellation", async () => {
  const env = await fixture(); const response = deferred();
  env.api.characterPreview = () => response.promise;
  env.view.scheduleAutoLoraPreview(); const pending = env.view.runAutoLoraPreview(env.view._autoPreviewPending);
  env.view.cancelAutoLoraPreview();
  response.resolve({ matches: [], character_recognition: { matches: [character()], candidates: [] } });
  await pending;
  assert.equal(env.view.state.characterMatches.length, 0);
});

test("T4 combined API preserves full original text and encodes character identifiers", async () => {
  const env = await workspace(); const calls = [];
  env.setFetch(async (url, options) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
    return { ok: true, headers: { get: () => "application/json" }, json: async () => ({ matches: [] }) };
  });
  await env.api.characterPreview({ prompt: "初音未来 在海边", source_prompt: "初音未来\n  在海边", family: "anima", include_character_appearance: true });
  await env.api.characterUpdate("alice_(wonderland)", { zh_names: ["爱丽丝"] });
  assert.equal(calls[0].url, "/api/v1/characters/preview");
  assert.equal(calls[0].body.source_prompt, "初音未来\n  在海边");
  assert.equal(calls[0].body.include_character_appearance, true);
  assert.equal(calls[1].url, "/api/v1/characters/alice_(wonderland)");
});

test("T4 character thumbnails reject external and executable image URLs", async () => {
  const env = await workspace(); const { characterThumbnailUrl } = await env.module("desktop_ui/js/character-ui.js");
  assert.equal(characterThumbnailUrl(character()), "/api/v1/characters/hatsune_miku/thumbnail");
  for (const thumbnail_url of ["https://external.test/image.jpg", "//external.test/image.png", "data:image/svg+xml,evil", "javascript:alert(1)", "/api/v1/characters/../secrets"]) {
    assert.equal(characterThumbnailUrl({ thumbnail_url }), "");
  }
});

test("T4 prompt diagnostics and quick draw render actual recognized characters", async () => {
  const env = await fixture();
  env.store.set("debugEnabled", true);
  env.view.state.result = { job: { meta: { prompt_debug: { raw_prompt: "初音未来" }, character_recognition: { matches: [character()], degraded: false } } } };
  assert.match(env.view.promptDebugCard().textContent, /初音未来/);
  assert.match(env.view.promptDebugCard().textContent, /hatsune_miku/);
  const { QuickDrawView } = await env.module("desktop_ui/js/views/quickdraw.js");
  const quick = new QuickDrawView(); quick.root = new Element();
  quick.state.result = { id: "image", image: { url: "/image.png" }, meta: { character_recognition: { matches: [character()] } } };
  quick.render();
  assert.match(quick.root.querySelector("#qd-character-tags").textContent, /初音未来/);
});

test("T4 the character library rejects stale search responses", async () => {
  const env = await workspace(); const { CharacterLibrary } = await env.module("desktop_ui/js/character-library.js");
  const library = new CharacterLibrary(); library.root = new Element();
  const first = deferred(), second = deferred();
  env.api.characterSearch = ({ q }) => q === "first" ? first.promise : second.promise;
  const old = library.search("first"), latest = library.search("second");
  second.resolve({ items: [character("furina", "芙宁娜")] }); await latest;
  first.resolve({ items: [character()] }); await old;
  assert.equal(library.items[0].tag, "furina");
});

test("T4 the character library inserts tags while preserving the existing generation draft", async () => {
  const env = await workspace(); const { CharacterLibrary } = await env.module("desktop_ui/js/character-library.js");
  const library = new CharacterLibrary();
  env.store.set("genParams", { family: "anima", params: { prompt: "at the beach" }, loras: new Map([["manual.safetensors", { strength_model: .6, strength_clip: .7 }]]) });
  library.insertCharacter(character());
  const replay = env.store.get("generationReplay");
  assert.equal(replay.prompt, "at the beach, hatsune_miku, vocaloid");
  assert.equal(replay.loras[0].id, "manual.safetensors");
  assert.equal(replay.loras[0].strength_clip, .7);
  assert.equal(env.window.location.hash, "#/generate");
});

test("T4 user Chinese names are saved without changing character tags", async () => {
  const env = await workspace(); const { CharacterLibrary } = await env.module("desktop_ui/js/character-library.js");
  const library = new CharacterLibrary(); library.root = new Element();
  const item = character(); library.items = [item]; let update;
  env.api.characterUpdate = async (tag, patch) => { update = { tag, patch }; return { ...item, ...patch, user_zh_names: patch.zh_names }; };
  await library.saveChineseNames(item, ["初音未来", "初音ミク"]);
  assert.deepEqual(plain(update), { tag: "hatsune_miku", patch: { zh_names: ["初音未来", "初音ミク"] } });
  assert.deepEqual(plain(library.items[0].user_zh_names), ["初音未来", "初音ミク"]);
});

test("T4 settings expose recognition controls without clearing any cache on render", async () => {
  const env = await workspace(); const { SettingsView } = await env.view("settings");
  const view = new SettingsView(); view.settings = { character_recognition: { enabled: true, appearance_default: false, base_url: "https://safebooru.donmai.us" } };
  env.api.characterClearCache = () => assert.fail("render must not mutate the cache");
  const root = new Element(); root.append(...view.sec_character_recognition());
  assert.equal(root.querySelector("#s-character-enabled").checked, true);
  assert.equal(root.querySelector("#s-character-appearance").checked, undefined);
  assert.ok(root.querySelector("#s-character-test"));
  assert.ok(root.querySelector("#s-character-clear"));
});

test("T4 history replay cannot reuse character confirmations from the previous prompt", async () => {
  const env = await fixture();
  env.view.scheduleAutoLoraPreview(); await env.view.runAutoLoraPreview(env.view._autoPreviewPending);
  env.view.state.includeCharacterAppearance = true;
  env.view.restoreGenerationParams({ prompt: "a landscape", auto_lora_confirmations: [], loras: [] });
  await env.view.submit();
  assert.equal(Object.hasOwn(env.submissions[0], "character_confirmations"), false);
  assert.deepEqual(plain(env.submissions[0].auto_lora_confirmations), []);
  assert.equal(env.submissions[0].include_character_appearance, false);
});

test("T4 regeneration restores recorded character choices and appearance preference", async () => {
  const env = await fixture();
  env.view.restoreGenerationParams({
    prompt: "Alice with white hair", loras: [], auto_lora_confirmations: [],
    character_confirmations: ["alice_a"], characters: [character("alice_a", "爱丽丝")],
    include_character_appearance: true,
  });
  await env.view.submit();
  assert.deepEqual(plain(env.submissions[0].character_confirmations), ["alice_a"]);
  assert.equal(env.submissions[0].include_character_appearance, true);
});

test("T4 cache clearing requires explicit confirmation and cancelling leaves data untouched", async () => {
  const env = await workspace(); const { SettingsView } = await env.view("settings");
  const view = new SettingsView(); let calls = 0;
  env.api.characterClearCache = async () => { calls++; };
  const dialog = view.confirmClearCharacterCache();
  assert.equal(view.confirmClearCharacterCache(), dialog);
  assert.equal(calls, 0);
  assert.match(env.document.body.textContent, /手动填写的中文名会保留/);
  env.document.body.querySelector("#character-cache-cancel").listeners.click();
  assert.equal(await dialog, false);
  assert.equal(calls, 0);
  assert.equal(env.document.body.querySelector("#character-cache-confirm"), null);
});

test("T4 cache clearing can retry a failure without duplicate requests", async () => {
  const env = await workspace(); const { SettingsView } = await env.view("settings");
  const view = new SettingsView(); let calls = 0;
  const next = deferred();
  env.api.characterClearCache = async (body) => {
    assert.deepEqual(plain(body), { confirm: true });
    if (++calls === 1) throw new Error("offline");
    return next.promise;
  };
  const dialog = view.confirmClearCharacterCache();
  const button = env.document.body.querySelector("#character-cache-confirm");
  await button.listeners.click();
  assert.equal(button.disabled, false);
  assert.match(env.document.body.textContent, /缓存未清空/);
  const pending = button.listeners.click();
  await button.listeners.click();
  assert.equal(calls, 2);
  next.resolve({ ok: true }); await pending;
  assert.equal(await dialog, true);
  assert.equal(env.document.body.querySelector("#character-cache-confirm"), null);
});

test("T4 quick draw and history replay carry actual characters including an empty selection", async () => {
  const env = await workspace();
  const { QuickDrawView } = await env.view("quickdraw");
  const quick = new QuickDrawView();
  quick.openAdvanced({ prompt: "初音未来", meta: {
    loras: [], character_recognition: { matches: [character()], appearance_requested: true },
  } });
  assert.deepEqual(plain(env.store.get("generationReplay").character_confirmations), ["hatsune_miku"]);
  assert.equal(env.store.get("generationReplay").include_character_appearance, true);
  const { HistoryView } = await env.view("history");
  const history = new HistoryView();
  history.preview({ prompt: "初音未来", metadata: { loras: [], character_recognition: { matches: [], appearance_requested: false } } });
  env.document.body.querySelector("#pv-reuse").listeners.click();
  assert.deepEqual(plain(env.store.get("generationReplay").character_confirmations), []);
  assert.equal(env.store.get("generationReplay").include_character_appearance, false);
});

test("T4 generation records backend character results for regeneration", async () => {
  const env = await fixture();
  await env.view.submit();
  env.view.onJobDone({ id: "job", status: "completed", image: { url: "/image.png" }, meta: {
    loras: [], character_recognition: { matches: [character("furina", "芙宁娜")], appearance_requested: true },
  } });
  assert.deepEqual(plain(env.view.state.lastParams.character_confirmations), ["furina"]);
  assert.equal(env.view.state.lastParams.include_character_appearance, true);
});

test("T4 character settings persist the source and both independent toggles", async () => {
  const env = await workspace(); const { SettingsView } = await env.view("settings");
  const view = new SettingsView(); view.root = new Element();
  const body = new Element(); body.setAttribute("id", "s-body");
  view.settings = { character_recognition: { base_url: "https://safebooru.donmai.us", enabled: false, appearance_default: true } };
  body.append(...view.sec_character_recognition()); view.root.append(body);
  let saved;
  env.api.saveSettings = async (patch) => { saved = patch; return patch; };
  await view.saveSection("character_recognition");
  assert.deepEqual(plain(saved), {
    character_recognition: { enabled: false, appearance_default: true,
      base_urls: ["https://safebooru.donmai.us", "https://danbooru.donmai.us"] },
  });
});

test("T4 a late character name save cannot replace another workbench tab", async () => {
  const env = await workspace(); const { CharacterLibrary } = await env.module("desktop_ui/js/character-library.js");
  const library = new CharacterLibrary(); library.root = new Element();
  const item = character(); library.items = [item];
  const response = deferred(); env.api.characterUpdate = () => response.promise;
  const pending = library.saveChineseNames(item, ["初音"]);
  library.deactivate();
  const nextTab = new Element(); nextTab.textContent = "发现";
  library.root.replaceChildren(nextTab);
  response.resolve({ ...item, zh_names: ["初音"] }); await pending;
  assert.equal(library.root.textContent, "发现");
});

test("T4 changing only appearance preserves explicit character and LoRA removals", async () => {
  const env = await fixture();
  env.view.scheduleAutoLoraPreview(); await env.view.runAutoLoraPreview(env.view._autoPreviewPending);
  env.view.removeCharacter("hatsune_miku");
  env.view.clearAutoLoraMatches();
  env.view.setCharacterAppearance(true);
  await env.view.runAutoLoraPreview(env.view._autoPreviewPending);
  await env.view.submit();
  assert.deepEqual(plain(env.submissions[0].character_confirmations), []);
  assert.deepEqual(plain(env.submissions[0].auto_lora_confirmations), []);
  assert.equal(env.submissions[0].include_character_appearance, true);
});

test("T4 character sources accept only the two official HTTPS roots for save and test", async () => {
  const env = await workspace(); const { SettingsView } = await env.view("settings");
  const view = new SettingsView(); view.root = new Element();
  const body = new Element(); body.setAttribute("id", "s-body");
  view.settings = { character_recognition: { enabled: true, base_url: "https://safebooru.donmai.us" } };
  body.append(...view.sec_character_recognition()); view.root.append(body);
  let saves = 0, probes = 0;
  env.api.saveSettings = async (patch) => { saves++; return patch; };
  env.api.characterTest = async () => { probes++; return { ok: true }; };
  const input = body.querySelector("#s-character-base-url");
  body.querySelector("#s-character-test").remove();
  for (const source of ["http://safebooru.donmai.us", "https://external.test", "https://danbooru.donmai.us/path", "https://danbooru.donmai.us?token=test"]) {
    input.value = source;
    await view.saveSection("character_recognition");
    await view.testCharacterConnection();
  }
  assert.equal(saves, 0);
  assert.equal(probes, 0);
  for (const source of ["https://safebooru.donmai.us/", "https://danbooru.donmai.us"]) {
    input.value = source;
    await view.saveSection("character_recognition");
    await view.testCharacterConnection();
  }
  assert.equal(saves, 2);
  assert.equal(probes, 2);
});

test("T4 character searches enforce the API 100-character boundary", async () => {
  const env = await workspace(); const { CharacterLibrary } = await env.module("desktop_ui/js/character-library.js");
  const library = new CharacterLibrary(); library.root = new Element(); let calls = 0;
  env.api.characterSearch = async () => { calls++; return { items: [] }; };
  library.render();
  assert.equal(library.root.querySelector("#characters-query").getAttribute("maxlength"), "100");
  await library.search("初".repeat(101));
  assert.equal(calls, 0);
  assert.match(library.root.textContent, /100/);
  await library.search("初".repeat(100));
  assert.equal(calls, 1);
});

test("T4 Chinese name editing rejects a seventeenth alias without silently dropping it", async () => {
  const env = await workspace(); const { CharacterLibrary } = await env.module("desktop_ui/js/character-library.js");
  const library = new CharacterLibrary(); library.root = new Element();
  const item = character(); library.items = [item]; library.editingTag = item.tag;
  let payload;
  env.api.characterUpdate = async (_tag, patch) => { payload = patch; return { ...item, ...patch }; };
  const names = Array.from({ length: 17 }, (_, index) => `中文名${index}`);
  await library.saveChineseNames(item, names);
  assert.equal(payload, undefined);
  assert.match(library.root.textContent, /16/);
  assert.equal(library.root.querySelector("#character-zh-input").value.split("，").length, 17);
  await library.saveChineseNames(item, names.slice(0, 16));
  assert.equal(payload.zh_names.length, 16);
});
