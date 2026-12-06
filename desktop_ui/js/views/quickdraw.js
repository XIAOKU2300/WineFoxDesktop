import { el, $, $$, ic, fmtRelative, parseDate, sanitizeName, sanitizeResourceName, loadingState, saveImageDialog, toast } from "../utils.js";
import { decorativeLine, revealResult } from "../paper-art.js";
import { api } from "../api.js";
import { store } from "../store.js";
import { JobLifecycle } from "../job-lifecycle.js";
import { ensureAdultConsent, hasAdultConsent } from "../adult-consent.js";
import { characterBadges, characterReplayParams } from "../character-ui.js";

export const QUICKDRAW_COPY = {
  title: "快速出图",
  checking: "正在检查出图环境",
  guideTitle: "完成以下设置后即可出图",
  comfyui: { label: "ComfyUI 已连接", missing: "尚未连接 ComfyUI", action: "去连接 ComfyUI", target: "comfyui" },
  checkpoint: { label: "模型已就绪", missing: "当前模型族没有可用模型", action: "去模型与环境", target: "models" },
  workflow: { label: "工作流已就绪", missing: "缺少可用的文生图工作流、节点或模型", action: "去模型与环境", target: "models" },
  promptAi: { label: "提示词 AI 已测试通过", missing: "提示词 AI 未启用或尚未测试通过", action: "去配置提示词 AI", target: "ai_provider" },
  aiHint: "未配置提示词 AI，中文描述效果可能不佳",
  aiSkip: "先跳过，用英文标签",
  settingsError: "设置读取失败，请重新检查",
  consent: "请先完成成人内容确认",
};

const list = (value) => Array.isArray(value) ? value : [];
const fitsFamily = (item, family) => !item.family || item.family === "any" || item.family === family;
const completeWorkflow = (item, family) => fitsFamily(item, family) &&
  ["txt2img", "any"].includes(item.mode) && item.valid !== false && item.compatible === true &&
  list(item.missing_nodes).length === 0 && list(item.missing_models).length === 0;
const readyCheckpoint = (item, family) => item.family === family && item.installed !== false &&
  !["missing", "incompatible"].includes(item.compat);

export function deriveQuickdrawReadiness({ comfyui = {}, catalog = {}, settings = {}, family, errors = {} } = {}) {
  const chosenFamily = family || settings.defaults?.family || "illustrious";
  const workflows = list(catalog.workflows).filter((item) => completeWorkflow(item, chosenFamily));
  const preferred = workflows.find((item) => item.id === settings.defaults?.workflow) || workflows[0];
  const checkpoints = list(catalog.checkpoints).filter((item) => readyCheckpoint(item, chosenFamily));
  const result = {
    comfyui: !errors.comfyui && (comfyui?.online ?? comfyui?.ok ?? comfyui?.connected) === true,
    checkpoint: !errors.catalog && checkpoints.some((item) => item.kind !== "unet" || list(item.workflow_ids).includes(preferred?.id)),
    workflow: !errors.catalog && workflows.length > 0,
    promptAi: !errors.settings && settings.ai_provider?.enabled === true && settings.ai_provider?.tested === true,
    workflowId: preferred?.id || "",
  };
  result.ready = !errors.settings && result.comfyui && result.checkpoint && result.workflow;
  result.checks = ["comfyui", "checkpoint", "workflow", "promptAi"].map((id) => ({
    id, ready: result[id], optional: id === "promptAi", ...QUICKDRAW_COPY[id],
  }));
  if (errors.settings) result.settingsError = QUICKDRAW_COPY.settingsError;
  return result;
}

function actualLoras(item) {
  const record = item?.job || item || {};
  const meta = record.meta || record.metadata || {};
  const values = meta.loras ?? meta.prompt_debug?.loras ?? meta.auto_lora?.loras;
  return Array.isArray(values) ? values : null;
}

function historyId(item) {
  const record = item?.job || item || {};
  return String(record.result?.history_id || record.image?.id || record.id || "");
}

