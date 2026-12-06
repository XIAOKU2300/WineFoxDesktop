/* WineFox Desktop — 生成页
 * 布局：左（模型族/工作流/LoRA/队列）｜中（画布，拖放）｜右（参数）
 * 支持 txt2img / img2img；任务轮询 running 1s / queued 2s / 错误退避至 10s。
 */
import { el, $, $$, ic, esc, svgEl, sanitizeName, sanitizeResourceName, fmtRelative, loadingState, copyText, STATUS_META, toast, downloadUrl, saveImageDialog } from "../utils.js";
import { decorativeLine, revealResult, slideMode } from "../paper-art.js";
import { api } from "../api.js";
import { JobLifecycle } from "../job-lifecycle.js";
import { store } from "../store.js";
import { characterName, characterTags, characterThumb, CHARACTER_SOURCES, characterDegradedMessage, characterReplayParams } from "../character-ui.js";

const STEPS_OPTS = [16, 20, 24, 28, 32, 40];
const CFG_OPTS = [3.5, 5, 6, 7, 8, 10, 12];
const SAMPLERS = ["euler", "euler_ancestral", "dpmpp_2m", "dpmpp_2m_sde", "dpmpp_3m_sde", "uni_pc"];
const SCHEDULERS = ["normal", "karras", "exponential", "sgm_uniform", "simple"];
const LORA_PREVIEW_WAIT_MS = 3000;
const LORA_MATCH_PROMPT_LIMIT = 2000;
const LORA_SOURCE_PROMPT_LIMIT = 4000;
const LORA_SOURCE_LABELS = { manual: "手动选择", confirmed: "预览确认", auto_exact: "自动精确匹配", none: "未应用" };
const LORA_REASON_LABELS = {
  no_candidates: "没有匹配候选", ambiguous: "存在同名候选，需要确认",
  disabled: "LoRA 已禁用或隔离", not_in_inventory: "不在 ComfyUI 列表",
  family_mismatch: "模型族不符",
};

export class GenerateView {
  constructor() {
    const defaults = store.get("settings")?.defaults || {};
    this.poller = new JobLifecycle(
      (job) => this.onJobUpdate(job),
      (job) => this.onJobDone(job),
      (err) => this.onJobError(err),
    );
    this.state = {
      mode: "txt2img",
      // 默认模型族跟随设置（向导/设置页配置的 defaults.family），此前硬编码
      // anima 会与设置的 illustrious 脱节，还会连带选错初始工作流。
      family: defaults.family || "anima",
      workflow: defaults.workflow || "",
      params: { width: defaults.width || 832, height: defaults.height || 1216 },
      loras: new Map(),
      refImage: null,   // { url, width, height }
      job: null,
      result: null,     // 最近完成结果 { job, url }
      seed: -1,
      workflowOverrides: false,
      loraExpanded: false,
      loraQuery: "",
      loraVisible: 40,
      autoLoraMatches: [], // 生成前自动匹配预览：提交时作为 auto_lora_confirmations
      autoLoraBusy: false,
      autoLoraPreviewReady: false,
      autoLoraPreviewDirty: false,
      characterMatches: [],
      characterCandidates: [],
      characterPreviewReady: false,
      characterRecognition: null,
      includeCharacterAppearance: store.get("settings")?.character_recognition?.appearance_default === true,
      waitingForLora: false,
      catalogRefreshing: false,
      submitting: false,
      cancelling: false,
    };
    store.set("genParams", this.state);
    this.loraStrengths = store.get("loraStrengths") || new Map();
    store.set("loraStrengths", this.loraStrengths);
    this.root = null;
    this.loraObserver = null;
    this.loraFallbackTarget = null;
    this.loraFallbackHandler = null;
    this.loraPageFrame = null;
    this._autoPreviewTimer = null;
    this.active = true;
  }

  async mount(container) {
    this.root = container;
    if (!store.get("catalog")) {
      try { store.set("catalog", await api.catalog()); } catch { /* 离线可用 */ }
    }
    const cat = store.get("catalog") || { families: [], checkpoints: [], loras: [], workflows: [] };
    this.syncWorkflow(this.state.family, this.state.mode);
    this.render();
    this.consumeHistoryReplay();
  }

  async activate() {
    this.active = true;
    if (!this.characterAppearanceEdited) {
      this.state.includeCharacterAppearance = store.get("settings")?.character_recognition?.appearance_default === true;
    }
    if (!store.get("catalog")) {
      this.state.catalogRefreshing = true;
      const button = $("#g-submit", this.root);
      if (button) { button.disabled = true; button.replaceChildren(ic("refresh"), "正在更新 LoRA…"); }
      try {
        const catalog = await api.catalog();
        store.set("catalog", catalog);
        const available = new Set((catalog.loras || []).map((item) => item.name || item.id));
        for (const name of this.state.loras.keys()) {
          if (!available.has(name)) this.state.loras.delete(name);
        }
      } catch { /* 连接暂时不可用时仍可编辑提示词。 */ }
      finally {
        this.state.catalogRefreshing = false;
        if (this.active && this.root?.isConnected) {
          this.syncWorkflow();
          this.render();
        }
      }
    }
    if (this.active && this.root?.isConnected) {
      if (!this.consumeHistoryReplay()) this.scheduleAutoLoraPreview();
      this.refreshPromptAiWarning();
    }
  }

  deactivate() {
    this.active = false;
    this._resultRevealCleanup?.();
    this._modeSlideCleanup?.();
    this.cancelAutoLoraPreview();
    this.state.autoLoraPreviewReady = false;
    this.state.characterPreviewReady = false;
    this._autoPreviewContext = null;
  }

  render() {
    const root = this.root;
    this.teardownLoraPagination();
    this._canvasZoomCleanup?.();
    this._resultRevealCleanup?.();
    this._modeSlideCleanup?.();
    root.classList.add("generate-view");
    root.innerHTML = "";
    root.append(el("div", { class: "gen" }, [this.leftPanel(), this.centerPanel(), this.rightPanel()]));
    this.afterMount();
  }

  /* ============ 左栏：模型族 / 工作流 / LoRA ============ */
  leftPanel() {
    const cat = store.get("catalog") || {};
    const families = cat.families?.length ? cat.families : [{ id: "anima", label: "Anima" }, { id: "illustrious", label: "Illustrious" }];
    const workflows = (cat.workflows || []).filter((w) =>
      (!w.mode || w.mode === this.state.mode || w.mode === "any") &&
      (!w.family || w.family === "any" || w.family === this.state.family));
    const loras = this.familyLoras(cat.loras || []);

    return el("aside", { class: "gen-panel gen-left", "aria-label": "生成导航" }, [
      el("div", { class: "panel-head" }, [ic("model"), esc("模型与工作流")]),
      el("div", { class: "panel-body" }, [
        el("div", { class: "field" }, [
          el("label", { for: "g-family" }, "模型族"),
          el("select", { id: "g-family", class: "select" }, families.map((f) =>
            el("option", { value: f.id, selected: this.state.family === f.id }, esc(f.label)))),
        ]),
        el("div", { class: "field" }, [
          el("label", { for: "g-workflow" }, `工作流 · ${workflows.length} 个可用`),
          el("select", { id: "g-workflow", class: "select" }, workflows.length
            ? workflows.map((w) => el("option", { value: w.id, selected: this.state.workflow === w.id }, esc(`[${w.family || "通用"}] ${w.label}`)))
            : [el("option", { value: "" }, "默认（后端选择）")]),
        ]),
        el("div", { class: "divider" }),
        el("div", { class: "lora-heading" }, [
          el("button", {
            class: "lora-disclosure", id: "g-lora-toggle", type: "button",
            "aria-expanded": this.state.loraExpanded ? "true" : "false",
            "aria-controls": "g-lora-drawer",
            "aria-label": `${this.state.loraExpanded ? "收起" : "展开"} LoRA 列表`,
          }, [
            el("span", { class: "lora-chevron", "aria-hidden": "true" }),
            el("span", {}, "LoRA"),
            el("span", { class: "lora-total", id: "g-lora-total" }, this.loraCountText(loras.length)),
          ]),
          el("button", { class: "icon-btn", id: "g-reset-lora", type: "button", title: "重置已选 LoRA", "aria-label": "重置已选 LoRA", disabled: !this.state.loras.size }, [ic("x")]),
          el("button", { class: "icon-btn", id: "g-refresh-loras", type: "button", title: "刷新 LoRA 列表", "aria-label": "刷新 LoRA 列表" }, [ic("refresh")]),
        ]),
        this.loraDrawer(loras),
        el("div", { class: "divider" }),
        el("div", { class: "stack-2" }, [
          el("label", { class: "text-sm", style: "font-weight:600" }, "队列"),
          el("div", { id: "g-queue", class: "text-xs text-muted" }, "—"),
        ]),
      ]),
    ]);
  }

  loraCountText(total) {
    const selected = this.state.loras.size;
    return selected ? `${selected} 已选 · ${total}` : String(total);
  }

  familyLoras(loras) {
    const family = this.state.family;
    return (loras || []).filter((lora) => {
      const value = String(lora?.family || "any").toLowerCase();
      return value === "any" || !value || value === family;
    });
  }

  /* 工作流与「模型族 + 模式」保持一致。
   * 旧版三处各自为政（挂载/切模式/切族），任一场景漏掉族匹配时，
   * 状态里的 workflow id 就会指向另一族的工作流——而 <select> 在状态
   * 不匹配任何选项时会默认显示第一项，界面看着选上了、实际提交的
   * 是过期 id，生成直接失败，用户必须手动再点一次工作流才恢复。
   * 统一收敛到这里：优先当前族 + 当前模式的组合，其次任意族同模式。 */
  syncWorkflow(family = this.state.family, mode = this.state.mode) {
    const s = this.state;
    const workflows = (store.get("catalog")?.workflows || []).filter((w) =>
      !w.mode || w.mode === mode || w.mode === "any");
    const fits = (list) => list.some((w) => w.id === s.workflow);
    const familyWorkflows = workflows.filter((w) =>
      !w.family || w.family === "any" || w.family === family);
    if (!fits(familyWorkflows) || !fits(workflows)) {
      s.workflow = familyWorkflows.find((w) => w.preferred)?.id || familyWorkflows[0]?.id || "";
    }
    return s.workflow;
  }

