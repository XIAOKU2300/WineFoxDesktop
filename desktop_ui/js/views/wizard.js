/* WineFox Desktop — 首次运行向导
 * 步骤：欢迎 → ComfyUI → 认证 → 连接检测 → Checkpoint/LoRA/节点 → 模型族/工作流 → 旧数据导入 → 完成
 * 数据即时保存（PUT /settings）；密钥只写不读回。
 */
import { el, $, $$, ic, esc, svgEl, toast } from "../utils.js";
import { api } from "../api.js";
import { store } from "../store.js";
import { decorativeLine } from "../paper-art.js";
import { parseLegacyPrompts } from "../legacy-import.js";

/* 与后端 probe 返回的 steps 一一对应。 */
const PROBE_LABELS = ["连接 ComfyUI 服务", "读取节点信息", "检查主模型", "检查 LoRA"];
/* 用户常在这一步才去启动 ComfyUI，失败后自动重测，不必反复点按钮。 */
const PROBE_RETRY_MS = 5000;
const IMPORT_LIMIT = 500;

const BRAND_MARKUP = '<path d="M4 13c0-5 3.5-9 10-9s10 4 10 9c0 6.5-5 12-10 12S4 19.5 4 13Z" stroke-width="1.6"/><path d="M9.2 13.8c1.6 1.4 3.4 1.4 4.8.2 1.4 1.2 3.2 1.2 4.8-.2" stroke-width="1.5"/><path d="M13 16.4v1.6" stroke-width="1.5" stroke-linecap="round"/>';

function heroArt() {
  return el("div", { class: "hero-art" }, [
    decorativeLine("empty", "hero-line wizard-welcome-art"),
  ]);
}

export class Wizard {
  constructor(onDone) {
    this.onDone = onDone;
    this.steps = [
      { id: "welcome", title: "欢迎" },
      { id: "comfyui", title: "ComfyUI" },
      { id: "auth", title: "认证" },
      { id: "probe", title: "连接检测" },
      { id: "assets", title: "模型与节点" },
      { id: "family", title: "模型族 / 工作流" },
      { id: "migrate", title: "旧数据导入" },
      { id: "finish", title: "完成" },
    ];
    this.index = 0;
    this.data = {};
    this.probeResult = null;
    this.probing = false;
    this.probeToken = 0;
    this.probeTimer = null;
    this.catalog = null;
    this.completed = false;
  }

  start() {
    const root = $("#wizard-root");
    const settings = store.get("settings") || {};
    this.data.server_address = settings.comfyui?.server_address || "";
    this.data.ssl_verify = settings.comfyui?.ssl_verify !== false;
    this.data.auth_mode = settings.auth?.mode || "none";
    this.data.auth = store.get("secrets") || { items: [] };
    this.data.family = settings.defaults?.family || "illustrious";
    this.data.workflow = settings.defaults?.workflow || "";
    const catalog = store.get("catalog");
    this.catalog = catalog?.online ? catalog : null;
    root.hidden = false;
    this.render();
  }

  render() {
    // 离开或重绘检测页时，作废进行中的检测与自动重试。
    this.cancelProbe();
    const root = $("#wizard-root");
    const step = this.steps[this.index];
    root.innerHTML = "";
    root.append(el("div", { class: "wizard wizard-notebook wf-paper" }, [
      el("div", { class: "wizard-top" }, [
        el("div", { class: "brand" }, [
          svgEl("0 0 28 28", BRAND_MARKUP, { class: "brand-mark", "aria-hidden": "true", focusable: "false" }),
          el("div", { class: "w-title" }, "WineFox Desktop 首次设置"),
        ]),
        el("span", { class: "w-step" }, `第 ${this.index + 1} / ${this.steps.length} 步`),
      ]),
      el("div", { class: "wizard-body" }, [
        el("aside", { class: "wizard-rail", "aria-label": "向导步骤" }, this.steps.map((s, i) =>
          el("div", { class: "w-step" + (i === this.index ? " active" : i < this.index ? " done" : ""), role: "listitem" }, [
            el("span", { class: "w-num", "aria-hidden": "true" }, [
              decorativeLine("circle", "wizard-step-ring"),
              i < this.index ? decorativeLine("check", "wizard-step-check") : String(i + 1),
            ]),
            el("span", {}, s.title),
          ]))),
        el("div", { class: "wizard-main" }, [
          el("div", { class: `wizard-page wizard-page-${step.id}`, role: "group", "aria-label": step.title }, this[`page_${step.id}`]()),
          el("div", { class: "wizard-foot" }, this.foot()),
        ]),
      ]),
    ]));
    // 焦点管理：进入新步骤聚焦首个可交互元素
    const first = root.querySelector("input, select, button:not(.w-back)");
    first?.focus();
    this.afterMount?.(step.id);
  }