function imageUrl(item) {
  return item?.url || item?.image?.url || item?.job?.image?.url || "";
}

function dimension(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 64 && number <= 4096 ? number : fallback;
}

export class QuickDrawView {
  constructor() {
    this.state = {
      prompt: "", checking: true, readiness: null, defaults: null,
      job: null, result: null, submitting: false, cancelling: false,
      history: [], generated24h: null, availableLoras: [], status: "", statusKind: "",
    };
    this.poller = new JobLifecycle(
      (job) => this.onJobUpdate(job), (job) => this.onJobDone(job),
      () => this.setStatus("进度暂时无法读取，正在重试", "warn"),
    );
    this.active = true;
    this.checkSerial = 0;
    this.auxSerial = 0;
    this.favoritePending = new Set();
  }

  async mount(container) {
    this.root = container;
    this.render();
    await this.activate();
  }

  async activate() {
    this.active = true;
    if (this.state.job) this.poller.watch(this.state.job.id);
    await this.checkReadiness();
    if (!this.active) return;
    if (!hasAdultConsent() && !this.state.readiness?.settingsError) {
      await ensureAdultConsent();
      if (this.active) this.renderComposer();
    }
    if (this.active) await this.loadExtras();
  }

  deactivate() {
    this.active = false;
    this._resultRevealCleanup?.();
    this.checkSerial++;
    this.auxSerial++;
    this.checkController?.abort();
    this.auxController?.abort();
    if (this.state.job) this.poller.stop(this.state.job.id);
    this.closePreview?.();
  }

  destroy() {
    this.deactivate();
    this.poller.dispose();
  }

  getDefaults() {
    const settings = this.freshSettings || store.get("settings") || {};
    const catalog = this.freshCatalog || store.get("catalog") || {};
    const configured = settings.defaults || {};
    const last = store.get("genParams") || {};
    const validLast = list(catalog.workflows).some((item) => item.id === last.workflow && completeWorkflow(item, last.family));
    const source = validLast ? last : configured;
    const family = source.family || configured.family || "illustrious";
    const workflows = list(catalog.workflows).filter((item) => completeWorkflow(item, family));
    const workflow = workflows.find((item) => item.id === source.workflow)?.id || workflows[0]?.id || "";
    return {
      mode: "txt2img", family, workflow,
      params: {
        width: dimension(source.params?.width ?? source.width, dimension(configured.width, 832)),
        height: dimension(source.params?.height ?? source.height, dimension(configured.height, 1216)),
      },
    };
  }

  async checkReadiness() {
    const serial = ++this.checkSerial;
    this.checkController?.abort();
    const controller = new AbortController();
    this.checkController = controller;
    this.state.checking = true;
    this.state.readiness = null;
    this.renderComposer();
    const results = await Promise.allSettled([
      api.comfyui({ signal: controller.signal }), api.catalog({ signal: controller.signal }), api.settings({ signal: controller.signal }),
    ]);
    if (serial !== this.checkSerial || !this.active) return null;
    const [connection, catalog, settings] = results;
    const errors = {};
    ["comfyui", "catalog", "settings"].forEach((key, index) => {
      if (results[index].status !== "fulfilled") errors[key] = true;
    });
    this.freshCatalog = catalog.status === "fulfilled" ? catalog.value || {} : {};
    this.freshSettings = settings.status === "fulfilled" ? settings.value || {} : {};
    if (catalog.status === "fulfilled") store.set("catalog", this.freshCatalog);
    if (settings.status === "fulfilled") store.set("settings", this.freshSettings);
    this.state.defaults = this.getDefaults();
    this.state.readiness = deriveQuickdrawReadiness({
      comfyui: connection.status === "fulfilled" ? connection.value : {},
      catalog: this.freshCatalog,
      settings: { ...this.freshSettings, defaults: { ...this.freshSettings.defaults, workflow: this.state.defaults.workflow } },
      family: this.state.defaults.family, errors,
    });
    this.state.checking = false;
    this.renderComposer();
    return this.state.readiness;
  }