  normalizeLoraSearch(value) {
    return String(value ?? "")
      .normalize("NFKC")
      .toLocaleLowerCase("zh-CN")
      .replace(/[\\/_.-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  loraSearchText(lora) {
    const values = [];
    const append = (value) => {
      if (Array.isArray(value)) value.forEach(append);
      else if (value != null && value !== "") values.push(String(value));
    };
    for (const key of ["id", "name", "label", "character", "aliases", "tags", "normalized_key", "normalizedKey", "trigger_words"]) {
      append(lora?.[key]);
    }
    return this.normalizeLoraSearch(values.join(" "));
  }

  filteredLoras(loras) {
    const query = this.normalizeLoraSearch(this.state.loraQuery);
    if (!query) return loras;
    const terms = query.split(" ").filter(Boolean);
    return loras.filter((lora) => {
      const haystack = this.loraSearchText(lora);
      const compactHaystack = haystack.replace(/\s+/g, "");
      return terms.every((term) => haystack.includes(term) || compactHaystack.includes(term.replace(/\s+/g, "")));
    });
  }

  loraDrawer(loras) {
    const filtered = this.filteredLoras(loras);
    return el("section", {
      class: "lora-drawer", id: "g-lora-drawer",
      hidden: !this.state.loraExpanded,
      "aria-label": "LoRA 选择器",
    }, [
      el("div", { class: "lora-search" }, [
        ic("search", { "aria-hidden": "true" }),
        el("input", {
          id: "g-lora-search", class: "input", type: "search",
          value: this.state.loraQuery, autocomplete: "off",
          placeholder: "搜索名称、角色或中文别名…",
          "aria-label": "搜索 LoRA 名称、角色或别名",
        }),
        el("button", {
          class: "lora-search-clear", id: "g-lora-search-clear", type: "button",
          hidden: !this.state.loraQuery, title: "清除搜索", "aria-label": "清除 LoRA 搜索",
        }, [ic("x")]),
      ]),
      el("div", { class: "lora-result-meta", id: "g-lora-result-meta", role: "status", "aria-live": "polite" },
        this.loraResultLabel(loras.length, filtered.length)),
      el("div", {
        class: "lora-list", id: "g-lora-list", role: "list",
        tabindex: "0", "aria-label": "LoRA 列表",
      }, this.loraListContent(loras, filtered)),
    ]);
  }

  loraResultLabel(total, filtered) {
    if (!total) return "尚未检测到 LoRA";
    return this.state.loraQuery ? `匹配 ${filtered} / ${total} 项` : `${total} 项 · 可搜索中文别名`;
  }

  loraListContent(loras, filtered = this.filteredLoras(loras)) {
    if (!loras.length) {
      return [el("p", { class: "lora-empty text-xs text-muted" }, "未检测到 LoRA（可在「LoRA」工作台查看状态）")];
    }
    if (!filtered.length) {
      return [el("p", { class: "lora-empty text-xs text-muted" }, "没有匹配项，换一个名称、角色名或别名试试。")];
    }
    const visible = filtered.slice(0, this.state.loraVisible);
    const nodes = visible.map((lora) => this.loraChip(lora));
    if (visible.length < filtered.length) {
      nodes.push(el("div", { class: "lora-sentinel", id: "g-lora-sentinel" }, [
        loadingState("正在载入更多 LoRA", { compact: true }),
      ]));
    }
    return nodes;
  }

  renderLoraResults() {
    const list = $("#g-lora-list", this.root);
    if (!list) return;
    this.teardownLoraPagination();
    const loras = this.familyLoras(store.get("catalog")?.loras || []);
    const filtered = this.filteredLoras(loras);
    list.replaceChildren(...this.loraListContent(loras, filtered));
    const meta = $("#g-lora-result-meta", this.root);
    if (meta) meta.textContent = this.loraResultLabel(loras.length, filtered.length);
    const clear = $("#g-lora-search-clear", this.root);
    if (clear) clear.hidden = !this.state.loraQuery;
    const reset = $("#g-reset-lora", this.root);
    if (reset) reset.disabled = !this.state.loras.size;
    this.updateLoraCount(loras.length);
    if (this.state.loraExpanded) this.setupLoraPagination();
  }

  updateLoraCount(total = this.familyLoras(store.get("catalog")?.loras || []).length) {
    const count = $("#g-lora-total", this.root);
    if (count) count.textContent = this.loraCountText(total);
  }

  setupLoraPagination() {
    this.teardownLoraPagination();
    const list = $("#g-lora-list", this.root);
    const sentinel = $("#g-lora-sentinel", this.root);
    if (!list || !sentinel || !this.state.loraExpanded) return;

    if (typeof IntersectionObserver === "function") {
      this.loraObserver = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) this.loadMoreLoras();
      }, { root: list, rootMargin: "72px 0px", threshold: 0.01 });
      this.loraObserver.observe(sentinel);
      return;
    }

    this.loraFallbackTarget = list;
    this.loraFallbackHandler = () => {
      if (list.scrollHeight - list.scrollTop - list.clientHeight <= 72) this.loadMoreLoras();
    };
    list.addEventListener("scroll", this.loraFallbackHandler, { passive: true });
  }

  teardownLoraPagination() {
    this.loraObserver?.disconnect();
    this.loraObserver = null;
    if (this.loraFallbackTarget && this.loraFallbackHandler) {
      this.loraFallbackTarget.removeEventListener("scroll", this.loraFallbackHandler);
    }
    this.loraFallbackTarget = null;
    this.loraFallbackHandler = null;
  }

  loadMoreLoras() {
    if (this.loraPageFrame != null) return;
    this.loraObserver?.disconnect();
    this.loraPageFrame = requestAnimationFrame(() => {
      this.loraPageFrame = null;
      const loras = this.familyLoras(store.get("catalog")?.loras || []);
      const filtered = this.filteredLoras(loras);
      if (this.state.loraVisible >= filtered.length) return;
      const list = $("#g-lora-list", this.root);
      const sentinel = $("#g-lora-sentinel", this.root);
      if (!list || !sentinel) return;
      const start = this.state.loraVisible;
      const end = Math.min(start + 40, filtered.length);
      sentinel.before(...filtered.slice(start, end).map((lora) => this.loraChip(lora)));
      this.state.loraVisible = end;
      if (end >= filtered.length) {
        this.teardownLoraPagination();
        sentinel.remove();
      } else {
        this.setupLoraPagination();
      }
    });
  }

  loraChip(l) {
    const id = l.id ?? l.name;
    const label = sanitizeResourceName(l.name || l.label || id) || "未命名 LoRA";
    const active = this.state.loras.has(id);
    const aliases = [l.character, ...(Array.isArray(l.aliases) ? l.aliases : []), ...(Array.isArray(l.tags) ? l.tags : [])].filter(Boolean);
    const btn = el("button", {
      type: "button", class: "lora-chip",
      "aria-pressed": active ? "true" : "false",
      title: esc(aliases.length ? `${label} · ${aliases.join("、")}` : label),
    }, [
      el("span", { class: "l-name" }, esc(label)),
      el("span", { class: "l-strength" }, active ? this.loraStrengthState(l).strength_model.toFixed(2) : "—"),
    ]);
    btn.addEventListener("click", () => {
      const active = this.state.loras.has(id);
      if (active) {
        this.state.loras.delete(id);
      } else {
        if (this.state.loras.size >= 3) {
          toast("最多同时选择 3 个 LoRA", "warn");
          return;
        }
        this.state.loras.set(id, { ...l, label, ...this.loraStrengthPayload(l) });
      }
      this.renderLoraResults();
      this.scheduleAutoLoraPreview();
    });
    const copy = el("button", {
      type: "button", class: "icon-btn lora-copy",
      title: "复制完整 LoRA 名称", "aria-label": `复制 ${label}`,
    }, [ic("copy")]);
    copy.addEventListener("click", async () => {
      try {
        await copyText(label);
        toast("LoRA 名称已复制", "ok");
      } catch {
        toast("无法访问剪贴板", "warn");
      }
    });
    return el("div", { class: "lora-chip-row", role: "listitem" }, [
      btn, copy, active ? this.loraStrengthControls(l) : null,
    ]);
  }

  loraStrengthKey(item) {
    return String(item.name || item.id || item.filename || item.key || "").replace(/\\/g, "/");
  }

  loraStrengthDefaults(item) {
    const valid = (value, fallback) => typeof value !== "boolean" && Number.isFinite(Number(value))
      && Number(value) > 0 && Number(value) <= 1.5 ? Number(value) : fallback;
    const strength_model = valid(item.strength_model ?? item.strength, .75);
    return { strength_model, strength_clip: valid(item.strength_clip, strength_model), linked: true };
  }

  loraStrengthState(item) {
    return this.loraStrengths.get(this.loraStrengthKey(item)) || this.loraStrengthDefaults(item);
  }

  loraStrengthPayload(item) {
    const value = this.loraStrengthState(item);
    return { strength: value.strength_model, strength_model: value.strength_model, strength_clip: value.strength_clip };
  }

