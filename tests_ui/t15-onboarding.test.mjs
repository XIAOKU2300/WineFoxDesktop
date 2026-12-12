import test from "node:test";
import assert from "node:assert/strict";
import { workspace, deferred, Element } from "./support/workspace.mjs";

const tick = async (times = 8) => { for (let i = 0; i < times; i++) await Promise.resolve(); };
const online = { result: "ok", steps: [{ status: "ok", detail: "服务可访问" }] };
const offline = { result: "fail", summary: "连接失败", steps: [{ status: "fail", detail: "连接失败" }] };
const catalog = {
  online: true, checkpoints: [{ id: "a" }], loras: [], nodes: [], families: [],
  workflows: [
    { id: "anima", label: "Anima", mode: "txt2img", family: "anima", compatible: true },
    { id: "slow", label: "高清", mode: "txt2img", family: "illustrious", compatible: true },
    { id: "fast", label: "快速", mode: "txt2img", family: "illustrious", compatible: true, preferred: true },
  ],
};

async function open(step, settings = {}) {
  const env = await workspace(settings);
  const root = new Element();
  root.attrs.id = "wizard-root";
  const page = new Element();
  page.append(root);
  env.document.querySelector = (selector) => page.querySelector(selector);
  env.document.querySelectorAll = (selector) => page.querySelectorAll(selector);
  const { Wizard } = await env.view("wizard");
  const wizard = new Wizard();
  const saved = [];
  env.api.saveSettings = async (patch) => { saved.push(JSON.parse(JSON.stringify(patch))); return patch; };
  env.api.probe = async () => online;
  env.api.catalog = async () => catalog;
  wizard.start();
  const go = (id) => { wizard.index = wizard.steps.findIndex((item) => item.id === id); wizard.render(); };
  if (step) { go(step); await tick(); }
  return { ...env, wizard, saved, go, root };
}

test("T15 returning to the connection step always runs a new check", async () => {
  const { api, wizard, go } = await open();
  const results = [offline, online];
  let calls = 0;
  api.probe = async () => results[calls++];
  go("probe");
  await tick();
  assert.equal(wizard.canNext(), false);
  go("comfyui");
  go("probe");
  await tick();
  assert.equal(calls, 2);
  assert.equal(wizard.canNext(), true);
});

test("T15 a failed check retries by itself and recovers once ComfyUI starts", async () => {
  const { api, wizard, timers, timerDelays, go, root } = await open();
  api.probe = async () => offline;
  go("probe");
  await tick();
  assert.ok(root.querySelector("#probe-retry"));
  assert.ok(root.querySelector(".wizard-install"), "没有 ComfyUI 时应给出安装入口");
  assert.equal(timerDelays.get(wizard.probeTimer), 5000);
  api.probe = async () => online;
  timers.get(wizard.probeTimer)();
  await tick();
  assert.equal(wizard.canNext(), true);
  assert.equal(wizard.probeTimer, null);
});

test("T15 a late answer for the previous address is discarded", async () => {
  const { api, wizard, go } = await open();
  const slow = deferred();
  api.probe = () => slow.promise;
  go("probe");
  go("comfyui");
  slow.resolve(online);
  await tick();
  assert.equal(wizard.probeResult, null);
});

test("T15 the certificate choice is saved where the backend reads it", async () => {
  const { wizard, saved } = await open("comfyui");
  wizard.data.server_address = "https://example.test";
  wizard.data.ssl_verify = false;
  await wizard.next();
  assert.deepEqual(saved.at(-1), { comfyui: { server_address: "https://example.test", ssl_verify: false }, tls: { verify: false } });
});

test("T15 a failed save keeps the current step", async () => {
  const { api, wizard } = await open("comfyui");
  wizard.data.server_address = "127.0.0.1:8188";
  api.saveSettings = async () => { throw new Error("磁盘已满"); };
  const index = wizard.index;
  await wizard.next();
  assert.equal(wizard.index, index);
});

test("T15 basic authentication stores both the user name and the password", async () => {
  const { api, wizard } = await open("auth");
  const secrets = [];
  api.setSecret = async (name, value) => { secrets.push([name, value]); };
  Object.assign(wizard.data, { auth_mode: "basic", username: "fox", password: "test-value" });
  await wizard.next();
  assert.deepEqual(secrets, [["comfyui_username", "fox"], ["comfyui_password", "test-value"]]);
});

test("T15 the chosen family and a matching workflow become the defaults", async () => {
  const { wizard, saved, go } = await open("probe", { defaults: { family: "illustrious", workflow: "slow" } });
  go("family");
  assert.equal(wizard.workflowId(), "slow");
  wizard.data.family = "anima";
  await wizard.next();
  assert.deepEqual(saved.at(-1), { defaults: { family: "anima", workflow: "anima" } });
});

test("T15 resources are never reported as ready without a connection", async () => {
  const { wizard } = await open();
  const text = wizard.page_assets().map((node) => node.textContent).join("");
  assert.match(text, /还没有连接 ComfyUI/);
  assert.doesNotMatch(text, /全部就绪/);
});

test("T15 legacy prompts are imported once and without sender data", async () => {
  const { api, wizard } = await open("migrate");
  const created = [];
  api.createFavorite = async (record) => { created.push(JSON.parse(JSON.stringify(record))); };
  const entries = {
    a: { title: "夜景", draw_prompt: "1girl, night", raw_prompt: "夜景", owner_user_id: "123" },
    b: { title: "重复", draw_prompt: "1girl, night" },
    c: { title: "空" },
  };
  wizard.data.legacy_file = { name: "saved.json", text: async () => JSON.stringify({ version: 1, entries }) };
  await wizard.next();
  assert.deepEqual(created, [{ note: "夜景", category: "旧版导入", prompt: "1girl, night" }]);
});

test("T15 the desktop shell polls for progress instead of waiting on a buffered stream", async () => {
  const env = await workspace();
  env.window.location.hostname = "winefox-panel.localhost";
  const { EnvSetupView } = await env.module("desktop_ui/js/setup.js");
  const view = new EnvSetupView();
  view.root = new Element();
  view.render = () => {};
  view.activeJobId = "job-1";
  env.api.setupJob = async () => ({
    id: "job-1", status: "running", profile: "bootstrap", runtime_message: "正在下载",
    current_item: { id: "PyTorch", kind: "pip", size: 50, done: 50, total: 100, percent: 50 },
    steps: [{ kind: "requirements", label: "安装 PyTorch 与依赖", status: "running" }],
  });
  view.subscribeJob("job-1");
  assert.equal(view.eventSource, null);
  env.timers.get(view.pollTimer)();
  await tick();
  assert.equal(view.currentItem.percent, 50);
  assert.match(view.jobStatusText(view.jobData), /正在下载 PyTorch · 50\.0%/);
  const panel = new Element();
  view.renderJobPanelInto(panel);
  assert.match(panel.textContent, /正在安装/);
});

test("T15 a finished job no longer shows its last download message", async () => {
  const env = await workspace();
  const { EnvSetupView } = await env.module("desktop_ui/js/setup.js");
  const view = new EnvSetupView();
  assert.equal(view.jobStatusText({ status: "success", runtime_message: "正在下载 a.zip", steps: [] }), "");
  assert.equal(view.jobStatusText({ status: "pending", runtime_message: "正在检测网络", steps: [] }), "正在检测网络");
});