  foot() {
    const isFirst = this.index === 0;
    const isLast = this.index === this.steps.length - 1;
    const canGo = this.canNext();
    const back = el("button", { class: "btn w-back", type: "button" }, [esc("返回")]);
    if (isFirst) back.style.visibility = "hidden";
    back.addEventListener("click", () => { this.index--; this.render(); });
    const next = el("button", { class: "btn btn-primary btn-lg", type: "button", disabled: !canGo }, [
      esc(isLast ? "进入 WineFox" : "下一步"),
    ]);
    next.addEventListener("click", () => this.next());
    // 键盘：Ctrl+Enter 下一步
    const skip = isLast
      ? el("button", { class: "w-skip", type: "button" }, esc("重新检查"))
      : el("button", { class: "w-skip", type: "button" }, esc(isFirst ? "暂不设置" : "跳过此步"));
    skip.addEventListener("click", () => {
      if (isFirst) {
        void this.finish();
        return;
      }
      if (isLast) {
        this.index = this.steps.findIndex((s) => s.id === "probe");
      } else {
        this.index++;
      }
      this.render();
    });
    return [back, skip, next];
  }

  canNext() {
    const id = this.steps[this.index].id;
    if (id === "comfyui") return !!(this.data.server_address || "").trim();
    if (id === "probe") return !this.probing && this.probeResult?.result === "ok";
    return true;
  }

  async next() {
    const id = this.steps[this.index].id;
    if (id === "finish") return this.finish();
    if (this.saving || !this.canNext()) return;
    const save = {
      welcome: () => this.saveSettings({ wizard: { in_progress: true } }),
      comfyui: () => this.saveComfyui(),
      auth: () => this.saveAuth(),
      family: () => this.saveDefaults(),
      migrate: () => this.importLegacy(),
    }[id];
    if (save) {
      this.saving = true;
      try {
        await save();
      } catch (error) {
        // 留在当前步骤：静默跳过会让用户以为设置已经生效。
        toast(`保存失败：${error?.message || "请重试"}`, "err");
        return;
      } finally {
        this.saving = false;
      }
    }
    this.index++;
    this.render();
  }

  async saveSettings(patch) {
    const settings = await api.saveSettings(patch);
    store.set("settings", settings);
    return settings;
  }

  async saveComfyui() {
    const verify = !!this.data.ssl_verify;
    await this.saveSettings({
      comfyui: { server_address: this.data.server_address.trim(), ssl_verify: verify },
      // 后端以 tls.verify 为准；只改 comfyui.ssl_verify 会被它覆盖回去。
      tls: { verify },
    });
    this.resetConnection();
  }

  async saveAuth() {
    const mode = this.data.auth_mode || "none";
    const secrets = mode === "bearer"
      ? [["comfyui_api_key", this.data.api_key]]
      : mode === "basic"
        ? [["comfyui_username", this.data.username], ["comfyui_password", this.data.password]]
        : [];
    for (const [name, value] of secrets) if (value) await api.setSecret(name, value);
    await this.saveSettings({ auth: { mode } });
    this.resetConnection();
  }

  async saveDefaults() {
    const defaults = { family: this.data.family };
    const workflow = this.workflowId();
    if (workflow) defaults.workflow = workflow;
    await this.saveSettings({ defaults });
    store.set("genParams", null);
  }

  /* 地址或凭据变了，之前的检测结果和模型目录都不再可信。 */
  resetConnection() {
    this.probeResult = null;
    this.catalog = null;
    store.invalidateModelCatalog();
  }