  setLoraStrength(item, field, value) {
    const defaults = this.loraStrengthDefaults(item);
    const next = { ...this.loraStrengthState(item) };
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0 || number > 1.5) {
      Object.assign(next, next.linked ? defaults : { [field]: defaults[field] });
      toast("强度需大于 0 且不超过 1.5，已恢复默认值", "info");
    } else {
      next[field] = number;
      if (next.linked) next.strength_model = next.strength_clip = number;
    }
    this.loraStrengths.set(this.loraStrengthKey(item), next);
  }

  setLoraStrengthLinked(item, linked) {
    const next = { ...this.loraStrengthState(item), linked };
    if (linked) next.strength_clip = next.strength_model;
    this.loraStrengths.set(this.loraStrengthKey(item), next);
  }

  resetLoraStrength(item) {
    this.loraStrengths.set(this.loraStrengthKey(item), this.loraStrengthDefaults(item));
  }

  loraStrengthControls(item) {
    const label = sanitizeResourceName(item.label || item.character || item.name || item.id) || "LoRA";
    const control = el("div", { class: "lora-strength-controls" });
    const rows = [];
    const range = (field, title, primary = false) => {
      const input = el("input", {
        class: primary ? "lora-strength-range" : `lora-${field}-range`,
        type: "range", min: "0", max: "1.5", step: "0.05",
        value: this.loraStrengthState(item)[field], "aria-label": `${label} ${title}`,
      });
      const output = el("output", { class: "lora-strength-value" }, this.loraStrengthState(item)[field].toFixed(2));
      rows.push({ field, input, output, primary });
      input.addEventListener("input", (event) => {
        this.setLoraStrength(item, field, event.target.value);
        sync();
      });
      return el("label", { class: "lora-strength-line" }, [
        el("span", { class: "text-xs" }, title), input, output,
      ]);
    };
    const reset = el("button", {
      class: "icon-btn lora-strength-reset", type: "button", title: "恢复默认", "aria-label": `${label} 恢复默认`,
    }, [ic("refresh")]);
    reset.addEventListener("click", () => { this.resetLoraStrength(item); sync(); });
    const linked = el("input", { type: "checkbox", checked: this.loraStrengthState(item).linked, "aria-label": `${label} 联动调整` });
    linked.addEventListener("change", (event) => { this.setLoraStrengthLinked(item, event.target.checked); sync(); });
    const details = el("details", { class: "lora-strength-advanced" }, [
      el("summary", {}, "高级"),
      el("label", { class: "check" }, [linked, el("span", { class: "box" }, [ic("check")]), el("span", {}, "联动调整")]),
      range("strength_model", "模型强度"),
      range("strength_clip", "CLIP 强度"),
    ]);
    control.append(
      el("div", { class: "lora-strength-main" }, [range("strength_model", "强度", true), reset]),
      details,
    );
    function sync() {
      const value = this.loraStrengthState(item);
      linked.checked = value.linked;
      rows.forEach(({ field, input, output, primary }) => {
        input.value = String(value[field]);
        input.setAttribute("aria-valuetext", value[field].toFixed(2));
        input.disabled = !primary && field === "strength_clip" && value.linked;
        output.textContent = value[field].toFixed(2);
      });
      const chipValue = control.parentNode?.querySelector(".l-strength");
      if (chipValue) chipValue.textContent = value.strength_model.toFixed(2);
    }
    sync = sync.bind(this);
    sync();
    return control;
  }

  /* ============ 中栏：画布 ============ */
  centerPanel() {
    const s = this.state;
    const result = s.result;
    let content;
    if (s.job) {
      content = [
        el("div", { class: "gen-wait" }, [
          el("div", { class: "gen-wait-art wf-line-waiting", "aria-hidden": "true" }, [
            decorativeLine("moon", "gen-wait-moon"),
            decorativeLine("mountains", "gen-wait-mountains"),
            decorativeLine("tail", "gen-wait-tail"),
          ]),
          el("b", {}, s.job.status === "running" ? "正在生成…" : "排队中…"),
          el("span", {}, s.job.status === "running" ? "墨色正在画布上汇聚" : "前方还有任务，稍候片刻"),
        ]),
        this.progressCard(),
      ];
    } else if (this._canvasFailureMessage) {
      content = [
        el("div", { class: "canvas-placeholder canvas-failure", role: "status" }, [
          decorativeLine("cross", "canvas-failure-art"),
          el("b", {}, "生成失败"),
          el("span", {}, this._canvasFailureMessage),
        ]),
      ];
    } else if (result) {
      const img = el("img", { class: "canvas-img", src: result.url, alt: "生成结果预览" });
      img.addEventListener("click", () => {
        if (this.canvasZoom?.moved) { this.canvasZoom.moved = false; return; }
        this.previewResult();
      });
      content = [img];
    } else if (s.mode === "img2img" && !s.refImage) {
      content = [
        el("div", { class: "canvas-placeholder" }, [
          ic("upload"),
          el("b", {}, "拖入参考图，或点击选择"),
          el("span", {}, "支持 PNG / JPG / WebP，将作为图生图的起点"),
        ]),
      ];
    } else if (s.mode === "img2img" && s.refImage) {
      const ref = el("img", { class: "canvas-img", src: s.refImage.url, alt: "参考图" });
      ref.addEventListener("click", () => {
        if (this.canvasZoom?.moved) { this.canvasZoom.moved = false; return; }
        this.previewRefImage();
      });
      content = [ref];
    } else {
      content = [
        el("div", { class: "canvas-placeholder" }, [
          decorativeLine("empty", "canvas-empty-art"),
          el("b", {}, "画布"),
          el("span", {}, "填写提示词后点击「开始生成」；结果会显示在这里并进入历史"),
        ]),
      ];
    }
    return el("section", { class: "gen-panel gen-center", "aria-label": "画布" }, [
      el("div", { class: "canvas-wrap" }, [
        // 画布尺寸只看 canvas-scroll（容器查询），调试卡片/LoRA 面板/提交条
        // 都在容器外占行 —— 下方内容再多也只是压缩画布，按钮不会被挤出画面。
        el("div", { class: "canvas-scroll" }, [
          el("div", { class: "canvas-area", id: "canvas-area", tabindex: "0", role: "img" }, [
            ...content,
            decorativeLine("corners", "canvas-corners"),
            svgEl("0 0 180 260", '<path d="M5 5H175V255H5Z" pathLength="1" vector-effect="non-scaling-stroke"/>',
              { class: "canvas-drag-line", "aria-hidden": "true", focusable: "false", preserveAspectRatio: "none" }),
          ]),
        ]),
        this.promptDebugCard(),
        this.promptWarningsPanel(),
        this.loraSuggestionPanel(),
        this.autoLoraPanel(),
        el("div", { class: "gen-actions gen-submit-bar" }, [
          el("button", { class: "btn btn-primary", id: "g-submit", type: "button", disabled: !!s.job || s.submitting || s.catalogRefreshing }, [
            s.mode === "img2img" ? ic("wand") : ic("play"),
            esc(s.job ? "生成中…" : s.catalogRefreshing ? "正在更新 LoRA…" : s.waitingForLora ? "正在匹配 LoRA…" : s.submitting ? "提交中…" : "开始生成"),
          ]),
          el("button", { class: "btn btn-sm", id: "g-cancel", type: "button", hidden: !s.job }, "取消"),
          ...this.resultActions(),
          el("span", { class: "queue-info", id: "g-queue-mini" }, this.queueInfoText()),
        ]),
      ]),
    ]);
  }

  progressCard() {
    const j = this.state.job;
    const meta = STATUS_META[j.status] || STATUS_META.queued;
    return el("div", { class: "gen-progress", role: "status", "aria-live": "polite" }, [
      el("div", { class: "gp-row" }, [
        el("span", { class: "gp-state" }, [
          el("span", { class: "gp-dots", "aria-hidden": "true" }, [el("i"), el("i"), el("i")]),
          esc(meta.label),
        ]),
        el("span", { class: "gp-pct" }, esc(j.progress ? `${Math.round(j.progress * 100)}%` : "")),
      ]),
      el("div", { class: "progress" + (j.progress ? "" : " indeterminate") }, [el("i", { style: j.progress ? `width:${Math.round(j.progress * 100)}%` : "" })]),
    ]);
  }

  promptWarningsPanel() {
    const meta = this.state.job?.meta || this.state.result?.job?.meta || {};
    const warnings = [...new Set([...(meta.prompt_warnings || []), ...(meta.prompt_debug?.warnings || [])])];
    return el("div", {
      id: "g-prompt-warnings", class: "gen-prompt-warnings", hidden: !warnings.length, role: "status",
    }, warnings.map((warning) => el("p", {}, warning)));
  }

  /* 调试模式（连点 Logo 10 次开启）下展示提示词处理全貌：
   * 原文 → 清理后 → 转译最终 prompt / 负面词，以及来源（llm/fallback）与告警。 */
  promptDebugCard() {
    if (!store.get("debugEnabled")) return null;
    const s = this.state;
    const dbg = s.job?.meta?.prompt_debug || s.result?.job?.meta?.prompt_debug;
    if (!dbg) return null;
    const rows = [
      ["原始输入", dbg.raw_prompt],
      ["清理后（去 seed/标记）", dbg.cleaned_prompt],
      ["最终正向 prompt", dbg.final_prompt],
      ["最终负面 prompt", dbg.negative_prompt],
      ["实际采样", dbg.sampling],
      ["转译来源", `${dbg.source === "llm" ? "LLM 转译" : "未转译（原文直出）"} · ${dbg.family || "—"}`],
    ];
    if (Array.isArray(dbg.matches) && dbg.matches.length) {
      rows.push(["LoRA/角色匹配", dbg.matches.map((m) => `${m.kind}:${m.value}`).join("、")]);
    }
    if (Array.isArray(dbg.loras) && dbg.loras.length) {
      rows.push(["应用 LoRA", dbg.loras.map((l) => {
        const model = l.strength_model ?? l.strength;
        const clip = l.strength_clip ?? model;
        return `${l.name}${model != null ? ` · 模型 ${Number(model).toFixed(2)} / CLIP ${Number(clip).toFixed(2)}` : ""}`;
      }).join("、")]);
    }
    const autoLora = dbg.auto_lora || s.job?.meta?.auto_lora || s.result?.job?.meta?.auto_lora;
    if (autoLora) {
      const source = autoLora.source || "none";
      rows.push(["LoRA 来源", `${LORA_SOURCE_LABELS[source] || "未应用"}（${source}）`]);
      const reasons = Array.isArray(autoLora.reasons) ? autoLora.reasons : [];
      const reasonTexts = reasons.map((reason) => typeof reason === "string"
        ? LORA_REASON_LABELS[reason] || reason
        : reason.reason_text || LORA_REASON_LABELS[reason.reason] || "").filter(Boolean);
      if (autoLora.reason_text || autoLora.reason) {
        reasonTexts.unshift(autoLora.reason_text || LORA_REASON_LABELS[autoLora.reason] || autoLora.reason);
      }
      if (reasonTexts.length) rows.push(["未应用原因", [...new Set(reasonTexts)].join("；")]);
      if (autoLora.suggestions?.length) {
        rows.push(["待确认 LoRA", autoLora.suggestions.map((item) => item.character || item.name || item.key).filter(Boolean).join("、")]);
      }
    }
    if (dbg.lora_injection) {
      rows.push(["实际注入词", (dbg.lora_injection.applied || []).join(", ")]);
      if (dbg.lora_injection.omitted?.length) {
        rows.push(["按本次要求省略", dbg.lora_injection.omitted.map((item) => item.tag).join(", ")]);
      }
    }
    if (Array.isArray(dbg.warnings) && dbg.warnings.length) {
      rows.push(["告警", dbg.warnings.join("；")]);
    }
    const characters = dbg.character_recognition || s.job?.meta?.character_recognition || s.result?.job?.meta?.character_recognition;
    if (characters) {
      if (characters.matches?.length) rows.push(["识别角色", characters.matches.map((item) =>
        `${characterName(item)} · ${characterTags(item)} · ${CHARACTER_SOURCES[item.source] || "角色资料"}`).join("；")]);
      if (characters.applied_appearance?.length) rows.push(["补全外貌", characters.applied_appearance.join(", ")]);
      if (characters.degraded) rows.push(["角色识别状态", characterDegradedMessage(characters)]);
    }
    return el("div", { class: "gen-debug", id: "g-prompt-debug" }, [
      el("div", { class: "gen-debug-head" }, [
        el("b", {}, "提示词处理详情（调试）"),
        el("button", {
          class: "btn btn-sm", type: "button", title: "复制最终正向 prompt",
          onclick: () => { void copyText(dbg.final_prompt || "").then(() => toast("已复制最终 prompt", "ok")); },
        }, [ic("copy"), esc("复制")]),
      ]),
      ...rows.map(([label, value]) =>
        el("div", { class: "gen-debug-row" }, [
          el("span", { class: "gen-debug-label" }, esc(label)),
          el("span", { class: "gen-debug-val" }, esc(value || "—")),
        ])),
    ]);
  }

  /* 结果操作按钮：仅当画布里有图（生成结果或 img2img 参考图）时出现在“开始生成”旁 */
  resultActions() {
    const s = this.state;
    const isRef = s.mode === "img2img" && s.refImage && !s.result;
    if (!s.result && !isRef) return [];
    return [
      el("span", { class: "bar-sep", "aria-hidden": "true" }),
      el("button", { class: "btn btn-sm", type: "button", id: "g-regen", disabled: isRef, title: "恢复上次提示词并重新生成", "aria-label": "重新生成" }, [ic("refresh"), esc("重生成")]),
      el("button", { class: "btn btn-sm", type: "button", id: "g-zoom", disabled: isRef, title: "放大预览生成结果", "aria-label": "放大预览" }, [ic("eye"), esc("放大")]),
      el("button", { class: "btn btn-sm", type: "button", id: "g-save", disabled: isRef }, [ic("download"), esc("保存")]),
      el("button", { class: "btn btn-sm", type: "button", id: "g-fav", disabled: isRef }, [ic("fav"), esc("收藏")]),
      el("button", { class: "btn btn-sm", type: "button", id: "g-copy", disabled: isRef }, [ic("copy"), esc("复制")]),
      isRef ? el("button", { class: "btn btn-sm btn-danger", type: "button", id: "g-clearref" }, "移除参考图") : null,
    ];
  }

  queueInfoText() {
    const s = this.state;
    // 任务进行中优先展示实时队列/进度，结束后回落到最近结果的 seed 与时间。
    if (s.job) return this.queueStatusText();
    const autoMatches = s.result?.job?.meta?.auto_lora?.matches || [];
    const autoLabel = autoMatches.map((match) => match.character || match.key).filter(Boolean).join("、");
    return s.result ? `${autoLabel ? `LoRA ${autoLabel} · ` : ""}seed ${s.result.job.seed ?? "—"} · ${fmtRelative(s.result.job.created_at)}` : "";
  }

  /* 左栏「队列」与提交栏的实时状态。旧版只写了初始「—」，之后无人更新，
   * 排队位置与进度对用户完全不可见。 */
  queueStatusText() {
    const j = this.state.job;
    if (!j) return "队列空闲";
    if (j.status === "running") {
      const pct = Number(j.progress);
      return Number.isFinite(pct) && pct > 0 ? `生成中 · ${Math.min(100, Math.round(pct * 100))}%` : "生成中…";
    }
    if (j.status === "queued" || j.status === "recovering") {
      const pos = Number(j.queue_position);
      return Number.isFinite(pos) && pos > 1 ? `排队中 · 前方 ${pos - 1} 个任务` : "排队中";
    }
    return (STATUS_META[j.status] || STATUS_META.queued).label;
  }

  renderQueueStatus() {
    const queue = $("#g-queue", this.root);
    if (queue) queue.textContent = this.queueStatusText();
    const mini = $("#g-queue-mini", this.root);
    if (mini) mini.textContent = this.queueInfoText();
  }

  /* ============ 生成前自动匹配预览 + 用户移除 ============ */
  loraSuggestionPanel() {
    const suggestions = this.state.result?.job?.meta?.auto_lora?.suggestions || [];
    if (!suggestions.length) return null;
    return el("section", { class: "auto-lora-panel lora-suggestions", "aria-label": "可能匹配的 LoRA" }, suggestions.map((item) =>
      el("div", { class: "auto-lora-row" }, [
        el("span", { class: "grow text-sm" }, `检测到可能的角色 LoRA：${item.character || item.name || item.key || "未命名"}`),
        el("button", {
          class: "btn btn-sm", type: "button", disabled: !!this.state.job || this.state.submitting,
          onclick: () => this.redrawWithLoraSuggestion(item),
        }, [ic("refresh"), "用它重画"]),
      ])));
  }

  async redrawWithLoraSuggestion(item) {
    const s = this.state;
    if (s.job || s.submitting || s.catalogRefreshing) return;
    const name = item.name || item.lora_name || item.lora || item.filename;
    if (!name) return;
    const last = s.lastParams || {};
    this.cancelAutoLoraPreview();
    Object.assign(s.params, {
      prompt: last.prompt ?? s.params.prompt,
      negative: last.negative_prompt ?? s.params.negative,
      width: last.width || s.params.width, height: last.height || s.params.height,
    });
    s.family = last.family || s.family;
    s.mode = last.mode || s.mode;
    s.workflow = last.workflow || s.workflow;
    s.seed = -1;
    s.loras.clear();
    s.loras.set(name, {
      ...item,
      label: item.character || name,
      ...this.loraStrengthPayload({ ...item, name }),
    });
    s.autoLoraMatches = [];
    s.autoLoraPreviewReady = false;
    s.autoLoraPreviewDirty = false;
    this.render();
    await this.submit();
  }

  autoLoraPanel() {
    const s = this.state;
    let panel;
    if (s.autoLoraBusy) {
      panel = el("section", { class: "auto-lora-panel", id: "g-autolora-panel", "aria-live": "polite" }, [
        el("div", { class: "auto-lora-hint text-xs text-muted" }, "正在匹配提示词中的 LoRA…"),
      ]);
      return panel;
    }
    const matches = s.autoLoraMatches;
    if (!matches.length) {
      return el("section", { class: "auto-lora-panel", id: "g-autolora-panel", hidden: true, "aria-live": "polite" });
    }
    const rows = matches.map((m) => {
      const badge = m.source === "llm"
        ? el("span", { class: "badge llm-hit" }, "LLM 辅助命中")
        : el("span", { class: "badge rule-hit" }, "规则命中");
      const nsfw = m.nsfw ? el("span", { class: "badge warn" }, "敏感内容") : null;
      const score = Number(m.score);
      const scoreText = Number.isFinite(score) ? ` · 匹配度 ${Math.round(score * 100)}%` : "";
      const meta = [m.character, m.filename].filter(Boolean).join(" · ");
      const remove = el("button", {
        class: "icon-btn auto-lora-remove", type: "button",
        title: "移除该自动引用", "aria-label": `移除 ${m.name || m.character || "该 LoRA"}`,
      }, [ic("x")]);
      remove.dataset.name = String(m.name ?? m.key ?? m.id ?? "");
      return el("div", { class: "auto-lora-row" }, [
        el("div", { class: "grow" }, [
          el("div", { class: "row wrap gap-2" }, [
            el("b", { class: "auto-lora-name" }, esc(m.name || m.character || "未命名 LoRA")),
            badge,
            nsfw,
          ]),
          meta ? el("div", { class: "text-xs text-muted" }, esc(meta + scoreText)) : null,
          this.loraStrengthControls(m),
        ]),
        remove,
      ]);
    });
    panel = el("section", { class: "auto-lora-panel", id: "g-autolora-panel", "aria-live": "polite" }, [
      el("div", { class: "auto-lora-head" }, [
        el("span", { class: "hint" }, `将自动引用 ${rows.length} 个 LoRA，提交前可移除`),
        el("button", { class: "btn btn-sm", type: "button", id: "g-autolora-clear" }, "全部移除"),
      ]),
      ...rows,
    ]);
    panel.addEventListener("click", (event) => {
      const remove = event.target.closest(".auto-lora-remove");
      if (remove) { this.removeAutoLoraMatch(remove.dataset.name); return; }
      if (event.target.closest("#g-autolora-clear")) { this.clearAutoLoraMatches(); }
    });
    return panel;
  }

  refreshAutoLoraPanel() {
    const old = $("#g-autolora-panel", this.root);
    const next = this.autoLoraPanel();
    if (old && old.parentNode) old.replaceWith(next);
    this.refreshCharacterPanel();
  }

  characterPanel() {
    const s = this.state;
    const enabled = store.get("settings")?.character_recognition?.enabled !== false;
    const groups = new Map();
    for (const item of s.characterCandidates) {
      const key = item.matched_name || "待确认角色";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    return el("section", { class: "character-preview", id: "g-character-panel", hidden: !enabled, "aria-live": "polite" }, [
      el("div", { class: "character-preview-heading" }, [
        el("b", {}, "识别到的角色"),
        el("label", { class: "character-appearance" }, [
          el("input", { type: "checkbox", id: "g-character-appearance", checked: s.includeCharacterAppearance,
            onchange: (event) => this.setCharacterAppearance(event.target.checked) }),
          el("span", {}, "补全角色外貌"),
        ]),
      ]),
      s.autoLoraBusy ? el("p", { class: "text-xs text-muted" }, "正在识别角色…") : null,
      ...s.characterMatches.map((item) => el("div", { class: "character-match-row" }, [
        characterThumb(item),
        el("div", { class: "character-match-copy" }, [
          el("b", {}, [characterName(item), decorativeLine("underline", "wf-character-rule")]),
          el("span", { class: "text-xs text-muted" }, item.work_tag || "未记录作品"),
          el("span", { class: "character-tag-text" }, item.tag),
        ]),
        el("button", { class: "icon-btn", type: "button", title: `移除 ${characterName(item)}`, "aria-label": `移除 ${characterName(item)}`,
          onclick: () => this.removeCharacter(item.tag) }, [ic("x")]),
      ])),
      ...[...groups.entries()].map(([name, candidates]) => {
        const chosen = s.characterMatches.find((item) => item.matched_name === name)?.tag || "";
        return el("label", { class: "character-candidate" }, [
          el("span", {}, `${name} · 请选择角色`),
          el("select", { class: "select", "aria-label": `${name} 的候选角色`, onchange: (event) => {
            const candidate = candidates.find((item) => item.tag === event.target.value);
            if (candidate) this.selectCharacter(candidate);
            else {
              s.characterMatches = s.characterMatches.filter((item) => item.matched_name !== name);
              this.refreshCharacterPanel();
            }
          } }, [
            el("option", { value: "", selected: !chosen }, "暂不选择"),
            ...candidates.map((item) => el("option", { value: item.tag, selected: chosen === item.tag },
              `${characterName(item)} · ${item.work_tag || item.tag}`)),
          ]),
          decorativeLine("circle", "wf-candidate-ring"),
        ]);
      }),
      characterDegradedMessage(s.characterRecognition) ? el("p", { class: "text-xs text-muted" }, characterDegradedMessage(s.characterRecognition)) : null,
    ]);
  }

  refreshCharacterPanel() {
    $("#g-character-panel", this.root)?.replaceWith(this.characterPanel());
  }

  removeCharacter(tag) {
    this.state.characterMatches = this.state.characterMatches.filter((item) => item.tag !== tag);
    this.refreshCharacterPanel();
  }

  selectCharacter(item) {
    const matches = this.state.characterMatches.filter((entry) => entry.tag !== item.tag &&
      (!item.matched_name || entry.matched_name !== item.matched_name));
    this.state.characterMatches = [...matches, item].slice(0, 8);
    this.refreshCharacterPanel();
  }

  setCharacterAppearance(enabled) {
    const s = this.state;
    const preserveSelections = this.sameAutoLoraContext(this._autoPreviewContext) && this._autoPreviewContext?.seq === s._autoPreviewSeq
      ? {
        loras: s.autoLoraPreviewReady ? s.autoLoraMatches.map((item) => item.name || item.key || item.filename) : null,
        characters: s.characterPreviewReady ? s.characterMatches.map((item) => item.tag) : null,
      } : this._autoPreviewPending?.preserveSelections;
    this.characterAppearanceEdited = true;
    s.includeCharacterAppearance = !!enabled;
    this.scheduleAutoLoraPreview();
    if (this._autoPreviewPending && preserveSelections) this._autoPreviewPending.preserveSelections = preserveSelections;
  }

  removeAutoLoraMatch(name) {
    const s = this.state;
    s.autoLoraMatches = s.autoLoraMatches.filter((m) => String(m.name ?? m.key ?? m.id) !== String(name));
    this.refreshAutoLoraPanel();
  }

  clearAutoLoraMatches() {
    this.state.autoLoraMatches = [];
    this.refreshAutoLoraPanel();
  }

  scheduleAutoLoraPreview() {
    const s = this.state;
    this.cancelAutoLoraPreview();
    s.autoLoraPreviewReady = false;
    s.autoLoraMatches = [];
    s.characterPreviewReady = false;
    s.characterMatches = [];
    s.characterCandidates = [];
    s.characterRecognition = null;
    this._autoPreviewContext = null;
    const context = this.autoLoraContext();
    const canPreview = !!context.prompt && Array.from(context.prompt).length <= LORA_SOURCE_PROMPT_LIMIT;
    const canRecognize = !s.loras.size || store.get("settings")?.character_recognition?.enabled !== false;
    s.autoLoraPreviewDirty = canPreview && canRecognize && !!(s.job || s.submitting || !this.active);
    if (!canPreview || !canRecognize || s.job || s.submitting || !this.active) {
      this.refreshAutoLoraPanel();
      return;
    }
    s.autoLoraBusy = true;
    const pending = { ...context, seq: s._autoPreviewSeq };
    pending.promise = new Promise((resolve) => { pending.resolve = resolve; });
    this._autoPreviewPending = pending;
    this.refreshAutoLoraPanel();
    this._autoPreviewTimer = setTimeout(() => this.runAutoLoraPreview(pending), 450);
  }

  autoLoraContext() {
    return { prompt: (this.state.params?.prompt || "").trim(), family: this.state.family, mode: this.state.mode,
      includeCharacterAppearance: this.state.includeCharacterAppearance };
  }

  sameAutoLoraContext(context) {
    const current = this.autoLoraContext();
    return !!context && context.prompt === current.prompt && context.family === current.family && context.mode === current.mode &&
      context.includeCharacterAppearance === current.includeCharacterAppearance;
  }

  async runAutoLoraPreview(pending) {
    if (!pending || this._autoPreviewPending !== pending) return;
    const s = this.state;
    if (this._autoPreviewTimer != null) {
      clearTimeout(this._autoPreviewTimer);
      this._autoPreviewTimer = null;
    }
    const controller = new AbortController();
    this._autoPreviewController = controller;
    let ready = false;
    try {
      const prompt = Array.from(pending.prompt.replace(/\s+/g, " ")).slice(0, LORA_MATCH_PROMPT_LIMIT).join("");
      const result = await api.characterPreview({
        prompt, source_prompt: pending.prompt, family: pending.family,
        include_character_appearance: pending.includeCharacterAppearance,
      }, { signal: controller.signal });
      if (pending.seq !== s._autoPreviewSeq || !this.root?.isConnected || !this.sameAutoLoraContext(pending)) return;
      s.autoLoraPreviewReady = !s.loras.size;
      s.autoLoraMatches = !s.loras.size && Array.isArray(result?.matches) ? result.matches : [];
      s.characterRecognition = result?.character_recognition || null;
      s.characterPreviewReady = !!s.characterRecognition;
      s.characterMatches = Array.isArray(s.characterRecognition?.matches) ? s.characterRecognition.matches.slice(0, 8) : [];
      s.characterCandidates = Array.isArray(s.characterRecognition?.candidates) ? s.characterRecognition.candidates : [];
      if (Array.isArray(pending.preserveSelections?.loras)) {
        s.autoLoraMatches = s.autoLoraMatches.filter((item) => pending.preserveSelections.loras.includes(item.name || item.key || item.filename));
      }
      if (Array.isArray(pending.preserveSelections?.characters)) {
        const available = [...s.characterMatches, ...s.characterCandidates];
        s.characterMatches = pending.preserveSelections.characters.map((tag) => available.find((item) => item.tag === tag)).filter(Boolean);
      }
      this._autoPreviewContext = { ...pending, revision: result?.revision };
      ready = true;
    } catch {
      if (pending.seq === s._autoPreviewSeq) {
        s.autoLoraPreviewReady = false;
        s.autoLoraMatches = [];
        s.characterPreviewReady = false;
        s.characterMatches = [];
        s.characterCandidates = [];
      }
    } finally {
      pending.resolve(ready);
      if (this._autoPreviewPending === pending) {
        this._autoPreviewPending = null;
        this._autoPreviewController = null;
        s.autoLoraBusy = false;
        this.refreshAutoLoraPanel();
      }
    }
  }

  async waitForAutoLoraPreview() {
    const pending = this._autoPreviewPending;
    if (!pending) return;
    this.state.waitingForLora = true;
    const button = $("#g-submit", this.root);
    if (button) { button.disabled = true; button.replaceChildren(ic("wand"), "正在匹配 LoRA…"); }
    if (this._autoPreviewTimer != null) void this.runAutoLoraPreview(pending);
    let timer;
    try {
      await Promise.race([pending.promise, new Promise((resolve) => { timer = setTimeout(() => resolve(false), LORA_PREVIEW_WAIT_MS); })]);
    } finally {
      clearTimeout(timer);
      this.state.waitingForLora = false;
    }
  }

  cancelAutoLoraPreview() {
    if (this._autoPreviewTimer != null) { clearTimeout(this._autoPreviewTimer); this._autoPreviewTimer = null; }
    this._autoPreviewController?.abort();
    this._autoPreviewController = null;
    this._autoPreviewPending?.resolve(false);
    this._autoPreviewPending = null;
    this.state._autoPreviewSeq = (this.state._autoPreviewSeq || 0) + 1;
    this.state.autoLoraBusy = false;
    this.refreshAutoLoraPanel();
  }

  /* 「重生成」：把上次提交的提示词回填到输入框，交由用户修改后再生成 */
  restoreLastParams() {
    const s = this.state;
    const last = s.lastParams;
    if (!last) return;
    this.restoreGenerationParams(last);
    const prompt = $("#g-prompt", this.root);
    prompt?.focus();
    prompt?.setSelectionRange?.(s.params.prompt.length, s.params.prompt.length);
    toast("已恢复上次提示词与 LoRA 强度，修改后点击「开始生成」", "info");
  }

  consumeHistoryReplay() {
    const replay = store.get("generationReplay");
    if (!replay) return false;
    store.set("generationReplay", null);
    this.restoreGenerationParams(replay);
    return true;
  }

  restoreGenerationParams(last) {
    const s = this.state;
    this.cancelAutoLoraPreview();
    s.params = s.params || {};
    s.params.prompt = last.prompt || "";
    s.params.negative = last.negative_prompt || "";
    s.params.width = last.width || s.params.width;
    s.params.height = last.height || s.params.height;
    s.family = last.family || s.family;
    s.mode = last.mode || "txt2img";
    s.workflow = last.workflow || s.workflow;
    s.seed = -1;
    s.loras.clear();
    for (const item of (last.loras || []).slice(0, 3)) {
      const id = item.id || item.name || item.filename;
      if (!id) continue;
      const value = this.loraStrengthDefaults(item);
      value.linked = value.strength_model === value.strength_clip;
      this.loraStrengths.set(this.loraStrengthKey({ ...item, id }), value);
      s.loras.set(id, { ...item, label: item.label || item.name || id });
    }
    s.autoLoraMatches = (last.auto_lora_confirmations || []).map((item) => {
      const value = this.loraStrengthDefaults(item);
      value.linked = value.strength_model === value.strength_clip;
      this.loraStrengths.set(this.loraStrengthKey(item), value);
      return { ...item };
    });
    s.autoLoraPreviewReady = !s.loras.size && Array.isArray(last.auto_lora_confirmations);
    s.autoLoraPreviewDirty = false;
    s.characterPreviewReady = Array.isArray(last.character_confirmations);
    s.characterMatches = s.characterPreviewReady ? [...new Set(last.character_confirmations)].slice(0, 8).map((tag) =>
      ({ ...(last.characters || []).find((item) => item.tag === tag), tag })) : [];
    s.characterCandidates = [];
    s.characterRecognition = null;
    this.characterAppearanceEdited = typeof last.include_character_appearance === "boolean";
    s.includeCharacterAppearance = this.characterAppearanceEdited ? last.include_character_appearance
      : store.get("settings")?.character_recognition?.appearance_default === true;
    this._autoPreviewContext = s.autoLoraPreviewReady || s.characterPreviewReady
      ? { ...this.autoLoraContext(), seq: s._autoPreviewSeq } : null;
    this.syncWorkflow();
    this.render();
    if (!s.autoLoraPreviewReady && !s.characterPreviewReady) this.scheduleAutoLoraPreview();
  }

  promptAiWarning() {
    const provider = store.get("settings")?.ai_provider || {};
    const configured = provider.enabled && provider.base_url?.trim() && provider.model?.trim();
    const chinese = /[\u3400-\u9fff]/u.test(this.state.params?.prompt || "");
    return el("div", { id: "g-prompt-ai-warning", class: "prompt-ai-warning", hidden: !chinese || !!configured }, [
      el("span", {}, "未配置提示词 AI，中文描述可能效果不佳，建议配置或改用英文标签"),
      el("a", { href: "#/settings" }, "去配置"),
    ]);
  }

  refreshPromptAiWarning() {
    $("#g-prompt-ai-warning", this.root)?.replaceWith(this.promptAiWarning());
  }

  /* ============ 右栏：参数 ============ */
  rightPanel() {
    const s = this.state;
    const p = s.params || {};
    return el("aside", { class: "gen-panel gen-right", "aria-label": "生成参数" }, [
      el("div", { class: "panel-head" }, [ic("gear"), esc("参数")]),
      el("div", { class: "panel-body" }, [
        el("div", { class: "mode-switch", role: "radiogroup", "aria-label": "生成模式", dataset: { mode: s.mode } }, [
          el("span", { class: "mode-switch-thumb", "aria-hidden": "true" }, [
            decorativeLine("circle", "wf-mode-ring"),
          ]),
          el("button", {
            type: "button", role: "radio", "aria-checked": s.mode === "txt2img" ? "true" : "false",
            tabindex: s.mode === "txt2img" ? "0" : "-1", id: "g-mode-txt", dataset: { mode: "txt2img" },
          }, "文生图"),
          el("button", {
            type: "button", role: "radio", "aria-checked": s.mode === "img2img" ? "true" : "false",
            tabindex: s.mode === "img2img" ? "0" : "-1", id: "g-mode-img", dataset: { mode: "img2img" },
          }, "图生图"),
        ]),
        el("div", { class: "field" }, [
          el("label", { for: "g-prompt" }, "提示词"),
          el("textarea", { id: "g-prompt", class: "textarea", rows: 5, placeholder: "描述你想生成的画面…" }, p.prompt || ""),
          this.promptAiWarning(),
          this.characterPanel(),
        ]),
        el("div", { class: "field" }, [
          el("label", { for: "g-neg" }, "负面提示词"),
          el("textarea", { id: "g-neg", class: "textarea", rows: 3, placeholder: "不想出现的内容…" }, p.negative || ""),
        ]),
        el("div", { class: "field" }, [
          el("label", { for: "g-seed" }, "种子（-1 = 随机）"),
          el("div", { class: "num-group" }, [
            el("button", { type: "button", class: "num-btn", id: "g-seed-dec", "aria-label": "种子减一" }, "−"),
            el("input", { id: "g-seed", class: "input", type: "text", inputmode: "numeric", pattern: "-?[0-9]+", value: s.seed }),
            el("button", { type: "button", class: "num-btn", id: "g-seed-inc", "aria-label": "种子加一" }, "+"),
          ]),
        ]),
        el("div", { class: "form-row" }, [
          el("div", { class: "field" }, [
            el("label", { for: "g-w" }, "宽度"),
            el("select", { id: "g-w", class: "select" }, [...new Set([512, 768, 832, 1024, 1216, 1280, p.width || 832])].sort((a, b) => a - b).map((v) =>
              el("option", { value: v, selected: (p.width || 832) === v }, String(v)))),
          ]),
          el("div", { class: "field" }, [
            el("label", { for: "g-h" }, "高度"),
            el("select", { id: "g-h", class: "select" }, [...new Set([512, 768, 832, 1024, 1216, 1280, p.height || 1216])].sort((a, b) => a - b).map((v) =>
              el("option", { value: v, selected: (p.height || 1216) === v }, String(v)))),
          ]),
        ]),
        el("div", { class: "workflow-override stack-3" }, [
          el("div", { class: "row-between gap-3" }, [
            el("div", { class: "stack-1" }, [
              el("b", { class: "text-sm" }, "覆盖工作流采样参数"),
              el("span", { class: "text-xs text-muted" }, "默认关闭，使用所选工作流中已经调好的参数。"),
            ]),
            el("label", { class: "switch" }, [
              el("input", { id: "g-override", type: "checkbox", checked: s.workflowOverrides, "aria-label": "覆盖工作流采样参数" }),
              el("span", { class: "track", "aria-hidden": "true" }),
            ]),
          ]),
          s.workflowOverrides ? el("div", { class: "stack-3 workflow-override-fields" }, [
            el("div", { class: "form-row" }, [
              el("div", { class: "field" }, [
                el("label", { for: "g-steps" }, "步数"),
                el("select", { id: "g-steps", class: "select" }, STEPS_OPTS.map((v) =>
                  el("option", { value: v, selected: (p.steps || 24) === v }, String(v)))),
              ]),
              el("div", { class: "field" }, [
                el("label", { for: "g-cfg" }, "CFG"),
                el("select", { id: "g-cfg", class: "select" }, CFG_OPTS.map((v) =>
                  el("option", { value: v, selected: (p.cfg ?? 7) === v }, String(v)))),
              ]),
            ]),
            el("div", { class: "form-row" }, [
              el("div", { class: "field" }, [
                el("label", { for: "g-sampler" }, "采样器"),
                el("select", { id: "g-sampler", class: "select" }, SAMPLERS.map((v) =>
                  el("option", { value: v, selected: (p.sampler || "euler_ancestral") === v }, esc(v)))),
              ]),
              el("div", { class: "field" }, [
                el("label", { for: "g-sched" }, "调度器"),
                el("select", { id: "g-sched", class: "select" }, SCHEDULERS.map((v) =>
                  el("option", { value: v, selected: (p.scheduler || "normal") === v }, esc(v)))),
              ]),
            ]),
          ]) : null,
        ]),
        el("div", { class: "divider" }),
        el("p", { class: "text-xs text-muted" }, "提示：Ctrl+Enter 快速生成；生成中可继续调整参数（下次生效）。"),
      ]),
    ]);
  }

  /* ============ 事件绑定（每次渲染后调用） ============ */
  afterMount() {
    const s = this.state;
    const g = (id) => $("#" + id, this.root);

    // 模式切换
    const modeButtons = [g("g-mode-txt"), g("g-mode-img")].filter(Boolean);
    modeButtons.forEach((button) => {
      button.addEventListener("click", (event) => this.setMode(button.dataset.mode, { restoreFocus: event.detail === 0 }));
      button.addEventListener("keydown", (event) => {
        const target = {
          ArrowLeft: "txt2img", ArrowUp: "txt2img", Home: "txt2img",
          ArrowRight: "img2img", ArrowDown: "img2img", End: "img2img",
        }[event.key];
        if (!target) return;
        event.preventDefault();
        this.setMode(target, { restoreFocus: true });
      });
    });

    // 家族 / 工作流
    g("g-family")?.addEventListener("change", (e) => {
      s.family = e.target.value;
      s.loraVisible = 40;
      s.autoLoraMatches = [];
      s.autoLoraBusy = false;
      s.autoLoraPreviewReady = false;
      this.cancelAutoLoraPreview();
      // 换族后清掉不属于新族的已选 LoRA，避免提交跨族组合导致生成异常
      const valid = new Set(this.familyLoras(store.get("catalog")?.loras || [])
        .map((lora) => lora.id ?? lora.name));
      for (const id of [...s.loras.keys()]) {
        if (!valid.has(id)) s.loras.delete(id);
      }
      this.syncWorkflow();
      this.render();
      this.scheduleAutoLoraPreview();
    });
    g("g-workflow")?.addEventListener("change", (e) => { s.workflow = e.target.value; });
    g("g-lora-toggle")?.addEventListener("click", (event) => {
      s.loraExpanded = !s.loraExpanded;
      event.currentTarget.setAttribute("aria-expanded", s.loraExpanded ? "true" : "false");
      event.currentTarget.setAttribute("aria-label", `${s.loraExpanded ? "收起" : "展开"} LoRA 列表`);
      const drawer = g("g-lora-drawer");
      if (drawer) drawer.hidden = !s.loraExpanded;
      if (s.loraExpanded) this.setupLoraPagination();
      else this.teardownLoraPagination();
    });
    g("g-lora-search")?.addEventListener("input", (event) => {
      s.loraQuery = event.target.value;
      s.loraVisible = 40;
      this.renderLoraResults();
    });
    g("g-lora-search-clear")?.addEventListener("click", () => {
      s.loraQuery = "";
      s.loraVisible = 40;
      const input = g("g-lora-search");
      if (input) input.value = "";
      this.renderLoraResults();
      input?.focus();
    });
    g("g-reset-lora")?.addEventListener("click", () => {
      if (!s.loras.size) return;
      s.loras.clear();
      this.renderLoraResults();
      this.scheduleAutoLoraPreview();
      toast("已清除 LoRA 选择", "ok");
    });
    g("g-refresh-loras")?.addEventListener("click", async () => {
      try {
        store.set("catalog", await api.catalog());
        s.loraVisible = 40;
        this.render();
        this.scheduleAutoLoraPreview();
        toast("模型目录与 LoRA 库已更新", "ok");
      } catch (error) {
        toast("目录刷新失败：" + error.message, "err");
      }
    });
    g("g-override")?.addEventListener("change", (e) => {
      s.workflowOverrides = e.target.checked;
      this.render();
    });

    // 参数
    g("g-prompt")?.addEventListener("input", (e) => {
      s.params = s.params || {};
      s.params.prompt = e.target.value;
      this.refreshPromptAiWarning();
      this.scheduleAutoLoraPreview();
    });
    g("g-neg")?.addEventListener("input", (e) => { s.params = s.params || {}; s.params.negative = e.target.value; });
    g("g-seed")?.addEventListener("input", (e) => {
      const value = e.target.value.trim();
      s.seed = /^-?\d+$/.test(value) ? value : -1;
    });
    const stepSeed = (delta) => {
      let value = BigInt(s.seed);
      value = delta < 0 ? (value <= 0n ? 0n : value - 1n) : (value < 0n ? 1n : value + 1n);
      s.seed = String(value);
      g("g-seed").value = s.seed;
    };
    g("g-seed-dec")?.addEventListener("click", () => stepSeed(-1));
    g("g-seed-inc")?.addEventListener("click", () => stepSeed(1));
    for (const id of ["g-w", "g-h", "g-steps", "g-cfg", "g-sampler", "g-sched"]) {
      g(id)?.addEventListener("change", (e) => {
        s.params = s.params || {};
        const key = { "g-w": "width", "g-h": "height", "g-steps": "steps", "g-cfg": "cfg", "g-sampler": "sampler", "g-sched": "scheduler" }[id];
        s.params[key] = id === "g-steps" || id === "g-w" || id === "g-h" ? parseInt(e.target.value, 10) : id === "g-cfg" ? parseFloat(e.target.value) : e.target.value;
      });
    }

    // 提交 / 取消
    g("g-submit")?.addEventListener("click", () => this.submit());
    g("g-cancel")?.addEventListener("click", () => this.cancel());

    // 结果操作
    g("g-zoom")?.addEventListener("click", () => this.previewResult());
    g("g-save")?.addEventListener("click", () => this.saveResult());
    g("g-fav")?.addEventListener("click", () => this.favoriteResult());
    g("g-copy")?.addEventListener("click", () => this.copyResult());
    g("g-regen")?.addEventListener("click", () => this.restoreLastParams());
    g("g-clearref")?.addEventListener("click", () => { this._uploadToken = (this._uploadToken || 0) + 1; s.refImage = null; s.result = null; this._canvasFailureMessage = ""; this.render(); });

    // 拖放（img2img 参考图）
    this.bindDrop();

    // Ctrl+Enter 快速生成
    g("g-prompt")?.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); this.submit(); }
    });
    if (s.loraExpanded) this.setupLoraPagination();
    this.bindCanvasZoom();
    this.renderQueueStatus();
    if (!s.result) this._resultRevealUrl = null;
    if (s.result && this._resultRevealUrl !== s.result.url) {
      this._resultRevealUrl = s.result.url;
      this._resultRevealCleanup = revealResult($(".canvas-img", this.root), g("canvas-area"));
    }
  }

  setMode(mode, { restoreFocus = false } = {}) {
    const s = this.state;
    if (!["txt2img", "img2img"].includes(mode)) return;
    if (s.mode !== mode) {
      const previousMode = s.mode;
      s.mode = mode;
      this._canvasFailureMessage = "";
      if (mode === "txt2img") s.refImage = null;
      s.result = null;
      s.autoLoraMatches = [];
      s.autoLoraBusy = false;
      s.autoLoraPreviewReady = false;
      this.cancelAutoLoraPreview();
      this.syncWorkflow();
      this.render();
      this._modeSlideCleanup = slideMode($(".mode-switch", this.root), previousMode, mode);
      this.scheduleAutoLoraPreview();
    }
    if (restoreFocus) {
      requestAnimationFrame(() => {
        const id = mode === "img2img" ? "#g-mode-img" : "#g-mode-txt";
        $(id, this.root)?.focus();
      });
    }
  }

  bindDrop() {
    const area = $("#canvas-area", this.root);
    if (!area) return;
    const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
    area.addEventListener("dragenter", stop);
    area.addEventListener("dragover", (e) => { stop(e); area.classList.add("dragover"); });
    area.addEventListener("dragleave", () => area.classList.remove("dragover"));
    area.addEventListener("drop", (e) => {
      stop(e);
      area.classList.remove("dragover");
      const file = e.dataTransfer?.files?.[0];
      if (file && /^image\//.test(file.type)) this.setRefImage(file);
    });
    area.addEventListener("click", () => {
      if (this.state.mode === "img2img" && !this.state.refImage) {
        const input = el("input", { type: "file", accept: "image/*", hidden: true });
        input.addEventListener("change", () => { const f = input.files?.[0]; if (f) this.setRefImage(f); });
        document.body.append(input);
        input.click();
        input.remove();
      }
    });
  }

  async setRefImage(file) {
    const token = this._uploadToken = (this._uploadToken || 0) + 1;
    try {
      const fd = new FormData();
      fd.append("file", file, file.name || "ref.png");
      const res = await api.uploads(fd);
      if (token !== this._uploadToken) return;
      this.state.refImage = { url: res.url, name: sanitizeName(res.name || file.name), width: res.width, height: res.height };
      this.state.result = null;
      this._canvasFailureMessage = "";
      this.render();
    } catch (e) {
      toast("上传失败：" + e.message, "err");
    }
  }

  /* ============ 任务 ============ */
  async submit() {
    const s = this.state;
    if (s.job || s.submitting || s.catalogRefreshing) return;
    const p = s.params || {};
    if (!(p.prompt || "").trim() && s.mode === "txt2img") {
      toast("请先填写提示词", "warn");
      $("#g-prompt", this.root)?.focus();
      return;
    }
    if (s.mode === "img2img" && !s.refImage) {
      toast("请先选择参考图", "warn");
      return;
    }
    s.submitting = true;
    const context = { ...this.autoLoraContext(), seq: s._autoPreviewSeq || 0 };
    if (s.autoLoraBusy && this._autoPreviewPending) await this.waitForAutoLoraPreview();
    if (!this.root?.isConnected || !this.sameAutoLoraContext(context) || context.seq !== (s._autoPreviewSeq || 0)) {
      s.submitting = false;
      if (this.root?.isConnected) {
        const button = $("#g-submit", this.root);
        if (button) { button.disabled = false; button.replaceChildren(ic("play"), "开始生成"); }
        if (s.autoLoraPreviewDirty) this.scheduleAutoLoraPreview();
        toast("提示词或模型已更改，请确认后再生成", "info");
      }
      return;
    }
    const previewReady = (s.autoLoraPreviewReady || s.characterPreviewReady) && !s.autoLoraBusy
      && Array.from((p.prompt || "").trim()).length <= LORA_SOURCE_PROMPT_LIMIT
      && this.sameAutoLoraContext(this._autoPreviewContext)
      && this._autoPreviewContext.seq === s._autoPreviewSeq;
    this.cancelAutoLoraPreview();
    if (previewReady) this._autoPreviewContext.seq = s._autoPreviewSeq;
    const payload = {
      mode: s.mode,
      prompt: (p.prompt || "").trim(),
      negative_prompt: (p.negative || "").trim() || null,
      seed: s.seed,
      width: p.width || 832,
      height: p.height || 1216,
      family: s.family,
      workflow: s.workflow || null,
      loras: [...s.loras.entries()].map(([id, value]) => ({ id, ...this.loraStrengthPayload({ ...value, id }) })),
      ref_image: s.refImage ? { url: s.refImage.url } : null,
      include_character_appearance: s.includeCharacterAppearance,
    };
    // 只有预览请求已成功完成时才发送确认数组。请求仍在进行或失败时省略
    // 该字段，让后端规则匹配正常兜底；成功预览后 [] 才表示用户明确全删。
    if (previewReady && !s.loras.size && s.autoLoraPreviewReady) {
      payload.auto_lora_confirmations = s.autoLoraMatches.map((m) => ({
        name: m.name || m.key || m.filename,
        ...this.loraStrengthPayload(m),
      }));
    }
    if (previewReady && s.characterPreviewReady) {
      payload.character_confirmations = [...new Set(s.characterMatches.map((item) => item.tag).filter(Boolean))].slice(0, 8);
    }
    if (s.workflowOverrides) {
      Object.assign(payload, {
        steps: p.steps || 24,
        cfg: p.cfg ?? 7,
        sampler: p.sampler || "euler_ancestral",
        scheduler: p.scheduler || "normal",
      });
    }
    // 记录本次提交的参数，供「重生成」回填
    s.lastParams = {
      prompt: payload.prompt,
      negative_prompt: payload.negative_prompt || "",
      seed: s.seed,
      width: payload.width,
      height: payload.height,
      mode: payload.mode,
      family: payload.family,
      workflow: payload.workflow,
      loras: payload.loras.map((item) => ({ ...item })),
      include_character_appearance: payload.include_character_appearance,
      ...(payload.character_confirmations ? { character_confirmations: [...payload.character_confirmations], characters: s.characterMatches.map((item) => ({ ...item })) } : {}),
      ...(payload.auto_lora_confirmations ? { auto_lora_confirmations: payload.auto_lora_confirmations.map((item) => ({ ...item })) } : {}),
    };
    // 保证 -1 随机时后端回传真实种子
    const btn = $("#g-submit", this.root);
    if (btn) { btn.disabled = true; btn.replaceChildren(ic("play"), "提交中…"); }
    try {
      const job = await api.submitJob(payload);
      s.job = job;
      s.result = null;
      this._canvasFailureMessage = "";
      this.render();
      this.poller.watch(job.id);
    } catch (e) {
      toast("提交失败：" + e.message, "err");
    } finally {
      s.submitting = false;
      const currentButton = $("#g-submit", this.root);
      if (currentButton) {
        currentButton.disabled = !!s.job;
        if (!s.job) currentButton.replaceChildren(ic("play"), "开始生成");
      }
      if (!s.job && s.autoLoraPreviewDirty && this.root?.isConnected) this.scheduleAutoLoraPreview();
    }
  }

  async cancel() {
    const s = this.state;
    if (!s.job || s.cancelling) return;
    const jobId = s.job.id;
    s.cancelling = true;
    const button = $("#g-cancel", this.root);
    if (button) button.disabled = true;
    try {
      await this.poller.cancel(jobId);
      if (s.job?.id === jobId) {
        s.job = null;
        store.setJobTally(0, 0);
        this.render();
        if (s.autoLoraPreviewDirty) this.scheduleAutoLoraPreview();
      }
      toast("已取消本地等待", "ok");
    } catch (error) {
      toast("取消失败：" + error.message, "err");
    } finally {
      s.cancelling = false;
      const currentButton = $("#g-cancel", this.root);
      if (currentButton) currentButton.disabled = false;
    }
  }

  onJobUpdate(job) {
    const s = this.state;
    if (!s.job || s.job.id !== job.id) return;
    s.job = job;
    const bar = $("#g-submit", this.root);
    if (bar) bar.disabled = !!job;
    const area = $(".gen-center .canvas-wrap", this.root);
    if (area && s.job) {
      const existing = area.querySelector(".gen-progress");
      const holder = area.querySelector(".canvas-placeholder");
      if (holder && !existing) area.prepend(this.progressCard());
      const prog = area.querySelector(".gen-progress");
      if (prog) {
        const pct = prog.querySelector(".gp-pct");
        const barEl = prog.querySelector(".progress > i");
        if (pct) pct.textContent = job.progress ? `${Math.round(job.progress * 100)}%` : "";
        if (barEl) {
          barEl.style.width = job.progress ? `${Math.round(job.progress * 100)}%` : "";
          prog.querySelector(".progress").classList.toggle("indeterminate", !job.progress);
        }
        prog.querySelector(".gp-state").lastChild.textContent = (STATUS_META[job.status] || STATUS_META.queued).label;
      }
      // 等待卡的主/副文案随轮询刷新，否则从「排队中」开始就永远显示排队。
      const wait = area.querySelector(".gen-wait");
      if (wait) {
        const running = job.status === "running";
        const heading = wait.querySelector("b");
        const subline = heading?.nextElementSibling;
        if (heading) heading.textContent = running ? "正在生成…" : "排队中…";
        if (subline) subline.textContent = running ? "墨色正在画布上汇聚" : "前方还有任务，稍候片刻";
      }
      // 调试模式：prompt 处理完成后（meta.prompt_debug 出现）即时插入详情卡。
      // 插到 canvas-scroll 之后（与渲染时的结构一致），不能进画布尺寸容器。
      if (job.meta?.prompt_debug && !area.querySelector("#g-prompt-debug")) {
        const dbg = this.promptDebugCard();
        if (dbg) (area.querySelector(".canvas-scroll") || area).after(dbg);
      }
      area.querySelector("#g-prompt-warnings")?.replaceWith(this.promptWarningsPanel());
    }
    // 队列计数与左栏/提交栏实时状态
    store.setJobTally(job.queue_position != null ? job.queue_position : 0, job.status === "running" ? 1 : 0);
    this.renderQueueStatus();
  }

  onJobDone(job) {
    const s = this.state;
    if (!s.job || s.job.id !== job.id) return;
    s.job = null;
    store.setJobTally(0, 0);
    store.set("historyDirty", true); // 历史数据已变化，历史页下次进入时重新拉取
    if (job.status === "completed" && job.image) {
      this._canvasFailureMessage = "";
      const actual = job.meta?.loras ?? job.meta?.prompt_debug?.loras ?? job.meta?.auto_lora?.loras;
      if (Array.isArray(actual) && s.lastParams) {
        const values = actual.map((item) => ({ ...item, id: item.id || item.name, name: item.name || item.id }));
        if (s.lastParams.loras?.length) {
          s.lastParams.loras = values;
        } else {
          s.lastParams.auto_lora_confirmations = values;
        }
      }
      if (s.lastParams) {
        Object.assign(s.lastParams, characterReplayParams(job.meta?.character_recognition || job.meta?.prompt_debug?.character_recognition));
      }
      s.result = { job, url: job.image.url };
      s.seed = job.seed ?? s.seed;
      this.render();
      toast("生成完成", "ok");
    } else {
      this._canvasFailureMessage = job.status === "failed" ? job.error || "任务未完成" : "";
      toast(job.error || "任务未完成", job.status === "failed" ? "err" : "warn");
      this.render();
    }
    if (s.autoLoraPreviewDirty) this.scheduleAutoLoraPreview();
  }

  onJobError(err) {
    toast("轮询失败：" + err.message, "warn");
  }

  /* ============ 结果操作 ============ */
  async saveResult() {
    const r = this.state.result;
    if (!r) return;
    const res = await saveImageDialog(r.url, `winefox_${r.job.seed ?? "img"}.png`);
    if (res.ok && res.downloaded) toast("已开始保存图片", "ok");
    else if (res.ok && res.path) toast("已保存到 " + res.path, "ok");
    else if (!res.ok && !res.cancelled) toast("保存失败，请重试", "err");
  }

  async favoriteResult() {
    const r = this.state.result;
    if (!r?.job?.id) return;
    const btn = $("#g-fav", this.root);
    try {
      await api.favoriteHistory(r.job.result?.history_id || r.job.image?.id || r.job.id);
      store.set("favoritesDirty", true);
      if (btn) {
        btn.classList.remove("fav-pop");
        void btn.offsetWidth;
        btn.classList.add("fav-pop");
        btn.replaceChildren(ic("favFill"), esc("收藏"));
        const ico = btn.querySelector("svg");
        if (ico) ico.style.color = "var(--danger)";
      }
      toast("已加入收藏", "ok");
    } catch (e) { toast("收藏失败：" + e.message, "err"); }
  }

  /* ============ 画布图片滚轮缩放 + 拖拽平移（仅当画布里有图） ============ */
  bindCanvasZoom() {
    const area = $("#canvas-area", this.root);
    if (!area) return;
    const img = area.querySelector(".canvas-img");
    if (!img) return;
    const z = { level: 1, tx: 0, ty: 0, moved: false };
    this.canvasZoom = z;
    // Keep the transform centered. A top-left origin amplifies tiny
    // coordinate errors and can hide the whole image at max zoom.
    img.style.transformOrigin = "center center";

    // getBoundingClientRect() already includes the current transform. Keep
    // the layout-space rectangle separate so repeated zooms do not apply the
    // translation twice (which previously could fling the image completely
    // outside the clipped canvas after one or two wheel events).
    const layoutRect = () => {
      const rect = img.getBoundingClientRect();
      const level = Math.max(0.001, z.level);
      const width = rect.width / level;
      const height = rect.height / level;
      const centerX = rect.left + rect.width / 2 - z.tx;
      const centerY = rect.top + rect.height / 2 - z.ty;
      return {
        left: centerX - width / 2,
        top: centerY - height / 2,
        width,
        height,
        centerX,
        centerY,
      };
    };
    const clampPan = (base) => {
      if (!base?.width || !base?.height) return;
      const areaRect = area.getBoundingClientRect();
      const width = base.width * z.level;
      const height = base.height * z.level;
      // Always leave a small visible edge so a zoomed image cannot vanish
      // behind .canvas-area { overflow: hidden } and become unrecoverable.
      const visible = Math.min(36, Math.max(12, Math.min(width, height)));
      const minTx = areaRect.left + visible - base.centerX - width / 2;
      const maxTx = areaRect.right - visible - base.centerX + width / 2;
      const minTy = areaRect.top + visible - base.centerY - height / 2;
      const maxTy = areaRect.bottom - visible - base.centerY + height / 2;
      z.tx = Math.min(Math.max(z.tx, minTx), maxTx);
      z.ty = Math.min(Math.max(z.ty, minTy), maxTy);
    };
    const apply = (base = layoutRect()) => {
      clampPan(base);
      img.style.transform = `translate(${z.tx}px, ${z.ty}px) scale(${z.level})`;
      let badge = area.querySelector(".zoom-badge");
      if (z.level === 1 && z.tx === 0 && z.ty === 0) {
        badge?.remove();
        return;
      }
      if (!badge) {
        badge = el("span", { class: "zoom-badge", role: "status" });
        area.append(badge);
      }
      badge.textContent = `×${z.level.toFixed(2).replace(/\.?0+$/, "")}`;
    };
    const onWheel = (e) => {
      e.preventDefault();
      const rect = img.getBoundingClientRect();
      const base = layoutRect();
      // Pointer coordinates are measured from the transformed rectangle;
      // subtracting tx/ty here a second time was the disappearing-image bug.
      const px = (e.clientX - (rect.left + rect.width / 2)) / z.level;
      const py = (e.clientY - (rect.top + rect.height / 2)) / z.level;
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      const next = Math.min(6, Math.max(0.25, z.level * factor));
      if (next === z.level) return;
      z.level = next;
      z.tx = e.clientX - base.centerX - px * next;
      z.ty = e.clientY - base.centerY - py * next;
      apply(base);
    };
    let drag = null;
    const onDown = (e) => {
      if (e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY, tx: z.tx, ty: z.ty };
      z.moved = false;
      img.setPointerCapture?.(e.pointerId);
      img.classList.add("dragging");
    };
    const onMove = (e) => {
      if (!drag) return;
      const base = layoutRect();
      if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 3) z.moved = true;
      z.tx = drag.tx + (e.clientX - drag.x);
      z.ty = drag.ty + (e.clientY - drag.y);
      apply(base);
    };
    const onUp = (e) => {
      drag = null;
      if (e?.pointerId != null && img.hasPointerCapture?.(e.pointerId)) img.releasePointerCapture(e.pointerId);
      img.classList.remove("dragging");
    };
    const onDbl = (e) => {
      e.preventDefault();
      const rect = img.getBoundingClientRect();
      const base = layoutRect();
      const px = (e.clientX - (rect.left + rect.width / 2)) / z.level;
      const py = (e.clientY - (rect.top + rect.height / 2)) / z.level;
      if (z.level !== 1) {
        z.level = 1; z.tx = 0; z.ty = 0;
      } else {
        z.level = 2;
        z.tx = e.clientX - base.centerX - px * z.level;
        z.ty = e.clientY - base.centerY - py * z.level;
      }
      apply(base);
    };
    area.addEventListener("wheel", onWheel, { passive: false });
    img.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("blur", onUp);
    img.addEventListener("lostpointercapture", onUp);
    img.addEventListener("dblclick", onDbl);
    this._canvasZoomCleanup = () => {
      area.removeEventListener("wheel", onWheel);
      img.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", onUp);
      img.removeEventListener("lostpointercapture", onUp);
      img.removeEventListener("dblclick", onDbl);
    };
  }

  /* ============ 参考图放大预览 ============ */
  previewRefImage() {
    const r = this.state.refImage;
    if (!r) return;
    const overlay = el("div", { class: "overlay preview-overlay", role: "dialog", "aria-modal": "true", "aria-label": "参考图预览" });
    const modal = el("div", { class: "modal" }, [
      el("div", { class: "modal-head" }, [
        el("h3", {}, "参考图"),
        el("button", { class: "icon-btn", type: "button", "aria-label": "关闭" }, [ic("x")]),
      ]),
      el("div", { class: "preview-body" }, [el("img", { src: r.url, alt: "参考图大图" })]),
    ]);
    overlay.append(modal);
    document.body.append(overlay);
    requestAnimationFrame(() => requestAnimationFrame(() => overlay.classList.add("open")));
    const onKey = (e) => { if (e.key === "Escape") close(); };
    const close = () => {
      overlay.classList.add("closing");
      document.removeEventListener("keydown", onKey);
      setTimeout(() => overlay.remove(), 180);
    };
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    modal.querySelector(".modal-head .icon-btn").addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    modal.querySelector(".modal-head .icon-btn").focus();
  }

  /* ============ 结果放大预览 ============ */
  previewResult() {
    const r = this.state.result;
    if (!r) return;
    const j = r.job || {};
    const m = j.meta || {};
    const val = (a, b) => (a != null && a !== "" ? a : b != null && b !== "" ? b : "—");
    const dim = val(j.width, m.width) !== "—" ? `${j.width ?? m.width}×${j.height ?? m.height}` : "—";
    const overlay = el("div", { class: "overlay preview-overlay", role: "dialog", "aria-modal": "true", "aria-label": "生成结果预览" });
    const modal = el("div", { class: "modal" }, [
      el("div", { class: "modal-head" }, [
        el("h3", {}, "生成结果"),
        el("button", { class: "icon-btn", type: "button", "aria-label": "关闭" }, [ic("x")]),
      ]),
      el("div", { class: "preview-body" }, [
        el("img", { src: r.url, alt: "生成结果大图" }),
        el("div", { class: "preview-meta" }, [
          el("div", { class: "pm-block" }, [el("span", { class: "pm-label" }, "提示词"), el("span", { class: "pm-val" }, esc(val(j.prompt, m.prompt)))]),
          el("div", { class: "pm-block" }, [el("span", { class: "pm-label" }, "负面提示词"), el("span", { class: "pm-val" }, esc(val(j.negative_prompt, m.negative_prompt)))]),
          el("div", { class: "row wrap gap-3" }, [
            el("div", { class: "pm-block" }, [el("span", { class: "pm-label" }, "种子"), el("span", { class: "pm-val mono" }, esc(String(val(j.seed, m.seed))))]),
            el("div", { class: "pm-block" }, [el("span", { class: "pm-label" }, "尺寸"), el("span", { class: "pm-val mono" }, esc(dim))]),
            el("div", { class: "pm-block" }, [el("span", { class: "pm-label" }, "步数 / CFG"), el("span", { class: "pm-val mono" }, esc(`${val(j.steps, m.steps)} / ${val(j.cfg, m.cfg)}`))]),
          ]),
          el("div", { class: "pm-block" }, [el("span", { class: "pm-label" }, "模型族 / 工作流"), el("span", { class: "pm-val" }, esc(`${val(j.family, m.family)} / ${sanitizeName(val(j.workflow, m.workflow))}`))]),
          el("div", { class: "pm-block" }, [el("span", { class: "pm-label" }, "创建时间"), el("span", { class: "pm-val" }, esc(fmtRelative(j.created_at)))]),
          el("div", { class: "row gap-2" }, [
            el("a", { class: "btn btn-primary btn-sm", href: r.url, download: `winefox_${j.seed ?? "img"}.png`, target: "_blank", rel: "noopener" }, [ic("download"), esc("保存")]),
            el("button", { class: "btn btn-sm", type: "button", id: "pv-fav" }, [ic("fav"), esc("收藏")]),
            el("button", { class: "btn btn-sm", type: "button", id: "pv-copy" }, [ic("copy"), esc("复制")]),
          ]),
        ]),
      ]),
    ]);
    overlay.append(modal);
    document.body.append(overlay);
    requestAnimationFrame(() => requestAnimationFrame(() => overlay.classList.add("open")));
    const onKey = (e) => { if (e.key === "Escape") close(); };
    const close = () => {
      overlay.classList.add("closing");
      document.removeEventListener("keydown", onKey);
      setTimeout(() => overlay.remove(), 180);
    };
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    modal.querySelector(".modal-head .icon-btn").addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    modal.querySelector(".modal-head .icon-btn").focus();
    const favBtn = $("#pv-fav", modal);
    favBtn?.addEventListener("click", async () => {
      try {
        await api.favoriteHistory(j.id);
        store.set("favoritesDirty", true);
        if (favBtn) {
          favBtn.classList.remove("fav-pop");
          void favBtn.offsetWidth;
          favBtn.classList.add("fav-pop");
          favBtn.replaceChildren(ic("favFill"), esc("收藏"));
          const ico = favBtn.querySelector("svg");
          if (ico) ico.style.color = "var(--danger)";
        }
        toast("已加入收藏", "ok");
      } catch (e) { toast("收藏失败：" + e.message, "err"); }
    });
    $("#pv-copy", modal)?.addEventListener("click", async () => {
      try {
        const blob = await (await fetch(r.url)).blob();
        await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/png"]: blob })]);
        toast("已复制到剪贴板", "ok");
      } catch { toast("复制失败（浏览器不支持）", "warn"); }
    });
  }

  async copyResult() {
    const r = this.state.result;
    if (!r) return;
    try {
      const blob = await (await fetch(r.url)).blob();
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/png"]: blob })]);
      toast("已复制到剪贴板", "ok");
    } catch {
      toast("复制失败（浏览器不支持）", "warn");
    }
  }

  dispose() {
    this.active = false;
    this._uploadToken = (this._uploadToken || 0) + 1;
    this._canvasZoomCleanup?.();
    this._resultRevealCleanup?.();
    this._modeSlideCleanup?.();
    this.cancelAutoLoraPreview();
    this.teardownLoraPagination();
    if (this.loraPageFrame != null) cancelAnimationFrame(this.loraPageFrame);
    this.loraPageFrame = null;
    this.poller.dispose();
  }
}
