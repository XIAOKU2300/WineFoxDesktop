/* WineFox Desktop — 诊断页
 * 版本 / ComfyUI 状态 / 节点缺失 / 配置健康 / 脱敏日志导出。
 * 完全离线可用：任何请求失败都以「不可用」状态呈现，不抛错。
 */
import { el, $, $$, ic, esc, sanitizeName, toast, downloadText, loadingState } from "../utils.js";
import { api } from "../api.js";
import { store } from "../store.js";
import { decorativeLine } from "../paper-art.js";

export class DiagnosticsView {
  constructor() {
    this.data = null;
    this.error = null;
    this.loadToken = 0;
    this.loading = false;
    this.detailTimer = null;
    this.requestControllers = new Set();
  }

  mount(container) {
    this.root = container;
    this.render();
    const prefetched = store.get("diagnostics");
    if (prefetched) {
      this.data = prefetched;
      this.renderBody();
    } else {
      void this.load();
    }
  }

  render() {
    const root = this.root;
    root.innerHTML = "";
    root.append(
      el("div", { class: "view-head" }, [
        el("div", {}, [
          el("h1", { class: "h1" }, "诊断"),
          el("div", { class: "lead" }, "环境信息与健康检查；导出日志已脱敏，不含密钥与绝对路径。"),
        ]),
        el("div", { class: "toolbar" }, [
          el("button", { class: "btn btn-sm", id: "d-refresh", type: "button" }, [ic("refresh"), esc("重新检查")]),
          el("button", { class: "btn btn-sm", id: "d-export", type: "button" }, [ic("download"), esc("导出脱敏日志")]),
        ]),
      ]),
      el("div", { id: "d-body", class: "stack-4" }, [loadingState("正在汇集诊断信息")]),
    );
    $("#d-refresh", root)?.addEventListener("click", () => { void this.load(); });
    $("#d-export", root)?.addEventListener("click", () => { void this.exportLogs(); });
  }

  async load() {
    if (this.loading) return;
    const body = $("#d-body", this.root);
    if (!body?.isConnected) return;
    const token = ++this.loadToken;
    this.loading = true;
    const refresh = $("#d-refresh", this.root);
    if (refresh) refresh.disabled = true;
    this.cancelDetailRender();
    body.replaceChildren(loadingState("正在汇集诊断信息"));
    try {
      const data = await this.withDeadline((signal) => this.requestDiagnostics(signal), 12000, "诊断请求超过 12 秒，已取消本次等待");
      if (token !== this.loadToken) return;
      this.data = data;
      this.error = null;
      store.set("diagnostics", data);
    } catch (e) {
      if (token !== this.loadToken) return;
      this.data = null;
      this.error = e;
    } finally {
      if (token === this.loadToken) {
        this.loading = false;
        if (refresh) refresh.disabled = false;
      }
    }
    if (token !== this.loadToken) return;
    this.renderBody();
  }

  async requestDiagnostics(signal) {
    return await api.diagnostics({ signal });
  }