  async importLegacy() {
    const file = this.data.legacy_file;
    if (!file) return;
    let records;
    try {
      records = parseLegacyPrompts(JSON.parse(await file.text()));
    } catch {
      throw new Error("文件不是有效的 JSON");
    }
    if (!records.length) throw new Error("文件里没有找到可导入的提示词");
    const pending = records.slice(0, IMPORT_LIMIT);
    let done = 0;
    try {
      for (const record of pending) {
        await api.createFavorite(record);
        done++;
      }
    } catch (error) {
      // 重试时只补剩下的，避免已导入的重复一遍。
      this.data.legacy_file = new File([JSON.stringify(records.slice(done))], file.name);
      throw new Error(`已导入 ${done} 条后中断：${error.message}`);
    }
    this.data.legacy_file = null;
    store.set("favoritesDirty", true);
    const skipped = records.length - pending.length;
    toast(`已导入 ${done} 条提示词到收藏${skipped ? `，超出上限的 ${skipped} 条未导入` : ""}`, "ok");
  }

  /* 还没有 ComfyUI 的用户：结束向导，直接打开「环境配置」。 */
  async openEnvironment() {
    await this.finish();
    if (!this.completed) return;
    store.set("modelsTab", "env");
    window.location.hash = "#/models";
  }

  async finish() {
    if (this.saving) return;
    this.saving = true;
    try {
      const settings = await api.saveSettings({ wizard: { completed: true, in_progress: false } });
      store.set("settings", settings);
    } catch {
      toast("未能保存向导状态，请重试", "err");
      return;
    } finally {
      this.saving = false;
    }
    this.completed = true;
    this.cancelProbe();
    $("#wizard-root").hidden = true;
    store.set("wizardCompleted", true);
    this.onDone?.();
  }

  /* ---------------- 页面 ---------------- */

  page_welcome() {
    return [
      heroArt(),
      el("h1", { class: "h1" }, "欢迎使用 WineFox Desktop"),
      el("p", { class: "subtitle" },
        "将 ComfyUI 的力量带入桌面：文生图、图生图、LoRA、模型管理与完整历史。"),
      el("div", { class: "welcome-list", role: "list" }, [
        el("div", { class: "welcome-item", role: "listitem" }, [ic("gen"), el("div", { class: "welcome-item-copy" }, [
          el("strong", {}, "8 步完成基本配置"), el("span", {}, "约 2 分钟，随时可以返回修改"),
        ])]),
        el("div", { class: "welcome-item", role: "listitem" }, [ic("model"), el("div", { class: "welcome-item-copy" }, [
          el("strong", {}, "自动检查资源"), el("span", {}, "识别模型、LoRA 与自定义节点"),
        ])]),
        el("div", { class: "welcome-item", role: "listitem" }, [ic("diag"), el("div", { class: "welcome-item-copy" }, [
          el("strong", {}, "密钥只保存在本机"), el("span", {}, "界面只显示配置状态，不回显内容"),
        ])]),
      ]),
    ];
  }

  page_comfyui() {
    return [
      el("h2", { class: "h2" }, "连接 ComfyUI"),
      el("p", { class: "subtitle" }, "填写 ComfyUI 服务地址。支持 http:// 与 https://。"),
      el("div", { class: "card card-pad stack-4" }, [
        el("div", { class: "field" }, [
          el("label", { for: "w-srv" }, "ComfyUI 服务地址"),
          el("input", { id: "w-srv", class: "input", type: "text", placeholder: "http://127.0.0.1:8188", value: this.data.server_address || "", autocomplete: "url" }),
          el("span", { class: "hint" }, "本地默认为 http://127.0.0.1:8188，远程服务器请填写完整地址"),
        ]),
        el("label", { class: "check" }, [
          el("input", { type: "checkbox", checked: !!this.data.ssl_verify }),
          el("span", { class: "box" }, [ic("check")]),
          el("span", {}, esc("验证 TLS 证书（自签名证书请取消勾选）")),
        ]),
      ]),
      this.installHint(),
    ];
  }

  installHint() {
    return el("div", { class: "wizard-install" }, [
      el("div", { class: "stack-1" }, [
        el("b", {}, "还没有安装 ComfyUI？"),
        el("span", { class: "text-sm text-muted" }, "可以在「环境配置」里从零安装，会自动选择最快的下载来源。"),
      ]),
      el("button", { class: "btn btn-sm", type: "button", onclick: () => void this.openEnvironment() }, [ic("download"), "去自动安装"]),
    ]);
  }

