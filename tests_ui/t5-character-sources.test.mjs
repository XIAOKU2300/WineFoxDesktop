import test from "node:test";
import assert from "node:assert/strict";
import { workspace, Element } from "./support/workspace.mjs";

const primary = "https://danbooru.donmai.us";
const backup = "https://safebooru.donmai.us";

async function fixture() {
  const env = await workspace();
  const { SettingsView } = await env.view("settings");
  const view = new SettingsView();
  view.root = new Element();
  view.settings = { character_recognition: { base_urls: [primary, backup] } };
  view.root.append(...view.sec_character_recognition());
  return { ...env, view, $: (id) => view.root.querySelector(`#${id}`) };
}

test("T5 tests both official sources in preference order and displays each result", async () => {
  const { api, view, $ } = await fixture();
  let sent;
  api.characterTest = async (request) => {
    sent = Array.from(request.base_urls);
    return { ok: true, active_source: backup, sources: [
      { base_url: primary, ok: false, status_code: 403, reason: "forbidden" },
      { base_url: backup, ok: true, status_code: 200, reason: "" },
    ] };
  };
  await view.testCharacterConnection();
  assert.deepEqual(sent, [primary, backup]);
  assert.match($("s-character-active").textContent, /safebooru/);
  assert.equal($("s-character-sources").children.length, 2);
  assert.match($("s-character-sources").children[0].children[1].textContent, /403/);
  assert.match($("s-character-sources").children[1].children[1].textContent, /连接正常/);
});

test("T5 explains network failures and links to the proxy settings", async () => {
  const { api, view, $ } = await fixture();
  api.characterTest = async () => ({ ok: false, reason: "proxy_required" });
  let section;
  view.activateSection = (value) => { section = value; };
  await view.testCharacterConnection();
  const button = $("s-character-proxy");
  assert.ok(button);
  button.listeners.click();
  assert.equal(section, "lora");
});
