/* WineFox Desktop — 环境配置 tab（ComfyUI 环境中心）
 *
 * 契约见 docs/desktop_setup_migration.md 第 8 节：
 *   - 只读扫描 + profile 计划 + 结构化进度；全程 ink-line 墨线动画（禁用 circular spinner）；
 *   - 进度通过 requestAnimationFrame 批量更新 DOM，job 更新 ≤4/s、文本状态 ≤2/s；
 *   - 事件流：SSE 优先，连接失败或流中断时退化 1s 轮询 + 指数退避；
 *   - 绝不展示绝对路径 / token（后端已脱敏，这里只信任 display/basename 字段）。
 */
import { el, $, ic, esc, loadingState, toast, fmtBytes, fmtSpeed } from "./utils.js";
import { api } from "./api.js";
import { store } from "./store.js";
import { decorativeLine } from "./paper-art.js";

function fmtEta(seconds) {
  if (seconds == null || !isFinite(seconds) || seconds <= 0) return "";
  const s = Math.round(seconds);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 时 ${m % 60} 分`;
}

function withDeadline(run, ms, message) {
  const controller = new AbortController();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error(message));
    }, ms);
    let promise;
    try {
      promise = Promise.resolve(run(controller.signal));
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

const PROFILE_LABELS = { lite: "精简", full: "进阶", complete: "完整", complete_manual: "完整·自动补齐", bootstrap: "从零装机", custom: "自定义", repair: "修复" };
/* 不显示为普通选项的档案：bootstrap 需要先选安装目录（有专属按钮走专门流程），
 * complete_manual 是内部档案（完整装机已自动附带其自动补齐步骤）。 */
const HIDDEN_PROFILES = new Set(["bootstrap", "complete_manual"]);
/* 计划步骤标签里的组名映射为中文；文件名/仓库名是内容标识，保留原文。 */
const GROUP_LABELS = {
  minimal: "精简节点",
  core: "核心模型",
  hq: "高清放大节点",
  anima: "Anima 模型",
  wan: "视频模型（Wan）",
  wan_clip_vision: "视频视觉编码器",
  wan_quality: "高质量视频模型",
};
const localizeStepLabel = (label) => {
  let out = String(label || "");
  for (const [key, value] of Object.entries(GROUP_LABELS).sort(([a], [b]) => b.length - a.length)) {
    out = out.replaceAll(key, value);
  }
  return out;
};
const STEP_LABELS = {
  nodes: "自定义节点",
  models: "模型下载",
  bridge: "LoraBridge",
  pip: "Python 依赖",
  comfyui: "ComfyUI 本体",
  python_runtime: "Python 运行时",
  requirements: "PyTorch 与依赖",
  manual_resolve: "自动补齐缺失文件",
};

const ACTIVE_STATUSES = new Set(["pending", "running", "rolling_back"]);

const STATE_META = {
  ready: { label: "环境就绪", cls: "ok" },
  repair_needed: { label: "需要修复", cls: "warn" },
  no_root: { label: "未找到根目录", cls: "neutral" },
};

/* ================= 目录选择桥（Rust pick_comfyui_root 在阶段 6 接入） ================= */
let pickSeq = 0;
const pickWaiters = new Map();

window.addEventListener("message", (event) => {
  if (event.data?.type !== "winefox-ui-pick-dir-reply") return;
  const waiter = pickWaiters.get(event.data.id);
  if (!waiter) return;
  pickWaiters.delete(event.data.id);
  clearTimeout(waiter.timer);
  waiter.resolve(event.data);
});

function pickDirectory(kind) {
  return new Promise((resolve) => {
    if (window.parent === window) {
      resolve({ ok: false, error: "未运行在桌面壳中" });
      return;
    }
    const id = "pick-" + (++pickSeq) + "-" + Date.now();
    const timer = setTimeout(() => {
      pickWaiters.delete(id);
      resolve({ ok: false, error: "目录选择超时" });
    }, 120000);
    const promise = new Promise((res) => pickWaiters.set(id, { timer, resolve: res }));
    window.parent.postMessage({ type: "winefox-ui-pick-dir", kind, id }, "*");
    promise.then(resolve);
  });
}

/* 桌面壳用自定义协议转发面板请求，整段响应读完才返回，事件流在任务结束前收不到任何
 * 内容也不会报错。此时直接轮询，否则下载期间界面没有进度。 */
const streamsEvents = () => !/winefox-panel/.test(`${window.location.protocol || ""}${window.location.hostname || ""}`);

export class EnvSetupView {
  constructor() {
    this.root = null;
    this.loaded = false;
    this.loading = false;
    this.loadError = null;
    this.summary = null;
    this.capabilities = null;
    this.plan = null;
    this.profile = null;
    this.planning = false;
    this.starting = false;
    this.activeJobId = null;
    this.jobData = null;
    this.currentItem = null;
    this.currentPip = null;
    this.rollbackFailure = null;
    this.eventSource = null;
    this.pollTimer = null;
    this.pollDelay = 1000;
    this.pendingFrame = null;
    this.pendingRenderTimer = null;
    this.lastJobRender = 0;
    this.lastStatusUpdate = 0;
    this.lastStatusText = "";
    this._disposed = false;
    this.loadToken = 0;
    this.mirrorProbing = false;
    this.mirrorResults = null;
    this.preferredHost = "";
    this.proxyDisplay = "";
    this.installRoot = "";
    this.selectedRoot = "";
    this.runtimeNote = "";
    this.showRetryMirrors = false;
    this.showRuntimeLog = false;
    this.retrying = false;
  }

  // ------------------------------------------------------------- 生命周期

  attach(container) {
    this.root = container;
    this._disposed = false;
    // 代理监听：header/状态卡上的按钮在每次 render 里重建，用单一监听避免累积
    if (!this._attachedListener) {
      this._attachedListener = (event) => {
        if (event.target.closest("[data-pick-root]")) { void this.pickRoot(); return; }
        if (event.target.closest("#setup-rescan")) { void this.rescan(); return; }
        if (event.target.closest("#setup-bootstrap")) { void this.startBootstrap(); return; }
        if (event.target.closest("#setup-repair")) { void this.repair(); return; }
        const preferBtn = event.target.closest("[data-mirror-prefer]");
        if (preferBtn) { void this.preferMirror(preferBtn.dataset.mirrorPrefer); return; }
        if (event.target.closest("#setup-mirror-probe")) { void this.probeMirrors(); return; }
        if (event.target.closest("#setup-mirror-auto")) { void this.preferMirror(""); }
      };
      container.addEventListener("click", this._attachedListener);
    }
    if (!this.loaded && !this.loading) {
      this.render();
      void this.load();
    } else {
      this.render();
      if (this.activeJobId && !this.eventSource && this.jobIsActive()) this.subscribeJob(this.activeJobId);
    }
  }

  dispose() {
    this._disposed = true;
    this.loading = false;
    if (this.root && this._attachedListener) {
      this.root.removeEventListener("click", this._attachedListener);
      this._attachedListener = null;
    }
    this.closeStream();
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (this.pendingFrame) cancelAnimationFrame(this.pendingFrame);
    this.pendingFrame = null;
    clearTimeout(this.pendingRenderTimer);
    this.pendingRenderTimer = null;
    this.loadToken++;
  }

  async load() {
    const token = ++this.loadToken;
    // 已有数据时静默刷新：保留 header 与状态卡骨架（重新扫描不再让
    // “更换目录”按钮闪烁消失），只在首次进入时显示整页 loading。
    const silent = this.loaded;
    if (!silent) {
      this.loading = true;
      this.loadError = null;
    }
    try {
      const [summary, capabilities, jobs, pref] = await Promise.all([
        api.setupSummary(),
        api.setupCapabilities(),
        api.setupListJobs(),
        api.setupMirrorPreference().catch(() => ({ preferred_host: "" })),
      ]);
      if (token !== this.loadToken || this._disposed) return;
      this.summary = summary;
      this.capabilities = capabilities;
      this.preferredHost = pref?.preferred_host || "";
      this.proxyDisplay = pref?.proxy || "";
      this.loaded = true;
      this.loading = false;
      // 恢复：若存在未结束的任务，自动接管其进度
      const running = (jobs.items || []).find((job) => ACTIVE_STATUSES.has(job.status));
      if (running) { this.openJob(running.id, running); return; }
      if (silent) {
        const body = $("#setup-body", this.root);
        if (body) body.replaceChildren(...this.renderBodySections());
        else this.render();
      } else {
        this.render();
      }
    } catch (error) {
      if (token !== this.loadToken || this._disposed) return;
      this.loading = false;
      this.loadError = error;
      this.render();
    }
  }

  // ------------------------------------------------------------- 渲染骨架

  render() {
    const root = this.root;
    if (!root) return;
    root.classList.add("environment-paper");
    root.replaceChildren(
      this.renderHeader(),
      el("div", { id: "setup-body", class: "setup-body" }, this.renderBodySections()),
    );
  }

  renderHeader() {
    // 此 tab 嵌在「模型与环境」页内，用紧凑的 section 头而非页面级 view-head
    return el("div", { class: "setup-head" }, [
      el("div", {}, [
        el("h2", { class: "setup-title" }, "环境配置"),
        el("div", { class: "lead" }, "扫描 ComfyUI 环境，按档案安装自定义节点、模型与 LoraBridge，全程可取消、重试与回滚。"),
      ]),
      el("div", { class: "row gap-2" }, [
        el("button", { class: "btn btn-sm", id: "setup-rescan", type: "button" }, [ic("refresh"), esc("重新扫描")]),
      ]),
    ]);
  }

  renderBodySections() {
    if (this.loadError) {
      return [el("div", { class: "empty" }, [
        decorativeLine("cross", "setup-empty-art"),
        ic("warn"),
        el("div", { class: "empty-title" }, "无法读取环境信息"),
        el("div", { class: "empty-desc" }, esc(this.loadError.message)),
      ])];
    }
    if (!this.loaded || this.loading) {
      return [loadingState("正在扫描 ComfyUI 环境")];
    }
    if (this.activeJobId) {
      return [this.renderJobPanel(), this.renderStatus()];
    }
    return [this.renderStatus(), this.renderMirrorCard(), this.renderManual(), this.renderPlan()].filter(Boolean);
  }

  // ------------------------------------------------------------- 状态卡片

  renderStatus() {
    const s = this.summary || {};
    const rootInfo = s.root || null;
    const nodes = s.nodes || [];
    const models = s.models || [];
    const bridge = s.bridge || {};
    const python = s.python || {};
    const disk = s.disk || {};
    const stateMeta = STATE_META[s.state_code] || { label: s.state_code || "未知", cls: "neutral" };
    const missingNodes = nodes.filter((n) => !n.present).length;
    const corruptModels = models.filter((m) => m.corrupt).length;
    const presentModels = models.filter((m) => m.present && !m.corrupt).length;
    const manualMissing = (s.manual || []).filter((m) => !m.present).length;

    const repairBtn = s.state_code === "repair_needed"
      ? el("button", { class: "btn btn-sm", id: "setup-repair", type: "button" }, [ic("wand"), esc("修复缺失项")])
      : null;

    const cards = el("div", { id: "setup-status", class: "setup-cards" }, [
      this.card("根目录", rootInfo
        ? el("div", { class: "setup-card-line" }, [
            el("span", { class: "setup-card-name", title: rootInfo.display }, esc(rootInfo.name)),
            el("span", { class: "badge " + stateMeta.cls }, esc(stateMeta.label)),
            el("button", { class: "btn btn-sm", type: "button", dataset: { pickRoot: "1" }, title: "切换到其他 ComfyUI 目录" }, esc("更换")),
          ])
        : el("div", { class: "setup-card-line" }, [
            el("span", { class: "setup-card-value muted" }, "未找到"),
            el("button", { class: "btn btn-sm", type: "button", dataset: { pickRoot: "1" } }, esc("选择目录")),
          ])),
      this.card("自定义节点",
        nodes.length
          ? el("div", { class: "setup-card-line" }, [
              el("span", { class: "setup-card-value" }, esc(`${nodes.length - missingNodes}/${nodes.length} 就绪`)),
              missingNodes ? el("span", { class: "badge warn" }, esc(`${missingNodes} 缺失`)) : null,
            ])
          : el("span", { class: "setup-card-value muted" }, "暂无节点"),
          missingNodes ? "warn" : "ok"),
      this.card("模型", models.length
        ? el("div", { class: "setup-card-line" }, [
            el("span", { class: "setup-card-value" }, esc(`${presentModels}/${models.length} 完整`)),
            corruptModels ? el("span", { class: "badge warn" }, esc(`${corruptModels} 损坏`)) : null,
          ])
        : el("span", { class: "setup-card-value muted" }, "暂无模型"),
          corruptModels ? "warn" : "ok"),
      this.card("LoraBridge",
        el("span", { class: "setup-card-value" + (bridge.installed ? "" : " muted") }, bridge.installed ? esc(`已安装 ${bridge.version || ""}`.trim()) : "未安装"),
        bridge.installed ? "ok" : "warn"),
      this.card("Python",
        el("span", { class: "setup-card-value" + (python.found ? "" : " muted") }, python.found ? esc(python.executable || "已找到") : "未找到"),
        python.found ? "ok" : "warn"),
      this.card("磁盘", disk.available
        ? el("div", { class: "setup-card-line" }, [
            el("span", { class: "setup-card-value" }, esc(`${disk.free_gb ?? "—"} GB 可用`)),
            disk.total_bytes
              ? el("span", { class: "badge neutral" }, esc(`共 ${Math.round(disk.total_bytes / (1024 ** 3))} GB`))
              : null,
          ])
        : el("span", { class: "setup-card-value muted" }, "不可用")),
    ]);

    return el("div", { class: "stack-3" }, [
      cards,
      s.root_warning ? el("div", { class: "notice warn", role: "status" }, esc(s.root_warning)) : null,
      manualMissing && repairBtn
        ? el("div", { class: "row wrap gap-2" }, [
            repairBtn,
            el("span", { class: "hint" }, `${manualMissing} 个文件需手动放置，见下方清单`),
          ])
        : (repairBtn ? el("div", { class: "row gap-2" }, [repairBtn]) : null),
    ]);
  }

  card(label, valueNode, tone) {
    return el("div", { class: "setup-card" + (tone ? " is-" + tone : "") }, [
      decorativeLine(tone === "ok" ? "check" : "circle", "setup-state-mark"),
      el("div", { class: "setup-card-label" }, esc(label)),
      valueNode,
    ]);
  }

  // ------------------------------------------------------------- 镜像

  renderMirrorCard() {
    const hosts = this.mirrorHosts();
    if (!hosts.length) return null;
    const probing = this.mirrorProbing;
    const results = this.mirrorResults;
    // 结果里还有 Python、pip 等来源，「最快」只在列出的模型镜像之间比较。
    const fastest = (results?.items || [])
      .filter((item) => item.ok && hosts.includes(item.host))
      .sort((a, b) => b.speed_bps - a.speed_bps)[0]?.host || "";
    const rows = hosts.map((host) => {
      const r = (results?.items || []).find((item) => item.host === host);
      const isPreferred = this.preferredHost === host;
      const isFastest = fastest === host && !isPreferred;
      const badges = [];
      if (isPreferred) badges.push(el("span", { class: "badge ok" }, "已优选"));
      else if (isFastest) badges.push(el("span", { class: "badge primary" }, "最快"));
      let metric = el("span", { class: "setup-card-value muted" }, probing ? "测速中…" : "未测速");
      if (r) {
        metric = r.ok
          ? el("span", { class: "setup-card-value" }, [
              esc(fmtSpeed(r.speed_bps)),
              el("span", { class: "setup-card-sub" }, esc(` · ${r.route === "proxy" ? "代理" : "直连"} · 首字节 ${Math.round(r.latency_ms)}ms`)),
            ])
          : el("span", { class: "setup-card-value", style: "color:var(--danger)" }, esc(`不可用 ${r.error || ""}`.trim()));
      }
      const setBtn = el("button", {
        class: "btn btn-sm", type: "button", dataset: { mirrorPrefer: host },
        disabled: isPreferred || probing,
      }, esc("设为优选"));
      return el("div", { class: "setup-mirror-row" }, [
        el("span", { class: "m-name mono" }, esc(host)),
        metric,
        el("div", { class: "row gap-2" }, [...badges, setBtn]),
      ]);
    });
    const actions = el("div", { class: "row wrap gap-2" }, [
      el("button", { class: "btn btn-sm", id: "setup-mirror-probe", type: "button", disabled: probing },
        [ic("refresh"), esc(probing ? "测速中…" : "镜像测速")]),
      this.preferredHost
        ? el("button", { class: "btn btn-sm", id: "setup-mirror-auto", type: "button", disabled: probing }, esc("恢复自动"))
        : null,
      el("span", { class: "hint" }, this.preferredHost ? "下载优先使用你选的镜像，失败或过慢时自动换源。" : "开始安装时会自动测速，选择最快的来源和线路。"),
    ]);
    return el("section", { id: "setup-mirrors", class: "section-card" }, [
      el("div", { class: "sec-head" }, [
        el("div", {}, [
          el("h3", {}, "下载镜像"),
          el("div", { class: "hint" }, this.proxyDisplay ? `已识别代理 ${this.proxyDisplay}，每个来源会比较直连和代理。` : "未检测到可用代理，全部使用直连。"),
        ]),
      ]),
      el("div", { class: "sec-body stack-2" }, [...rows, actions]),
    ]);
  }

  mirrorHosts() {
    const hosts = this.capabilities?.source_hosts || [];
    return hosts.slice(0, 6);
  }

  async probeMirrors() {
    if (this.mirrorProbing) return;
    this.mirrorProbing = true;
    this.mirrorResults = null;
    this.render();
    try {
      const results = await withDeadline((signal) => api.setupMirrorProbe({ signal }), 50000, "镜像测速超时");
      this.mirrorResults = results;
      this.proxyDisplay = results?.proxy || "";
    } catch (error) {
      toast("镜像测速失败：" + error.message, "err");
    } finally {
      this.mirrorProbing = false;
      this.render();
    }
  }

  async preferMirror(host) {
    try {
      const result = await api.setupSetMirrorPreference(host || "");
      this.preferredHost = result?.preferred_host || "";
      toast(host ? `已优选 ${host}` : "已恢复自动顺序", "ok");
      this.render();
    } catch (error) {
      toast("设置优选失败：" + error.message, "err");
    }
  }

  // ------------------------------------------------------------- 手动文件

  renderManual() {
    const missing = (this.summary?.manual || []).filter((m) => !m.present);
    if (!missing.length) return null;
    // summary 的 manual 只有 {name, present}；dest 从 capabilities 补齐
    const destByName = new Map((this.capabilities?.manual_files || []).map((mf) => [mf.name, mf.dest]));
    return el("section", { id: "setup-manual", class: "section-card" }, [
      el("div", { class: "sec-head" }, [
        el("div", {}, [
          el("h3", {}, "需手动放置的文件"),
          el("div", { class: "hint" }, "以下文件无法自动下载，请放入对应目录后重新扫描。"),
        ]),
      ]),
      el("div", { class: "sec-body" }, missing.map((m) => el("div", { class: "setup-manual-row" }, [
        el("span", { class: "m-name" }, esc(m.name)),
        el("span", { class: "m-sub" }, esc(destByName.get(m.name) || m.name)),
      ]))),
    ]);
  }

  // ------------------------------------------------------------- 计划

  renderPlan() {
    const profiles = (this.capabilities?.profiles || [])
      .filter((id) => !HIDDEN_PROFILES.has(id) && PROFILE_LABELS[id]);
    const plan = this.plan;
    const chips = profiles.map((id) => {
      const chip = el("button", {
        class: "setup-profile-chip" + (this.profile === id ? " on" : ""),
        type: "button",
        role: "radio",
        "aria-checked": this.profile === id ? "true" : "false",
        dataset: { profile: id },
      }, [
        decorativeLine("circle", "setup-profile-ring"),
        el("span", { class: "setup-profile-name" }, esc(PROFILE_LABELS[id] || id)),
      ]);
      chip.addEventListener("click", () => void this.chooseProfile(id));
      return chip;
    });

    let planArea;
    if (this.planning) {
      planArea = el("div", { class: "setup-plan-area" }, [loadingState("正在生成安装计划", { compact: true })]);
    } else if (plan) {
      planArea = this.renderPlanSteps(plan);
    } else {
      planArea = el("div", { class: "setup-plan-area hint" }, [
        decorativeLine("underline", "setup-plan-rule"),
        "选择一个档案以生成安装计划。",
      ]);
    }
    // 未配置 ComfyUI 根目录时，普通档案装不了（后端会拒绝），直接给出指引
    const noRoot = !this.summary?.root;
    const profileRow = noRoot
      ? el("div", { class: "notice warn" }, [
          "未检测到 ComfyUI 根目录：请先在上方「根目录」卡片点击「选择目录」，",
          "或点右上角「从零装机」选定空目录自动安装全套环境。",
        ])
      : el("div", { class: "setup-profile-row", role: "radiogroup", "aria-label": "安装档案" }, chips);

    const insufficient = this.planDiskInsufficient(plan);
    const startBtn = el("button", {
      class: "btn btn-primary setup-start",
      type: "button",
      id: "setup-start",
      disabled: !plan || this.starting || insufficient,
      title: insufficient ? "磁盘空间不足：请更换目录或清理磁盘" : "",
    }, [ic("play"), esc(this.starting ? "正在启动…" : "开始安装")]);
    if (plan && !this.starting) startBtn.addEventListener("click", () => void this.startInstall());

    return el("section", { id: "setup-plan", class: "section-card" }, [
      el("div", { class: "sec-head" }, [
        el("div", {}, [
          el("h3", {}, "安装计划"),
          el("div", { class: "hint" }, "按档案安装缺失的节点与模型；已就绪的项目会自动跳过。"),
        ]),
        el("button", { class: "btn btn-sm", type: "button", id: "setup-bootstrap" }, [ic("play"), esc("从零装机")]),
      ]),
      el("div", { class: "sec-body" }, [
        profileRow,
        planArea,
        plan ? this.renderPlanMeta(plan) : null,
        el("div", { class: "row gap-2 setup-start-row" }, [startBtn]),
      ]),
    ]);
  }

  renderPlanMeta(plan) {
    const parts = [];
    const disk = this.summary?.disk || {};
    const free = disk.free_bytes || 0;
    if (plan.estimated_bytes > 0) parts.push(el("span", { class: "badge neutral" }, esc(`约需下载 ${fmtBytes(plan.estimated_bytes)}`)));
    if (disk.available) parts.push(el("span", { class: "badge neutral" }, esc(`磁盘剩余 ${fmtBytes(free)}`)));
    const insufficient = disk.available && plan.estimated_bytes > free;
    if (insufficient) parts.push(el("span", { class: "badge warn" }, "磁盘空间不足"));
    if (plan.manual_required) parts.push(el("span", { class: "badge warn" }, "需手动放置文件"));
    if (plan.steps?.length) parts.push(el("span", { class: "badge neutral" }, esc(`${plan.steps.length} 个步骤`)));
    return el("div", { class: "row wrap gap-2" }, parts);
  }

  planDiskInsufficient(plan) {
    const disk = this.summary?.disk || {};
    return !!(disk.available && plan?.estimated_bytes > (disk.free_bytes || 0));
  }

  renderPlanSteps(plan) {
    const steps = plan.steps || [];
    if (!steps.length) return el("div", { class: "notice info" }, "没有需要安装的项目，环境已就绪。");
    return el("ol", { class: "setup-steps is-plan" }, steps.map((step) => el("li", { class: "setup-step" }, [
      el("span", { class: "setup-step-pill" }, esc(STEP_LABELS[step.kind] || step.kind)),
      el("div", { class: "grow" }, [
        el("div", { class: "setup-step-label" }, esc(localizeStepLabel(step.label))),
        el("div", { class: "setup-step-sub" }, esc(this.stepItemNames(step))),
      ]),
    ])));
  }

  stepItemNames(step) {
    const items = step.items || [];
    if (!items.length) return step.kind === "pip" ? (step.packages || []).join("、") : "";
    return items.map((item) => item.name || item.id).join("、");
  }

  // ------------------------------------------------------------- job 面板

  renderJobPanel() {
    const panel = el("div", { id: "setup-job-panel", class: "section-card" });
    this.renderJobPanelInto(panel);
    return panel;
  }

  renderJobPanelInto(panel) {
    const job = this.jobData;
    if (!job) {
      panel.replaceChildren(el("div", { class: "sec-body" }, [loadingState("正在同步任务状态", { compact: true })]));
      return;
    }
    const head = el("div", { class: "sec-head" }, [
      el("div", {}, [
        el("h3", {}, this.jobHeadTitle(job.status)),
        el("div", { class: "hint" }, this.jobHeadHint(job)),
      ]),
      el("span", { class: "badge " + this.jobStatusCls(job.status) }, esc(this.jobStatusLabel(job.status))),
    ]);
    const body = el("div", { class: "sec-body" }, [
      this.renderJobStatusLine(job),
      this.renderJobSteps(job),
      this.renderJobActions(job),
      this.showRuntimeLog ? el("pre", { class: "setup-runtime-log", tabindex: "0", "aria-label": "安装日志" },
        esc([...(job.runtime_log || []), job.error_message].filter(Boolean).join("\n") || "暂时没有日志")) : null,
    ]);
    panel.replaceChildren(head, body);
  }

  jobHeadTitle(status) {
    if (status === "success") return "安装完成";
    if (status === "failed") return "安装失败";
    if (status === "cancelled") return "已取消";
    if (status === "rolled_back") return "已回滚";
    if (status === "rolling_back") return "正在回滚";
    return "正在安装";
  }

  jobHeadHint(job) {
    if (!job.profile) return "";
    return PROFILE_LABELS[job.profile] ? `档案：${PROFILE_LABELS[job.profile]}` : `档案：${job.profile}`;
  }

  jobStatusLabel(status) {
    return { running: "进行中", pending: "排队中", success: "成功", failed: "失败", cancelled: "已取消", rolling_back: "回滚中", rolled_back: "已回滚" }[status] || status || "未知";
  }

  jobStatusCls(status) {
    return { running: "primary pulse", pending: "neutral", success: "ok", failed: "danger", cancelled: "neutral", rolling_back: "primary pulse", rolled_back: "neutral" }[status] || "neutral";
  }

  jobStatusText(job) {
    if (job.status === "failed") return job.error_message || "某一步骤失败";
    // 结束后不再显示最后一条下载消息，否则看起来像还在进行。
    if (!ACTIVE_STATUSES.has(job.status)) return "";
    // 所有在下载的组件（模型/节点/本体/Python 包）统一显示进度。
    if (this.currentItem?.size != null && this.currentItem.size > 0) {
      const item = this.currentItem;
      const parts = [`已下载 ${fmtBytes(item.done ?? item.size)}`];
      if (item.total) parts.push(`共 ${fmtBytes(item.total)}`);
      if (item.percent != null) parts.unshift(`${item.percent.toFixed(1)}%`);
      if (item.speed_bps) parts.push(`${fmtSpeed(item.speed_bps)}`);
      const eta = fmtEta(item.eta_s);
      if (eta) parts.push(`剩余 ${eta}`);
      return `正在下载 ${item.id} · ${parts.join(" · ")}`;
    }
    if (this.runtimeNote || job.runtime_message) return this.runtimeNote || job.runtime_message;
    if (this.currentItem) return "正在安装组件";
    if (this.currentPip) return `正在安装依赖 ${this.currentPip}`;
    if (job.status === "rolling_back") return this.rollbackFailure ? `回滚受阻：${this.rollbackFailure}` : "正在恢复安装前的文件…";
    if (job.status === "running") {
      const running = job.steps.find((s) => s.status === "running");
      return running ? `正在执行：${localizeStepLabel(running.label)}` : "准备就绪";
    }
    return "";
  }

  renderJobStatusLine(job) {
    let text = this.jobStatusText(job);
    if (!text) { this.lastStatusText = ""; return null; }
    if (text !== this.lastStatusText) {
      const now = performance.now();
      if (now - this.lastStatusUpdate < 500) {
        text = this.lastStatusText; // 文本状态 ≤2/s：500ms 窗口内沿用旧文本，避免闪跳
      } else {
        this.lastStatusText = text;
        this.lastStatusUpdate = now;
      }
    }
    return el("div", { class: "setup-job-status" }, esc(text));
  }

  renderJobSteps(job) {
    if (!job.steps?.length) return el("div", { class: "hint" }, "任务已提交，等待开始…");
    return el("ol", { class: "setup-steps" }, job.steps.map((step) => this.renderJobStep(step)));
  }

  renderJobStep(step) {
    const running = step.status === "running";
    const sub = [];
    if (running && ["models", "nodes", "comfyui", "python_runtime", "requirements"].includes(step.kind)) {
      const item = this.currentItem;
      if (item && item.percent != null && item.total) {
        sub.push(el("div", { class: "setup-progress" }, [
          el("div", { class: "progress" }, [
            el("i", { style: `width:${Math.max(0, Math.min(100, item.percent)).toFixed(1)}%` }),
          ]),
          el("span", { class: "setup-progress-meta" }, esc(
            `${fmtBytes(item.done ?? 0)} / ${fmtBytes(item.total)}${item.speed_bps ? ` · ${fmtSpeed(item.speed_bps)}` : ""}`
          )),
        ]));
      } else {
        sub.push(loadingState(
          item ? `正在下载 ${item.id}${item.size ? ` · ${fmtBytes(item.size)}` : ""}`
            : this.runtimeNote || this.jobData?.runtime_message || "正在准备",
          { compact: true },
        ));
      }
    } else if (running) {
      sub.push(el("div", { class: "hint" }, "执行中…"));
    }
    if (step.error_message) sub.push(el("div", { class: "setup-step-err" }, esc(step.error_message)));
    else if (step.items_total > 0 && !running) sub.push(el("div", { class: "hint" }, esc(`${step.items_done}/${step.items_total} 项完成`)));
    return el("li", { class: "setup-step is-" + (step.status || "pending") }, [
      el("span", { class: "setup-step-pill is-" + (step.status || "pending") }, [
        step.status === "success" || step.status === "failed"
          ? decorativeLine(step.status === "success" ? "check" : "cross", "setup-step-mark")
          : null,
        esc(this.stepStatusText(step)),
      ]),
      el("div", { class: "grow" }, [
        el("div", { class: "setup-step-label" }, esc(localizeStepLabel(step.label))),
        ...sub,
      ]),
    ]);
  }

  stepStatusText(step) {
    if (step.status === "running") return "进行中";
    if (step.status === "success") return "完成";
    if (step.status === "failed") return "失败";
    if (step.status === "cancelled") return "已取消";
    return "等待";
  }

  renderJobActions(job) {
    const actions = [];
    if (job.status === "running" || job.status === "pending") {
      actions.push(el("button", { class: "btn btn-danger btn-sm", id: "setup-cancel", type: "button" }, [ic("x"), esc("取消安装")]));
    }
    if (job.status === "failed") {
      actions.push(el("button", { class: "btn btn-sm", id: "setup-retry", type: "button", disabled: this.retrying }, [ic("restore"), esc("重试")]));
      actions.push(el("button", {
        class: "btn btn-sm", id: "setup-retry-mirror", type: "button",
        "aria-expanded": String(this.showRetryMirrors), disabled: this.retrying,
      }, [ic("refresh"), esc("换镜像重试")]));
      actions.push(el("button", {
        class: "btn btn-sm", id: "setup-job-log", type: "button", "aria-expanded": String(this.showRuntimeLog),
      }, [ic("file"), esc(this.showRuntimeLog ? "收起日志" : "查看日志")]));
      if (this.showRetryMirrors) {
        const runtime = job.steps?.some((step) =>
          step.status === "failed" && ["python_runtime", "comfyui", "requirements"].includes(step.kind));
        const hosts = runtime ? (this.capabilities?.runtime_hosts || []) : this.mirrorHosts();
        const select = el("select", { id: "setup-retry-host", class: "input", "aria-label": "下载镜像" },
          hosts.map((host) => el("option", { value: host }, esc(host))));
        actions.push(el("div", { class: "row wrap gap-2" }, [
          select,
          el("button", { class: "btn btn-sm", type: "button", disabled: !hosts.length || this.retrying,
            onclick: () => void this.retryJob(select.value) }, "用此镜像重试"),
        ]));
      }
      actions.push(el("button", { class: "btn btn-sm", id: "setup-rollback", type: "button" }, [ic("trash"), esc("回滚本次安装")]));
    }
    if (["success", "failed", "cancelled", "rolled_back"].includes(job.status)) {
      actions.push(el("button", { class: "btn btn-primary btn-sm", id: "setup-reprobe", type: "button" }, [ic("refresh"), esc("重新探测")]));
      actions.push(el("button", { class: "btn btn-sm", id: "setup-back", type: "button" }, [ic("check"), esc("完成")]));
    }
    if (job.status === "success") {
      actions.push(el("div", { class: "setup-restart-hint" }, job.profile?.split(":").pop() === "bootstrap"
        ? "安装完成。请双击安装目录旁的「启动 ComfyUI.bat」启动，WineFox 会自动连接。"
        : "安装完成。ComfyUI 重启后会自动重新探测；也可以点「重新探测」立即刷新 Bridge 与模型列表。"));
    }
    if (!actions.length) return null;
    const wrap = el("div", { class: "row wrap gap-2 setup-job-actions" }, actions);
    if (ACTIVE_STATUSES.has(job.status)) {
      const cancel = $("#setup-cancel", wrap);
      if (cancel) cancel.addEventListener("click", () => void this.cancelJob());
    }
    if (job.status === "failed") {
      $("#setup-retry", wrap)?.addEventListener("click", () => void this.retryJob());
      $("#setup-retry-mirror", wrap)?.addEventListener("click", () => {
        this.showRetryMirrors = !this.showRetryMirrors;
        this._scheduleJobRender();
      });
      $("#setup-job-log", wrap)?.addEventListener("click", () => {
        this.showRuntimeLog = !this.showRuntimeLog;
        if (this.showRuntimeLog) void this.syncJob();
        this._scheduleJobRender();
      });
      $("#setup-rollback", wrap)?.addEventListener("click", () => void this.rollbackJob());
    }
    if (["success", "failed", "cancelled", "rolled_back"].includes(job.status)) {
      $("#setup-reprobe", wrap)?.addEventListener("click", () => void this.reprobe());
      $("#setup-back", wrap)?.addEventListener("click", () => void this.finishToPlan());
    }
    return wrap;
  }

  // ------------------------------------------------------------- 事件/SSE

  _scheduleJobRender() {
    if (this._disposed || this.pendingFrame || this.pendingRenderTimer) return;
    const delay = Math.max(0, 250 - (performance.now() - this.lastJobRender));
    if (delay > 0) {
      this.pendingRenderTimer = setTimeout(() => {
        this.pendingRenderTimer = null;
        this._scheduleJobRender();
      }, delay);
      return;
    }
    this.pendingFrame = requestAnimationFrame(() => {
      this.pendingFrame = null;
      if (this._disposed) return;
      const now = performance.now();
      this.lastJobRender = now;
      const panel = $("#setup-job-panel", this.root);
      if (panel) this.renderJobPanelInto(panel);
      else this.render();
    });
  }

  openJob(jobId, seed) {
    this.closeStream();
    clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.activeJobId = jobId;
    this.jobData = seed ? { ...seed } : null;
    this.currentItem = null;
    this.currentPip = null;
    this.rollbackFailure = null;
    this.runtimeNote = "";
    this.showRetryMirrors = false;
    this.showRuntimeLog = false;
    this.render();
    void this.syncJob();
    this.subscribeJob(jobId);
  }

  async syncJob() {
    if (!this.activeJobId || this._disposed) return;
    const jobId = this.activeJobId;
    try {
      const job = await api.setupJob(jobId);
      if (this.activeJobId !== jobId || this._disposed) return;
      this.applySnapshot(job);
    } catch { /* 忽略，SSE 会补全状态 */ }
  }

  applySnapshot(job) {
    const wasActive = this.jobIsActive();
    this.jobData = job;
    this.currentItem = job.current_item ? { ...job.current_item } : null;
    this.currentPip = null;
    this.runtimeNote = job.runtime_message || "";
    if (wasActive && !this.jobIsActive()) this.finishJob();
    else this._scheduleJobRender();
  }

  subscribeJob(jobId) {
    this.closeStream();
    this.sseHealthy = false;
    if (!streamsEvents()) {
      this.schedulePoll(500);
      return;
    }
    let source;
    try {
      source = new EventSource(api.setupJobEventsUrl(jobId));
    } catch {
      this.schedulePoll(500);
      return;
    }
    this.eventSource = source;
    source.onmessage = (event) => {
      if (this._disposed || this.activeJobId !== jobId || this.eventSource !== source) return;
      this.sseHealthy = true;
      if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      this._onEvent(data);
    };
    source.onerror = () => {
      if (this._disposed || this.activeJobId !== jobId || this.eventSource !== source) return;
      // 服务器在终止事件后主动结束流；此时无需轮询，直接关闭。
      if (!this.jobIsActive()) { this.closeStream(); return; }
      // SSE 失败/中断 → 退化为轮询（指数退避）；EventSource 会自动重连。
      this.sseHealthy = false;
      this.schedulePoll(500);
    };
  }

  jobIsActive() {
    const status = this.jobData?.status;
    return ACTIVE_STATUSES.has(status) || (!status && !!this.activeJobId);
  }

  schedulePoll(delay) {
    if (this.pollTimer || this._disposed) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (!this.activeJobId || this._disposed) return;
      const jobId = this.activeJobId;
      void (async () => {
        try {
          const job = await api.setupJob(jobId);
          if (this.activeJobId !== jobId || this._disposed) return;
          this.pollDelay = 1000;
          this.applySnapshot(job);
          if (this.jobIsActive()) this.schedulePoll(this.pollDelay);
        } catch {
          if (this.activeJobId !== jobId || this._disposed) return;
          this.pollDelay = Math.min(this.pollDelay * 2, 10000);
          if (this.jobIsActive()) this.schedulePoll(this.pollDelay);
        }
      })();
    }, delay);
  }

  closeStream() {
    if (this.eventSource) {
      try { this.eventSource.close(); } catch { /* 忽略 */ }
      this.eventSource = null;
    }
  }

  _onEvent(event) {
    if (this._disposed) return;
    const job = this.jobData || (this.jobData = { id: this.activeJobId, profile: "", status: "running", steps: [], error_code: null, error_message: null });
    switch (event.type) {
      case "job_started":
        job.profile = event.profile || job.profile;
        job.status = "running";
        break;
      case "step_started": {
        const step = job.steps?.[event.step];
        if (step) { step.status = "running"; step.error_message = null; }
        break;
      }
      case "step_finished": {
        const step = job.steps?.[event.step];
        // 后端取消路径会发 status="cancelled"，不能一律记成功
        if (step) step.status = event.status === "cancelled" ? "cancelled" : "success";
        // item_finished 被后端节流（0.5s），步骤收尾时清掉残留的当前项
        if (this.currentItem && this.currentItem.step === event.step) this.currentItem = null;
        if (this.currentPip) this.currentPip = null;
        break;
      }
      case "step_failed": {
        const step = job.steps?.[event.step];
        if (step) { step.status = "failed"; step.error_code = event.code; step.error_message = event.message; }
        job.error_code = job.error_code || event.code;
        job.error_message = event.message;
        this.currentItem = null;
        this.currentPip = null;
        break;
      }
      case "item_started":
        this.currentItem = { id: event.id, type: event.kind, step: event.step, size: 0, done: 0, total: null, speed_bps: null, eta_s: null, percent: null };
        this.currentPip = null;
        break;
      case "item_finished":
        this.currentItem = null;
        break;
      case "item_progress":
        if (this.currentItem && this.currentItem.id === event.id) {
          this.currentItem.size = event.size ?? event.done ?? this.currentItem.size;
          this.currentItem.done = event.done ?? this.currentItem.done;
          this.currentItem.total = event.total ?? this.currentItem.total;
          this.currentItem.speed_bps = event.speed_bps ?? this.currentItem.speed_bps;
          this.currentItem.eta_s = event.eta_s ?? this.currentItem.eta_s;
          this.currentItem.percent = event.percent ?? this.currentItem.percent;
        }
        break;
      case "pip_started":
        this.currentPip = event.package;
        this.currentItem = null;
        break;
      case "bridge_installed":
        break;
      case "gpu_detected":
        this.runtimeNote = event.cuda
          ? `检测到 NVIDIA 显卡（CUDA ${event.cuda}），PyTorch 将使用 ${event.torch_index} 官方源`
          : `未检测到 NVIDIA 显卡，PyTorch 将使用 CPU 版本`;
        break;
      case "runtime_skipped":
        this.runtimeNote = `${event.component === "comfyui" ? "ComfyUI" : "Python"} 已存在，自动跳过`;
        break;
      case "runtime_progress":
        this.runtimeNote = event.message || "";
        break;
      case "runtime_installed":
        this.runtimeNote = event.component === "requirements"
          ? `依赖安装完成（${event.torch || ""}）`
          : `${event.component === "comfyui" ? "ComfyUI" : "Python 运行时"} 安装完成`;
        break;
      case "job_finished":
        job.status = event.status || "success";
        this.currentItem = null;
        this.currentPip = null;
        this.finishJob();
        break;
      case "job_cancelled":
        job.status = "cancelled";
        this.currentItem = null;
        this.currentPip = null;
        this.finishJob();
        break;
      case "rollback_started":
        job.status = "rolling_back";
        break;
      case "rollback_finished":
        job.status = event.status || "rolled_back";
        this.currentItem = null;
        this.currentPip = null;
        this.finishJob();
        break;
      case "rollback_item_failed":
        this.rollbackFailure = event.message;
        break;
      case "keepalive":
        break;
      default:
        break;
    }
    if (!["job_finished", "job_cancelled", "rollback_finished"].includes(event.type)) {
      this._scheduleJobRender();
    }
  }

  finishJob() {
    this.closeStream();
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
    this.pollDelay = 1000;
    this._scheduleJobRender();
    void this.refreshSummary();
  }

  async refreshSummary() {
    const token = ++this.loadToken;
    try {
      const summary = await api.setupSummary();
      if (token !== this.loadToken || this._disposed) return;
      this.summary = summary;
      this._scheduleJobRender();
    } catch { /* 保留旧 summary */ }
  }

  // ------------------------------------------------------------- 操作

  async startBootstrap() {
    if (this.planning) return;
    const result = await pickDirectory("comfyui_root");
    if (!result.ok || !result.path) {
      if (result.error && !/未选择|取消/.test(result.error)) toast(result.error, "warn");
      return;
    }
    this.profile = "bootstrap";
    this.installRoot = result.path;
    this.plan = null;
    this.planning = true;
    this.render();
    try {
      const plan = await api.setupPlan({ profile: "bootstrap", only_missing: false, root: result.path });
      if (this.profile !== "bootstrap" || this._disposed) return;
      this.plan = plan;
      this.planning = false;
      this.render();
      toast("已生成从零装机计划，确认后点击“开始安装”", "ok");
    } catch (error) {
      if (this._disposed) return;
      this.planning = false;
      this.profile = null;
      this.installRoot = "";
      this.render();
      toast("无法生成装机计划：" + error.message, "err");
    }
  }

  async chooseProfile(id) {
    if (this.planning) return;
    this.profile = id;
    this.plan = null;
    this.planning = true;
    this.render();
    try {
      const plan = await api.setupPlan({ profile: id, only_missing: true });
      if (this.profile !== id || this._disposed) return;
      this.plan = plan;
      this.planning = false;
      this.render();
    } catch (error) {
      if (this.profile !== id || this._disposed) return;
      this.planning = false;
      this.render();
      toast("生成计划失败：" + error.message, "err");
    }
  }

  async repair() {
    if (this.planning) return;
    this.profile = "repair";
    this.plan = null;
    this.planning = true;
    this.render();
    try {
      const plan = await api.setupPlan({ repair: true });
      if (this._disposed) return;
      this.plan = plan;
      this.planning = false;
      this.render();
    } catch (error) {
      if (this._disposed) return;
      this.planning = false;
      this.render();
      toast("生成修复计划失败：" + error.message, "err");
    }
  }

  async startInstall() {
    if (!this.plan || this.starting) return;
    this.starting = true;
    this.render();
    try {
      const root = this.profile === "bootstrap" ? this.installRoot : this.selectedRoot;
      const job = await api.setupStartJob({ plan: this.plan, root: root || undefined });
      if (job.root_warning) toast(job.root_warning, "warn");
      if (root) this.selectedRoot = root;
      this.starting = false;
      this.plan = null;
      this.profile = null;
      this.installRoot = "";
      this.openJob(job.id);
    } catch (error) {
      this.starting = false;
      this.render();
      toast("无法开始安装：" + error.message, "err");
    }
  }

  async cancelJob() {
    if (!this.activeJobId) return;
    try {
      await api.setupCancelJob(this.activeJobId);
    } catch (error) {
      toast("取消失败：" + error.message, "err");
    }
  }

  async retryJob(host = "") {
    if (!this.activeJobId || this.retrying) return;
    const jobId = this.activeJobId;
    this.retrying = true;
    this._scheduleJobRender();
    try {
      if (host) {
        const preference = await api.setupSetMirrorPreference(host);
        this.preferredHost = preference?.preferred_host || host;
      }
      if (this.activeJobId !== jobId) return;
      const result = await api.setupRetryJob(jobId);
      if (this.activeJobId === jobId) this.openJob(result.id);
    } catch (error) {
      toast("重试失败：" + error.message, "err");
    } finally {
      this.retrying = false;
      this._scheduleJobRender();
    }
  }

  async rollbackJob() {
    if (!this.activeJobId) return;
    try {
      await api.setupRollbackJob(this.activeJobId);
      // 回滚事件经 SSE 到达；这里先本地置位避免空窗
      this.jobData.status = "rolling_back";
      this._scheduleJobRender();
    } catch (error) {
      toast("回滚失败：" + error.message, "err");
    }
  }

  async reprobe() {
    const button = $("#setup-reprobe", this.root);
    if (button) button.disabled = true;
    try {
      const result = await api.setupReprobe();
      toast(result.bridge?.installed ? "已重新探测，Bridge 可用" : "已重新探测，但 Bridge 尚未就绪", result.bridge?.installed ? "ok" : "warn");
      await this.load();
    } catch (error) {
      toast("重新探测失败：" + error.message, "err");
      if (button) button.disabled = false;
    }
  }

  finishToPlan() {
    this.activeJobId = null;
    this.jobData = null;
    this.currentItem = null;
    this.currentPip = null;
    this.rollbackFailure = null;
    this.closeStream();
    void this.load();
  }

  async rescan() {
    const button = $("#setup-rescan", this.root);
    if (button) button.disabled = true;
    try {
      await api.setupScan({ force: true });
      await this.load();
    } catch (error) {
      toast("重新扫描失败：" + error.message, "err");
    } finally {
      if (button) button.disabled = false;
    }
  }

  async pickRoot() {
    const result = await pickDirectory("comfyui_root");
    if (!result.ok || !result.path) {
      toast(result.error || "未选择目录", "warn");
      return;
    }
    try {
      const status = await api.setupScan({ root: result.path, force: true });
      store.invalidateModelCatalog();
      store.set("settings", null);
      this.selectedRoot = result.path;
      this.plan = null;
      this.profile = null;
      await this.load();
      toast(status.root_warning || "已切换根目录", status.root_warning ? "warn" : "ok");
    } catch (error) {
      toast("目录校验失败：" + error.message, "err");
    }
  }
}