  page_auth() {
    const mode = this.data.auth_mode || "none";
    const secret = (id, label, key, hint) => el("div", { class: "field" }, [
      el("label", { for: id }, label),
      el("input", {
        id, class: "input", type: key === "username" ? "text" : "password", value: this.data[key] || "",
        placeholder: "点击下一步后保存", autocomplete: "off",
        oninput: (event) => { this.data[key] = event.target.value.trim(); },
      }),
      el("span", { class: "hint" }, this.secretHint(hint)),
    ]);
    return [
      el("h2", { class: "h2" }, "认证"),
      el("p", { class: "subtitle" }, "本机 ComfyUI 通常无需认证，直接点下一步即可；经反向代理访问时再填写。"),
      el("div", { class: "card card-pad stack-4" }, [
        el("div", { class: "field" }, [
          el("label", { for: "w-amode" }, "认证方式"),
          el("select", { id: "w-amode", class: "select" }, [
            el("option", { value: "none", selected: mode === "none" }, "无需认证"),
            el("option", { value: "bearer", selected: mode === "bearer" }, "Bearer Token / API Key"),
            el("option", { value: "basic", selected: mode === "basic" }, "Basic 用户名密码"),
          ]),
        ]),
        mode === "bearer" ? secret("w-key", "API Key（仅写入，不回显）", "api_key", "comfyui_api_key") : null,
        mode === "basic" ? secret("w-user", "用户名", "username", "comfyui_username") : null,
        mode === "basic" ? secret("w-pass", "密码（仅写入，不回显）", "password", "comfyui_password") : null,
      ]),
    ];
  }

  secretHint(key) {
    const items = this.data.auth?.items || [];
    const found = items.find((i) => i.key === key);
    return found?.configured
      ? "已配置（上次设置时间 " + (found.updated_at || "—") + "）；留空保持不变"
      : "尚未配置";
  }

  page_probe() {
    return [
      el("h2", { class: "h2" }, "连接检测"),
      el("p", { class: "subtitle", id: "probe-summary", role: "status" }, `正在检测 ${esc(this.data.server_address || "")}…`),
      el("div", { class: "probe-steps", id: "probe-steps" }, PROBE_LABELS.map((label) =>
        el("div", { class: "probe-step" }, [
          el("span", { class: "p-ico" }), el("span", { class: "p-label" }, label),
        ]))),
      el("div", { id: "probe-help", class: "stack-3" }),
    ];
  }

  afterMount(id) {
    if (id === "comfyui") {
      const srv = $("#w-srv");
      srv.addEventListener("input", () => {
        this.data.server_address = srv.value;
        const next = $(".wizard-foot .btn-primary");
        if (next) next.disabled = !srv.value.trim();
      });
      $("#wizard-root input[type=checkbox]")?.addEventListener("change", (e) => {
        this.data.ssl_verify = e.target.checked;
      });
    }
    if (id === "auth") {
      $("#w-amode").addEventListener("change", (event) => {
        this.data.auth_mode = event.target.value;
        this.render();
        $("#w-amode")?.focus();
      });
    }
    if (id === "family") {
      $("#w-wf")?.addEventListener("change", (event) => { this.data.workflow = event.target.value; });
    }
    if (id === "migrate") {
      $("#w-file")?.addEventListener("change", (event) => { this.data.legacy_file = event.target.files?.[0] || null; });
    }
    // 每次进入都重新检测：缓存旧的失败结果会让用户修好 ComfyUI 后仍卡在这里。
    if (id === "probe") void this.runProbe();
  }

  cancelProbe() {
    this.probeToken++;
    this.probing = false;
    clearTimeout(this.probeTimer);
    this.probeTimer = null;
  }

  setProbeStep(i, status, detail) {
    const steps = $$("#probe-steps .probe-step");
    const s = steps[i];
    if (!s) return;
    s.className = "probe-step " + status;
    const marker = s.querySelector(".p-ico");
    if (marker) {
      marker.replaceChildren(...(status === "ok" || status === "fail"
        ? [decorativeLine(status === "ok" ? "check" : "cross", "wizard-probe-mark")]
        : []));
    }
    let d = s.querySelector(".p-detail");
    if (!d) { d = el("div", { class: "p-detail" }); s.append(d); }
    d.textContent = detail || "";
  }

