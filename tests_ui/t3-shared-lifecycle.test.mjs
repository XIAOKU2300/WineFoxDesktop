import test from "node:test";
import assert from "node:assert/strict";
import { workspace, deferred } from "./support/workspace.mjs";

test("T3 cancellation shares in-flight requests and stops polling only after success", async () => {
  const env = await workspace();
  const { JobLifecycle } = await env.module("desktop_ui/js/job-lifecycle.js");
  const response = deferred();
  let calls = 0;
  env.api.cancelJob = () => { calls++; return response.promise; };
  const poller = new JobLifecycle();
  poller.active.add("one");
  const first = poller.cancel("one");
  const second = poller.cancel("one");
  assert.equal(calls, 1);
  assert.equal(poller.active.has("one"), true);
  response.resolve({ cancelled: true });
  await Promise.all([first, second]);
  assert.equal(poller.active.has("one"), false);
});

test("T3 failed cancellation leaves the task observable and can be retried", async () => {
  const env = await workspace();
  const { JobLifecycle } = await env.module("desktop_ui/js/job-lifecycle.js");
  const poller = new JobLifecycle();
  poller.active.add("one");
  env.api.cancelJob = async () => { throw new Error("offline"); };
  await assert.rejects(poller.cancel("one"), /offline/);
  assert.equal(poller.active.has("one"), true);
  env.api.cancelJob = async () => ({ cancelled: true });
  await poller.cancel("one");
  assert.equal(poller.active.has("one"), false);
});

test("T3 versioned content consent is shared through settings", async () => {
  const env = await workspace({ consents: { adult_content: "adult-content-v1" } });
  const { ensureAdultConsent, hasAdultConsent } = await env.module("desktop_ui/js/adult-consent.js");
  assert.equal(hasAdultConsent({ consents: { adult_content: "adult-content-v0" } }), false);
  assert.equal(hasAdultConsent(env.store.get("settings")), true);
  assert.equal(await ensureAdultConsent(), true);
  assert.equal(env.document.body.children.length, 0);
});

test("T3 consent requires a checkbox and successful persistence before access", async () => {
  const env = await workspace({});
  const { ensureAdultConsent, hasAdultConsent } = await env.module("desktop_ui/js/adult-consent.js");
  const { ensureR18Consent } = await env.view("lora");
  let calls = 0;
  env.api.saveSettings = async (patch) => {
    calls++;
    if (calls === 1) throw new Error("offline");
    return patch;
  };
  const pending = ensureAdultConsent();
  const same = ensureR18Consent();
  assert.equal(pending, same);
  const check = env.document.body.querySelector("#adult-check");
  const accept = env.document.body.querySelector("#adult-accept");
  await accept.listeners.click();
  assert.equal(calls, 0);
  check.checked = true; check.listeners.change();
  await accept.listeners.click();
  assert.equal(hasAdultConsent(), false);
  assert.equal(env.document.body.children.length, 1);
  await accept.listeners.click();
  assert.equal(await pending, true);
  assert.equal(hasAdultConsent(), true);
  assert.equal(env.document.body.children.length, 0);
  assert.equal(await ensureR18Consent(), true);
  assert.equal(calls, 2);
});

test("T3 declining content consent does not persist acceptance", async () => {
  const env = await workspace({});
  const { ensureAdultConsent, hasAdultConsent } = await env.module("desktop_ui/js/adult-consent.js");
  env.api.saveSettings = async () => { assert.fail("decline must not write settings"); };
  const pending = ensureAdultConsent();
  env.document.body.querySelector("#adult-cancel").listeners.click();
  assert.equal(await pending, false);
  assert.equal(hasAdultConsent(), false);
});

test("T3 settings navigation consumes the requested section on entry and return", async () => {
  const env = await workspace({});
  const { SettingsView } = await env.view("settings");
  const view = new SettingsView();
  env.store.set("settingsSection", "ai_provider");
  assert.equal(view.consumeSectionRequest(), "ai_provider");
  assert.equal(env.store.get("settingsSection"), null);
  let activated;
  view.activateSection = (value) => { activated = value; };
  env.store.set("settingsSection", "comfyui");
  view.activate();
  assert.equal(activated, "comfyui");
  env.store.set("settingsSection", "__proto__");
  assert.equal(view.consumeSectionRequest(), null);
});

test("T3 wizard quick draw finishes onboarding before changing the route", async () => {
  const env = await workspace({});
  const { Wizard } = await env.view("wizard");
  const wizard = new Wizard();
  wizard.probeResult = { result: "ok" };
  wizard.completed = true;
  const finished = deferred();
  wizard.finish = () => finished.promise;
  const button = wizard.page_finish().find((node) => node.attrs?.id === "w-quickdraw");
  const pending = button.listeners.click();
  assert.equal(button.disabled, true);
  assert.equal(env.window.location.hash, "");
  finished.resolve();
  await pending;
  assert.equal(env.window.location.hash, "#/quickdraw");
});