  async loadExtras() {
    const serial = ++this.auxSerial;
    this.auxController?.abort();
    const controller = new AbortController();
    this.auxController = controller;
    const options = { signal: controller.signal };
    const results = await Promise.allSettled([
      api.history({ limit: 8, status: "completed" }, options), api.historyStats(options),
      api.loraLibraryList(this.state.defaults?.family || this.getDefaults().family, options),
    ]);
    if (serial !== this.auxSerial || !this.active) return;
    const [history, stats, library] = results;
    this.state.history = history.status === "fulfilled" ? list(history.value?.items) : [];
    this.state.historyError = history.status !== "fulfilled";
    this.state.generated24h = stats.status === "fulfilled" && Number.isFinite(stats.value?.generated_24h) ? stats.value.generated_24h : null;
    this.state.availableLoras = library.status === "fulfilled" ? list(library.value?.items).filter((item) =>
      (item.state === "installed" || item.installed === true) && item.state !== "quarantined" && !item.quarantined && !item.disabled) : [];
    this.state.libraryError = library.status !== "fulfilled";
    this.renderStats();
    this.renderHistory();
  }

  render() {
    if (!this.root) return;
    this.root.classList.add("quickdraw-view");
    this.root.replaceChildren(
      el("header", { class: "qd-header" }, [
        el("h1", { class: "h1" }, QUICKDRAW_COPY.title),
        el("div", { id: "qd-stats", class: "qd-stats", "aria-label": "出图统计" }),
      ]),
      el("section", { id: "qd-composer", class: "qd-composer", "aria-label": "快速生成" }),
      el("div", { class: "qd-workspace" }, [
        el("section", { class: "qd-main", "aria-labelledby": "qd-result-title" }, [
          el("div", { class: "qd-section-head" }, [
            el("h2", { id: "qd-result-title" }, "生成结果"),
            el("span", { id: "qd-result-state", class: "text-xs text-muted" }),
          ]),
          el("div", { id: "qd-result", class: "qd-result" }),
        ]),
        el("aside", { class: "qd-recent", "aria-labelledby": "qd-history-title" }, [
          el("div", { class: "qd-section-head" }, [
            el("h2", { id: "qd-history-title" }, "最近生成"),
            el("a", { class: "qd-text-link", href: "#/history" }, "全部历史"),
          ]),
          el("div", { id: "qd-history", class: "qd-history" }),
        ]),
      ]),
    );
    this.renderStats();
    this.renderComposer();
    this.renderResult();
    this.renderHistory();
  }

  renderStats() {
    $("#qd-stats", this.root)?.replaceChildren(
      el("span", {}, [el("b", { id: "qd-count" }, this.state.generated24h ?? "—"), "24 小时生图"]),
      el("span", {}, [el("b", { id: "qd-lora-count" }, this.state.libraryError ? "—" : this.state.availableLoras.length), "可用 LoRA"]),
    );
  }

  navigate(target) {
    if (target === "models") window.location.hash = "#/models";
    else {
      store.set("settingsSection", target);
      window.location.hash = "#/settings";
    }
  }

  recheckButton() {
    return el("button", { id: "qd-recheck", class: "btn btn-sm", type: "button", onclick: async () => {
      await this.checkReadiness();
      if (this.active) this.loadExtras();
    } }, [ic("refresh"), "重新检查"]);
  }