  async runProbe() {
    this.cancelProbe();
    const token = this.probeToken;
    this.probing = true;
    this.updateNext();
    PROBE_LABELS.forEach((_label, i) => this.setProbeStep(i, i === 0 ? "running" : "", ""));
    let result;
    try {
      result = await api.probe({ force: true });
      if (token !== this.probeToken) return;
      if (result.result === "ok") {
        const catalog = await api.catalog().catch(() => null);
        if (token !== this.probeToken) return;
        this.catalog = catalog;
        if (catalog) store.set("catalog", catalog);
      }
    } catch (error) {
      if (token !== this.probeToken) return;
      result = { result: "fail", summary: error.message, steps: [{ status: "fail", detail: error.message }] };
    }
    this.probing = false;
    this.probeResult = result;
    const ok = result.result === "ok";
    PROBE_LABELS.forEach((_label, i) => {
      // 连不上时后面几项并没有真正检查，不能显示成「检测到 0 个」。
      const step = ok || i === 0 ? result.steps?.[i] : null;
      this.setProbeStep(i, step?.status || "", step?.detail || "未检测");
    });
    this.renderProbeHelp(ok);
    this.updateNext();
    if (!ok) this.probeTimer = setTimeout(() => void this.runProbe(), PROBE_RETRY_MS);
  }

  renderProbeHelp(ok) {
    const address = esc(this.data.server_address || "");
    const summary = $("#probe-summary");
    if (summary) summary.textContent = ok
      ? `已连接 ${address}，可以继续下一步。`
      : `暂时连不上 ${address}。请确认 ComfyUI 已启动、地址和端口正确，启动后会自动重新检测。`;
    const help = $("#probe-help");
    if (!help) return;
    help.replaceChildren(
      el("div", { class: "row wrap gap-2" }, [
        el("button", { class: "btn btn-sm", id: "probe-retry", type: "button", onclick: () => void this.runProbe() }, [ic("refresh"), "重新检测"]),
        ok ? null : el("button", {
          class: "btn btn-sm", type: "button",
          onclick: () => { this.index = this.steps.findIndex((s) => s.id === "comfyui"); this.render(); },
        }, "修改地址"),
      ]),
      ...(ok ? [] : [this.installHint()]),
    );
  }

  updateNext() {
    const next = $(".wizard-foot .btn-primary");
    if (next) next.disabled = !this.canNext();
  }

  page_assets() {
    const cat = this.catalog;
    if (!cat) {
      return [
        el("h2", { class: "h2" }, "模型与节点"),
        el("p", { class: "subtitle" }, "还没有连接 ComfyUI，暂时无法读取模型与节点。可以继续设置，连接后在「模型与环境」页查看。"),
        this.installHint(),
      ];
    }
    const count = (list) => (list?.length ? `${list.length} 个可用` : "未检测到");
    const missing = (cat.nodes || []).filter((n) => !n.installed);
    const needsInstall = missing.length > 0 || !cat.checkpoints?.length;
    return [
      el("h2", { class: "h2" }, "模型与节点"),
      el("p", { class: "subtitle" }, "以下是检测到的资源；缺失项可在「模型与环境」页自动安装。"),
      el("div", { class: "summary-table card", style: "overflow:hidden" }, [
        el("table", { class: "summary-table" }, [
          el("tbody", {}, [
            el("tr", {}, [el("th", {}, "主模型"), el("td", {}, count(cat.checkpoints))]),
            el("tr", {}, [el("th", {}, "LoRA"), el("td", {}, count(cat.loras))]),
            el("tr", {}, [el("th", {}, "工作流"), el("td", {}, count(cat.workflows))]),
            el("tr", {}, [
              el("th", {}, "自定义节点"),
              el("td", {}, missing.length
                ? [el("span", { class: "badge danger" }, `${missing.length} 个缺失`), el("span", { class: "text-sm text-muted", style: "margin-left:8px" }, esc(missing.map((n) => n.name).join("、")))]
                : el("span", { class: "badge ok" }, "全部就绪")),
            ]),
          ]),
        ]),
      ]),
      needsInstall ? el("button", { class: "btn btn-sm", type: "button", style: "align-self:flex-start", onclick: () => void this.openEnvironment() }, [ic("download"), "去安装缺失项"]) : null,
    ].filter(Boolean);
  }

  familyWorkflows() {
    return (this.catalog?.workflows || []).filter((w) =>
      w.valid !== false && (!w.mode || ["txt2img", "any"].includes(w.mode)) &&
      (!w.family || w.family === "any" || w.family === this.data.family));
  }

  /* 当前模型族下有效的工作流；原选择不属于该族时换成推荐项。 */
  workflowId() {
    const workflows = this.familyWorkflows();
    const chosen = workflows.find((w) => w.id === this.data.workflow)
      || workflows.find((w) => w.preferred && w.compatible)
      || workflows.find((w) => w.compatible)
      || workflows.find((w) => w.preferred) || workflows[0];
    return chosen?.id || "";
  }

