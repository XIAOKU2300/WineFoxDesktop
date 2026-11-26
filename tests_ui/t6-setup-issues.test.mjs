import test from "node:test";
import assert from "node:assert/strict";
import { workspace, Element } from "./support/workspace.mjs";

async function setup() {
  const env = await workspace();
  const { EnvSetupView } = await env.module("desktop_ui/js/setup.js");
  const view = new EnvSetupView();
  view.root = new Element();
  view.render = () => {};
  view.openJob = () => {};
  return { ...env, view };
}

test("T6 a directory selected for an existing installation is submitted with the job", async () => {
  const { api, view } = await setup();
  view.selectedRoot = "D:\\chosen\\ComfyUI";
  view.profile = "minimal";
  view.plan = { profile: "minimal", steps: [{ kind: "bridge" }] };
  let request;
  api.setupStartJob = async (payload) => { request = payload; return { id: "job" }; };
  await view.startInstall();
  assert.equal(request.root, view.selectedRoot);
});

test("T6 the selected runtime mirror is saved before restarting the failed job", async () => {
  const { api, view } = await setup();
  view.activeJobId = "failed-job";
  const calls = [];
  api.setupSetMirrorPreference = async (host) => { calls.push(host); return { preferred_host: host }; };
  api.setupRetryJob = async (id) => { calls.push(id); return { id: "retry-job" }; };
  await view.retryJob("www.python.org");
  assert.deepEqual(calls, ["www.python.org", "failed-job"]);
});

test("T6 failed jobs expose mirror retry and log actions", async () => {
  const { view } = await setup();
  const node = view.renderJobActions({ status: "failed", steps: [{ status: "failed", kind: "python_runtime" }] });
  assert.ok(node.querySelector("#setup-retry-mirror"));
  assert.ok(node.querySelector("#setup-job-log"));
});
