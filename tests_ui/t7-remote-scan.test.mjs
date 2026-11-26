import test from "node:test";
import assert from "node:assert/strict";
import { workspace, Element } from "./support/workspace.mjs";

test("T7 remote settings disable disk scanning with an explanation", async () => {
  const env = await workspace();
  const { SettingsView } = await env.view("settings");
  const view = new SettingsView();
  view.root = new Element();
  view.settings = { comfyui_location: { kind: "remote" } };
  view.root.append(...view.sec_lora());
  const button = view.root.querySelector("#s-lora-scan");
  assert.equal(button.disabled, true);
  assert.match(button.getAttribute("title"), /以服务器为准/);
  env.api.loraScanLocal = () => assert.fail("must not request a scan");
  await view.scanLocalLoras(button);
});

test("T7 the workbench explains hidden local LoRAs and refreshes on a connection change", async () => {
  const env = await workspace();
  const { LoraLibraryView } = await env.view("lora");
  const view = new LoraLibraryView();
  view.root = new Element();
  env.api.loraLibraryList = async () => ({
    items: [], comfyui_location: { kind: "remote" }, inventory_online: true,
    hidden_local: [{ filename: "local.safetensors" }],
    remote_items: [{ filename: "remote.safetensors" }],
  });
  await view.load();
  const panel = view.libraryPanel();
  assert.match(panel.querySelector("summary").textContent, /已隐藏 1 个/);
  assert.match(panel.querySelector("details").textContent, /local.safetensors/);
  assert.equal(view.items[0].readOnly, true);
  let reloaded = 0;
  view.load = async () => { reloaded++; };
  env.store.invalidateModelCatalog();
  view.activate();
  assert.equal(reloaded, 1);
});

test("T7 detected diffusion models render an unsupported badge without duplicating supported UNETs", async () => {
  const env = await workspace();
  const { ModelsView } = await env.view("models");
  const view = new ModelsView();
  const anima = { kind: "unet", name: "anima.safetensors", compat: "ready", supported: true };
  const qwen = { kind: "unet", name: "qwen.safetensors", supported: false,
    warning: "已检测到，当前版本暂不支持此模型族" };
  const models = view.primaryModels({ checkpoints: [anima], diffusion_models: [anima, qwen] });
  assert.equal(models.length, 2);
  const list = view.checkpointList(models);
  assert.match(list.children[1].textContent, /qwen\.safetensors.*暂不支持/);
});