  page_family() {
    const cat = this.catalog;
    const families = cat?.families?.length ? cat.families : [
      { id: "anima", label: "Anima", description: "经典 Anima 系列，通用二次元插画" },
      { id: "illustrious", label: "Illustrious", description: "Illustrious-XL 系列，多 LoRA 与精细控制" },
    ];
    const workflows = this.familyWorkflows();
    const selected = this.workflowId();
    return [
      el("h2", { class: "h2" }, "模型族与工作流"),
      el("p", { class: "subtitle" }, "选择默认模型族与生成工作流，之后随时可在生成页切换。"),
      el("div", { class: "field" }, [
        el("label", {}, "默认模型族"),
        el("div", { class: "stack-2" }, families.map((f) => {
          const btn = el("button", { type: "button", class: "family-option", "aria-pressed": this.data.family === f.id ? "true" : "false" }, [
            el("span", { class: "family-option-title" }, esc(f.label)),
            el("span", { class: "family-option-desc" }, esc(f.description || "")),
          ]);
          btn.addEventListener("click", () => { this.data.family = f.id; this.render(); });
          return btn;
        })),
      ]),
      el("div", { class: "field" }, [
        el("label", { for: "w-wf" }, "默认工作流"),
        el("select", { id: "w-wf", class: "select", disabled: !workflows.length }, workflows.length
          ? workflows.map((w) => el("option", { value: w.id, selected: selected === w.id }, `${w.label}${w.compatible ? "" : "（缺少节点）"}`))
          : [el("option", { value: "" }, "连接 ComfyUI 后自动选择")]),
      ]),
    ];
  }

  page_migrate() {
    return [
      el("h2", { class: "h2" }, "旧数据导入"),
      el("p", { class: "subtitle" }, "可导入旧版插件的提示词笔记本和收藏。数据只保存在本机，没有旧数据直接点下一步。"),
      el("div", { class: "card card-pad stack-4" }, [
        el("div", { class: "migration-picker" }, [
          el("div", { class: "stack-1" }, [
            el("b", {}, "从旧版本导入"),
            el("span", { class: "text-sm text-muted" }, "选择旧版数据文件（JSON），点下一步后追加到收藏"),
          ]),
          el("input", { id: "w-file", class: "input migration-file", type: "file", accept: ".json,application/json" }),
        ]),
        el("div", { class: "hint" }, "只追加，不会覆盖现有收藏；生成统计和图片不在导入范围内。"),
      ]),
    ];
  }

  page_finish() {
    const connected = this.probeResult?.result === "ok";
    const missing = (this.catalog?.nodes || []).filter((n) => !n.installed);
    const nodes = !this.catalog
      ? el("span", { class: "badge neutral" }, "未检测")
      : missing.length ? el("span", { class: "badge warn" }, `${missing.length} 个待安装`) : el("span", { class: "badge ok" }, "无");
    const quickdraw = el("button", { class: "btn btn-primary", type: "button", id: "w-quickdraw" }, [ic("wand"), "试试快速出图"]);
    quickdraw.addEventListener("click", async () => {
      quickdraw.disabled = true;
      await this.finish();
      quickdraw.disabled = false;
      if (this.completed === false) return;
      window.location.hash = "#/quickdraw";
    });
    return [
      heroArt(),
      el("h2", { class: "h2" }, connected ? "一切就绪" : "设置已保存"),
      el("p", { class: "subtitle" },
        connected
          ? "连接检测通过，可以开始生成第一张图了。"
          : "还没有连上 ComfyUI，暂时不能出图。启动 ComfyUI 后会自动连接。"),
      el("div", { class: "summary-table card", style: "overflow:hidden" }, [
        el("table", { class: "summary-table" }, [
          el("tbody", {}, [
            el("tr", {}, [el("th", {}, "ComfyUI"), el("td", {}, esc(this.data.server_address || "—"))]),
            el("tr", {}, [
              el("th", {}, "模型族"),
              el("td", {}, esc((this.data.family === "illustrious" ? "Illustrious" : "Anima"))),
            ]),
            el("tr", {}, [
              el("th", {}, "缺失节点"),
              el("td", {}, nodes),
            ]),
          ]),
        ]),
      ]),
      el("p", { class: "text-sm text-muted" }, "提示：之后可在「设置」中随时修改以上内容。"),
      connected ? quickdraw : this.installHint(),
    ];
  }
}