  renderBody() {
    const body = $("#d-body", this.root);
    if (!body) return;
    const renderToken = ++this.loadToken;
    this.cancelDetailRender();
    body.replaceChildren();
    if (!this.data) {
      body.append(
        el("div", { class: "card card-pad stack-3" }, [
          el("div", { class: "row gap-3" }, [ic("warn"), el("b", {}, "无法获取诊断数据")]),
          decorativeLine("cross", "wf-offline-art wf-ink"),
          el("p", { class: "text-sm text-muted" }, esc(this.error?.message || "后端服务不可用。诊断页仍然可用：请检查 WineFox 服务是否已启动。")),
        ]),
      );
      return;
    }
    const d = this.data;
    const app = d.app || {};
    const plugin = d.plugin || {};
    const cf = d.comfyui || {};
    const nodes = d.nodes || {};
    const catalog = d.catalog || {};
    const location = d.comfyui_location;
    const locationReason = {
      loopback_and_root: "回环地址，且已选根目录存在",
      non_loopback: "连接地址不是回环地址",
      missing_root: "回环地址，未找到已选根目录",
      invalid_address: "没有有效的 ComfyUI 地址",
    };
    const cfg = Array.isArray(d.config_health) ? d.config_health : [];
    const failures = Array.isArray(d.failures) ? d.failures : [];
    const connected = Boolean(cf.connected ?? cf.online ?? cf.status === "ok");
    const workflowReady = catalog.compatible_workflows == null
      ? `${catalog.valid_workflows ?? 0} / ${catalog.workflows ?? 0} 个结构有效`
      : `${catalog.compatible_workflows} / ${catalog.workflows ?? 0} 个可用`;

    const grid = el("div", { class: "diag-grid" }, [
      this.item("WineFox 应用", esc(app.name || "WineFox Desktop"), esc(app.version || "—"), esc(app.build || "")),
      this.item("源插件版本", esc(plugin.version || "—"), esc(plugin.name || "ComfyUI Pro"), esc(plugin.runtime || "桌面适配")),
      this.item(
        "ComfyUI 服务",
        connected
          ? [el("span", { class: "badge ok" }, "已连接"), cf.version ? el("span", { class: "mono" }, esc(cf.version)) : null]
          : el("span", { class: "badge danger" }, "未连接"),
        esc(cf.url ? urlHost(cf.url) : "未配置地址"),
        cf.latency_ms != null ? esc(`检测耗时 ${Math.round(cf.latency_ms)} ms`) : esc(cf.error?.message || "等待连接检测"),
      ),
      this.item(
        "ComfyUI 节点",
        nodes.total != null ? esc(`${nodes.total} 个`) : "未取得",
        nodes.missing?.length
          ? el("span", { class: "badge warn" }, esc(`${nodes.missing.length} 个缺失`))
          : el("span", { class: "badge ok" }, "无缺失项"),
        esc(nodes.detail || "节点数据来自最近一次连接检测"),
      ),
      location ? this.item("ComfyUI 位置", location.kind === "local" ? "本机" : "远程",
        locationReason[location.reason] || "") : null,
      this.item("工作流", esc(workflowReady), esc(`${catalog.valid_workflows ?? 0} 个结构校验通过`), "仅统计图像工作流"),
      this.item("模型资源", esc(`${catalog.checkpoints ?? 0} / ${catalog.loras ?? 0}`), "checkpoint / LoRA", esc(`已载入 ${catalog.lora_profiles ?? 0} 份别名档案`)),
    ]);
    body.append(grid);

    const sources = d.character_sources?.sources;
    if (Array.isArray(sources) && sources.length) {
      body.append(el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [el("h3", {}, "角色数据源")]),
        el("div", { class: "sec-body" }, [
          el("ul", { class: "character-source-list" }, sources.map((source) => el("li", {}, [
            el("span", {}, esc(source.base_url)),
            el("span", { class: "text-muted" }, esc(source.checked_at
              ? `${source.status_code ?? "无响应"} · ${new Date(source.checked_at).toLocaleString()}`
              : "未检测")),
          ]))),
        ]),
      ]));
    }

    if (failures.length) {
      const visibleFailures = failures.slice(0, 16);
      body.append(
        el("div", { class: "section-card" }, [
          el("div", { class: "sec-head" }, [el("h3", {}, "需要处理")]),
          el("div", { class: "sec-body stack-2" }, [
            ...visibleFailures.map((failure) =>
              el("div", { class: "model-row" }, [
                el("div", { class: "grow" }, [
                  el("div", { class: "m-name" }, esc(failure.message || failure.code || "诊断项异常")),
                  failure.action ? el("div", { class: "m-sub" }, esc(failure.action)) : null,
                ]),
                el("span", { class: `badge ${failure.status === "fail" ? "danger" : "warn"}` }, esc(failure.code || "注意")),
              ])),
            failures.length > visibleFailures.length
              ? el("p", { class: "text-sm text-muted" }, `另有 ${failures.length - visibleFailures.length} 项，已在导出的诊断日志中保留。`)
              : null,
          ]),
        ]),
      );
    }

    // 配置健康
    const visibleConfig = cfg.slice(0, 24);
    body.append(
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [el("h3", {}, "配置健康")]),
        el("div", { class: "sec-body stack-2" }, cfg.length ? visibleConfig.map((c) =>
          el("div", { class: "model-row" }, [
            el("div", { class: "grow" }, [el("div", { class: "m-name" }, esc(c.label || c.id)), el("div", { class: "m-sub" }, esc(c.detail || ""))]),
            el("span", { class: "badge " + ({ ok: "ok", warn: "warn", fail: "danger" }[c.status] || "") }, [
              decorativeLine(c.status === "ok" ? "check" : c.status === "fail" ? "cross" : "circle", "wf-status-mark wf-ink"),
              esc({ ok: "正常", warn: "注意", fail: "异常" }[c.status] || c.status),
            ]),
          ])) : el("p", { class: "text-sm text-muted" }, "无配置项")),
        ]),
    );

    const details = el("div", { class: "stack-4" }, [loadingState("正在整理节点与日志", { compact: true })]);
    body.append(details);
    this.detailTimer = setTimeout(() => {
      this.detailTimer = null;
      if (renderToken !== this.loadToken || !details.isConnected) return;
      details.replaceChildren(...this.buildDetails(d));
    }, 0);
  }

  cancelDetailRender() {
    if (this.detailTimer != null) clearTimeout(this.detailTimer);
    this.detailTimer = null;
  }

  buildDetails(data) {
    const result = [];
    const nodes = data.nodes || {};
    const missing = Array.isArray(nodes.missing) ? nodes.missing : [];
    const visibleMissing = missing.slice(0, 80);
    if (visibleMissing.length) {
      result.push(
        el("div", { class: "section-card" }, [
          el("div", { class: "sec-head" }, [el("h3", {}, "缺失节点")]),
          el("div", { class: "sec-body stack-2" }, [
            ...visibleMissing.map((name) => el("div", { class: "model-row missing" }, [
              el("div", { class: "grow" }, [el("div", { class: "m-name" }, esc(sanitizeName(name)))]),
              el("span", { class: "m-warn" }, "请通过 ComfyUI Manager 安装后重启"),
            ])),
            missing.length > visibleMissing.length
              ? el("p", { class: "text-sm text-muted" }, `其余 ${missing.length - visibleMissing.length} 项请查看导出的诊断日志。`)
              : null,
          ]),
        ]),
      );
    }

    // Node details come from this same snapshot. Never trigger a second probe.
    const customNodes = Array.isArray(nodes.items) ? nodes.items : [];
    const visibleNodes = customNodes.slice(0, 120);
    if (visibleNodes.length) {
      result.push(
        el("div", { class: "section-card" }, [
          el("div", { class: "sec-head" }, [el("h3", {}, "自定义节点")]),
          el("div", { class: "sec-body stack-2" }, visibleNodes.map((node) =>
            el("div", { class: "model-row" + (node.installed === false ? " missing" : "") }, [
              el("div", { class: "grow" }, [el("div", { class: "m-name" }, esc(sanitizeName(node.name)))]),
              el("span", { class: "badge " + (node.installed === false ? "warn" : "ok") }, node.installed === false ? "缺失" : "就绪"),
            ]))),
        ]),
      );
    }

    const logTail = data.log_tail || {};
    const lines = Array.isArray(logTail.lines) ? logTail.lines.slice(-80) : [];
    result.push(
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [el("h3", {}, "日志摘要"), el("span", { class: "text-xs text-muted" }, esc(logTail.truncated ? "已截断" : "已脱敏"))]),
        el("div", { class: "sec-body" }, lines.length
          ? el("div", { class: "log-box", tabindex: "0", "aria-label": "日志摘要" }, lines.map((line) => this.logLine(line)))
          : el("p", { class: "text-sm text-muted" }, esc(logTail.detail || "当前还没有可读取的运行日志。"))),
      ]),
    );
    return result;
  }

  item(label, value, sub, hint) {
    const children = [
      el("div", { class: "d-label" }, esc(label)),
      el("div", { class: "d-value" }, value),
    ];
    if (sub) children.push(el("div", { class: "d-sub" }, sub));
    if (hint) children.push(el("div", { class: "d-sub" }, hint));
    return el("div", { class: "card card-pad diag-item" }, children);
  }

  logLine(line) {
    const m = String(line);
    const span = el("span", {});
    if (/error|失败|exception/i.test(m)) span.className = "le";
    else if (/warn|警告/i.test(m)) span.className = "lw";
    else if (/info|信息/i.test(m)) span.className = "li";
    span.textContent = m + "\n";
    return span;
  }

  async exportLogs() {
    const btn = $("#d-export", this.root);
    if (btn?.disabled) return;
    if (btn) btn.disabled = true;
    try {
      const res = await this.withDeadline((signal) => api.exportDiagnostics({ signal }), 10000, "导出诊断信息超时");
      const content = res.content || JSON.stringify(res, null, 2);
      downloadText(`winefox_diagnostics_${new Date().toISOString().slice(0, 10)}.log`, content, "text/plain");
      toast("已导出脱敏日志", "ok");
    } catch (e) {
      // 离线：导出当前可见诊断信息
      const fallback = JSON.stringify({ note: "后端不可用，导出为本地摘要", error: e.message, generated_at: new Date().toISOString(), diagnostics: this.data }, null, 2);
      downloadText(`winefox_diagnostics_${new Date().toISOString().slice(0, 10)}.json`, fallback, "application/json");
      toast("后端不可用，已导出本地摘要", "warn");
    }
    if (btn) btn.disabled = false;
  }

  withDeadline(run, ms, message) {
    const controller = new AbortController();
    this.requestControllers.add(controller);
    return withDeadline(run, ms, message, controller)
      .finally(() => this.requestControllers.delete(controller));
  }

  deactivate() {
    this.loadToken += 1;
    this.loading = false;
    this.cancelDetailRender();
    this.requestControllers.forEach((controller) => controller.abort());
    this.requestControllers.clear();
  }

  activate() {
    if (!this.data && !this.loading) void this.load();
  }
}

function urlHost(url) {
  try { return new URL(url).host; } catch { return "—"; }
}

function withDeadline(run, ms, message, controller = new AbortController()) {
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