  renderComposer() {
    const region = $("#qd-composer", this.root);
    if (!region) return;
    const s = this.state;
    if (s.checking) {
      region.replaceChildren(loadingState(QUICKDRAW_COPY.checking, { compact: true }));
      return;
    }
    if (!s.readiness?.ready) {
      region.replaceChildren(el("div", { id: "qd-guide", class: "qd-guide" }, [
        el("div", { class: "qd-section-head" }, [el("h2", {}, QUICKDRAW_COPY.guideTitle), this.recheckButton()]),
        s.readiness?.settingsError ? el("p", { class: "text-danger", role: "alert" }, s.readiness.settingsError) : null,
        el("ul", { class: "qd-checks" }, list(s.readiness?.checks).map((check) => el("li", { class: check.ready ? "is-ready" : "" }, [
          ic(check.ready ? "check" : check.optional ? "info" : "warn"),
          el("span", {}, check.ready ? check.label : check.missing),
          check.optional ? el("span", { class: "text-xs text-muted" }, "可选") : null,
          !check.ready ? el("button", { class: "btn btn-sm", type: "button", onclick: () => this.navigate(check.target) }, [
            check.action, decorativeLine("underline", "qd-guide-arrow"),
          ]) : null,
        ]))),
      ]));
      return;
    }
    if (!hasAdultConsent()) {
      region.replaceChildren(el("div", { class: "qd-consent-row" }, [
        el("span", {}, QUICKDRAW_COPY.consent),
        el("button", { class: "btn", type: "button", onclick: async () => {
          await ensureAdultConsent();
          if (this.active) this.renderComposer();
        } }, "查看并确认"),
      ]));
      return;
    }
    const input = el("input", {
      id: "qd-prompt", class: "input", type: "text", maxlength: "4000", autocomplete: "off",
      "aria-label": "画面描述", placeholder: "描述你想画的画面", value: s.prompt,
    });
    input.addEventListener("input", () => { s.prompt = input.value; });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation?.();
      return s.job ? this.cancel() : this.submit();
    });
    const form = el("form", { id: "qd-form", class: `qd-form${s.submitting ? " is-sending" : ""}`, onsubmit: (event) => {
      event.preventDefault();
      return s.job ? this.cancel() : this.submit();
    } }, [
      input,
      el("button", {
        id: "qd-submit", class: "btn btn-primary", type: "submit",
        disabled: s.submitting || s.cancelling,
      }, [ic(s.job ? "x" : "play"), s.cancelling ? "取消中…" : s.job ? "取消" : s.submitting ? "提交中…" : "生成"]),
      decorativeLine("underline", "qd-send-line"),
    ]);
    region.replaceChildren(form,
      ...(!s.readiness.promptAi && !this.aiHintSkipped ? [el("div", { id: "qd-ai-hint", class: "qd-ai-hint" }, [
        ic("info"), el("span", {}, QUICKDRAW_COPY.aiHint),
        el("button", { id: "qd-ai-configure", class: "qd-text-link", type: "button", onclick: () => this.navigate("ai_provider") }, QUICKDRAW_COPY.promptAi.action),
        el("button", { id: "qd-ai-skip", class: "qd-text-link", type: "button", onclick: () => { this.aiHintSkipped = true; this.renderComposer(); } }, QUICKDRAW_COPY.aiSkip),
      ])] : []),
      el("p", { id: "qd-status", class: `qd-status ${s.statusKind}`, role: "status", hidden: !s.status }, s.status),
    );
  }

  setStatus(message, kind = "") {
    this.state.status = message;
    this.state.statusKind = kind;
    const node = $("#qd-status", this.root);
    if (node) { node.textContent = message; node.className = `qd-status ${kind}`; node.hidden = !message; }
  }

  async submit() {
    const s = this.state;
    if (s.job || s.submitting || s.checking || !s.readiness?.ready) return;
    const prompt = String(s.prompt || "").trim();
    if (!prompt || [...prompt].length > 4000) {
      this.setStatus(prompt ? "提示词不能超过 4000 字" : "请填写画面描述", "warn");
      $("#qd-prompt", this.root)?.focus();
      return;
    }
    s.submitting = true;
    this.renderComposer();
    try {
      if (!await ensureAdultConsent() || !this.active) return;
      const defaults = s.defaults || this.getDefaults();
      const payload = { prompt, mode: "txt2img", family: defaults.family, workflow: defaults.workflow, ...defaults.params };
      const job = await api.submitJob(payload);
      this.lastPayload = payload;
      s.job = job;
      s.result = null;
      this.setStatus("");
      this.renderResult();
      if (this.active) this.poller.watch(job.id);
    } catch (error) {
      this.setStatus("提交失败：" + error.message, "err");
    } finally {
      s.submitting = false;
      if (this.active) this.renderComposer();
    }
  }

  async cancel() {
    const s = this.state;
    if (!s.job || s.cancelling) return;
    const id = s.job.id;
    s.cancelling = true;
    this.renderComposer();
    try {
      await this.poller.cancel(id);
      if (s.job?.id === id) {
        s.job = null;
        store.setJobTally(0, 0);
        this.setStatus("已取消本地等待");
        this.renderResult();
      }
    } catch (error) {
      this.setStatus("取消失败：" + error.message, "err");
    } finally {
      s.cancelling = false;
      if (this.active) this.renderComposer();
    }
  }

  onJobUpdate(job) {
    if (this.state.job?.id !== job.id) return;
    this.state.job = job;
    store.setJobTally(job.queue_position || 0, job.status === "running" ? 1 : 0);
    if (this.active) this.renderResult();
  }

  onJobDone(job) {
    if (this.state.job?.id !== job.id) return;
    this.state.job = null;
    store.setJobTally(0, 0);
    store.set("historyDirty", true);
    if (job.status === "completed" && job.image?.url) {
      this.state.result = { ...this.lastPayload, ...job };
      this.setStatus("生成完成");
    } else this.setStatus(job.error || (job.status === "cancelled" ? "任务已取消" : "任务未完成"), job.status === "failed" ? "err" : "warn");
    if (this.active) {
      this.renderComposer();
      this.renderResult();
      this.loadExtras();
    }
  }

  renderResult() {
    const region = $("#qd-result", this.root);
    if (!region) return;
    this._resultRevealCleanup?.();
    const { job, result } = this.state;
    if (!result) this._resultRevealUrl = null;
    const label = $("#qd-result-state", this.root);
    if (label) label.textContent = job ? job.status === "running" ? "生成中" : "排队中" : result ? "已完成" : "待命";
    if (job) {
      const started = parseDate(job.created_at);
      const seconds = started ? Math.max(0, Math.floor((Date.now() - started.getTime()) / 1000)) : 0;
      const percent = typeof job.progress === "number" ? Math.max(0, Math.min(100, Math.round(job.progress * 100))) : null;
      const stage = job.status === "running" ? "正在生成图片" : ["preparing", "preprocessing"].includes(job.status) ? "正在整理提示词" : "等待 ComfyUI 执行";
      region.replaceChildren(el("div", { class: "qd-wait", role: "status" }, [
        decorativeLine("tail", "qd-wait-art wf-line-waiting"),
        el("span", { class: "wfx-loading-label" }, stage),
        el("div", { class: "qd-progress", role: "progressbar", "aria-label": "生成进度", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": percent }, [
          el("i", { style: `width:${percent ?? 0}%` }),
        ]),
        el("div", { class: "qd-job-metrics" }, [
          el("span", {}, `已等待 ${seconds} 秒`),
          job.queue_position != null ? el("span", {}, `队列第 ${job.queue_position} 位`) : null,
          percent != null ? el("span", {}, `${percent}%`) : null,
        ]),
      ]));
      return;
    }
    if (!result || !imageUrl(result)) {
      const failed = this.state.statusKind === "err";
      region.replaceChildren(el("div", { class: `qd-empty${failed ? " is-failed" : ""}` }, [
        decorativeLine(failed ? "cross" : "empty", failed ? "qd-failure-art" : "qd-empty-art"),
        el("span", {}, failed ? this.state.status : "等待新的画面"),
      ]));
      return;
    }
    const recordedLoras = actualLoras(result);
    const loras = recordedLoras || [];
    const meta = result.meta || result.metadata || {};
    const warnings = [...new Set([...list(meta.prompt_warnings), ...list(meta.prompt_debug?.warnings)])];
    const image = el("img", { src: imageUrl(result), alt: result.prompt || "生成图片" });
    const preview = el("button", { id: "qd-image-open", type: "button", class: "qd-image", "aria-label": "预览生成图片", onclick: () => this.preview(result) }, [image]);
    region.replaceChildren(
      preview,
      el("div", { class: "qd-result-foot" }, [
        el("div", { class: "qd-result-actions" }, [
          el("button", { id: "qd-save", class: "btn btn-sm", type: "button", onclick: () => this.saveResult(result) }, [ic("download"), "保存"]),
          el("button", { id: "qd-preview", class: "icon-btn", type: "button", title: "预览图片", "aria-label": "预览图片", onclick: () => this.preview(result) }, [ic("eye")]),
          el("button", { id: "qd-favorite", class: "btn btn-sm", type: "button", disabled: this.favoritePending.has(historyId(result)), onclick: () => this.toggleFavorite(result) }, [ic(result.favorite ? "favFill" : "fav"), result.favorite ? "取消收藏" : "收藏"]),
          el("button", { id: "qd-open-advanced", class: "btn btn-sm", type: "button", onclick: () => this.openAdvanced(result) }, [ic("gen"), "在高级生成中打开"]),
        ]),
        el("div", { class: "qd-lora-tags", "aria-label": "实际使用的 LoRA" }, loras.length
          ? loras.map((item) => el("span", { class: "badge", title: sanitizeResourceName(item.name || item.id) }, [
            ic("wand"), sanitizeName(item.label || item.character || item.name || item.id),
            Number.isFinite(item.strength_model ?? item.strength) ? ` ${Number(item.strength_model ?? item.strength).toFixed(2)}` : "",
          ]))
          : [el("span", { class: "text-xs text-muted" }, recordedLoras ? "本次未使用 LoRA" : "暂无 LoRA 记录")]),
        characterBadges(meta.character_recognition || meta.prompt_debug?.character_recognition, "qd-character-tags"),
        el("p", { class: "qd-result-prompt" }, result.prompt || ""),
        ...warnings.map((warning) => el("p", { class: "qd-status warn" }, warning)),
      ]),
    );
    if (this._resultRevealUrl !== imageUrl(result)) {
      this._resultRevealUrl = imageUrl(result);
      this._resultRevealCleanup = revealResult(image, preview);
    }
  }

  renderHistory() {
    const region = $("#qd-history", this.root);
    if (!region) return;
    region.replaceChildren(...(this.state.history.length ? this.state.history.map((item) =>
      el("article", { class: "qd-history-item" }, [
        el("button", { class: "qd-history-image", type: "button", "aria-label": `查看 ${item.prompt || "历史图片"}`, onclick: () => this.preview(item) }, [
          item.image?.url ? el("img", { src: item.image.url, alt: "", loading: "lazy" }) : ic("image"),
        ]),
        el("div", { class: "qd-history-info" }, [
          el("button", { class: "qd-history-prompt", type: "button", onclick: () => { this.state.result = item; this.renderResult(); } }, item.prompt || "未填写提示词"),
          el("span", { class: "text-xs text-muted" }, fmtRelative(item.created_at)),
          el("div", { class: "qd-history-actions" }, [
            el("button", { class: "icon-btn", type: "button", title: "保存图片", "aria-label": "保存图片", onclick: () => this.saveResult(item) }, [ic("download")]),
            el("button", { class: "icon-btn", type: "button", title: item.favorite ? "取消收藏" : "收藏", "aria-label": item.favorite ? "取消收藏" : "收藏", disabled: this.favoritePending.has(historyId(item)), onclick: () => this.toggleFavorite(item) }, [ic(item.favorite ? "favFill" : "fav")]),
          ]),
        ]),
      ])) : [el("p", { class: "text-sm text-muted qd-history-empty" }, this.state.historyError ? "近期记录暂时无法读取" : "暂无生成记录")]));
  }

  async toggleFavorite(item) {
    const id = historyId(item);
    if (!id || this.favoritePending.has(id)) return;
    this.favoritePending.add(id);
    this.renderResult();
    this.renderHistory();
    try {
      const next = !item.favorite;
      if (next) await api.favoriteHistory(id);
      else await api.unfavoriteHistory(id);
      item.favorite = next;
      for (const row of this.state.history) if (historyId(row) === id) row.favorite = next;
      if (historyId(this.state.result) === id) this.state.result.favorite = next;
      store.set("favoritesDirty", true);
      store.set("historyDirty", true);
      toast(next ? "已加入收藏" : "已取消收藏");
    } catch (error) { toast("收藏失败：" + error.message, "err"); }
    finally {
      this.favoritePending.delete(id);
      if (this.active) { this.renderResult(); this.renderHistory(); }
    }
  }

  async saveResult(item) {
    try {
      const response = await saveImageDialog(imageUrl(item), `winefox_${historyId(item) || "image"}.png`);
      if (response.ok) toast("已保存图片");
      else if (!response.cancelled) toast("保存失败，请重试", "err");
    } catch (error) { toast("保存失败：" + error.message, "err"); }
  }

  openAdvanced(item = this.state.result) {
    if (!item) return;
    const record = item.job || item;
    const values = actualLoras(item);
    const defaults = this.lastPayload || this.state.defaults || {};
    const meta = record.meta?.prompt_debug || record.metadata || {};
    store.set("generationReplay", {
      prompt: record.prompt || "", mode: "txt2img",
      family: record.family || meta.family || defaults.family,
      workflow: record.workflow || meta.workflow || defaults.workflow,
      width: record.width || defaults.width || defaults.params?.width,
      height: record.height || defaults.height || defaults.params?.height,
      seed: record.seed,
      loras: list(values).map((value) => ({ ...value, id: value.name || value.id })),
      ...(values && !values.length ? { auto_lora_confirmations: [] } : {}),
      ...characterReplayParams(record.meta?.character_recognition || record.meta?.prompt_debug?.character_recognition || record.metadata?.character_recognition),
    });
    this.closePreview?.();
    window.location.hash = "#/generate";
  }

  preview(item) {
    if (!imageUrl(item)) return;
    this.closePreview?.();
    const previousFocus = document.activeElement;
    const overlay = el("div", { class: "overlay preview-overlay qd-preview-overlay open", role: "dialog", "aria-modal": "true", "aria-label": "图片预览" });
    const closeButton = el("button", { class: "icon-btn", type: "button", "aria-label": "关闭预览" }, [ic("x")]);
    const close = () => {
      overlay.remove();
      document.removeEventListener("keydown", onKey);
      previousFocus?.focus();
      this.closePreview = null;
    };
    const onKey = (event) => {
      if (event.key === "Escape") { event.preventDefault(); close(); }
      if (event.key !== "Tab") return;
      const controls = $$("button", overlay);
      if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1)?.focus(); }
      else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0]?.focus(); }
    };
    overlay.append(el("div", { class: "modal" }, [
      el("div", { class: "modal-head" }, [el("h3", {}, "图片预览"), closeButton]),
      el("div", { class: "qd-preview-image" }, [el("img", { src: imageUrl(item), alt: item.prompt || "生成图片" })]),
      el("div", { class: "modal-foot" }, [
        el("button", { class: "btn", type: "button", onclick: () => this.saveResult(item) }, [ic("download"), "保存"]),
        el("button", { class: "btn", type: "button", onclick: () => this.openAdvanced(item) }, [ic("gen"), "在高级生成中打开"]),
      ]),
    ]));
    closeButton.addEventListener("click", close);
    overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
    document.addEventListener("keydown", onKey);
    this.closePreview = close;
    document.body.append(overlay);
    closeButton.focus();
  }
}
