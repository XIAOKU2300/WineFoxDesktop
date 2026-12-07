/* WineFox Desktop — 设置页
 * 分组：ComfyUI / TLS / 认证 / AI 提供商 / 默认参数 / 界面。
 * 密钥只显示配置状态（GET /secrets），值仅写入不回读；token 不落 localStorage。
 */
import { el, $, $$, ic, esc, toast, loadingState, updateBridge, fmtBytesSize, fmtSpeed } from "../utils.js";
import { api } from "../api.js";
import { store } from "../store.js";
import { decorativeLine } from "../paper-art.js";

const RELEASES_URL = "https://github.com/XIAOKU2300/WineFoxDesktop/releases/latest";
const CHARACTER_SOURCE_ERROR = "角色数据源仅支持 https://safebooru.donmai.us 或 https://danbooru.donmai.us";
const CHARACTER_SOURCES = ["https://danbooru.donmai.us", "https://safebooru.donmai.us"];
const CHARACTER_SOURCE_REASONS = {
  forbidden: "访问被拒绝（403）", timeout: "连接超时", connection_failed: "无法连接",
  rate_limited: "访问过于频繁（429）", invalid_response: "响应格式无效",
};
function characterSourceUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    if (parsed.protocol !== "https:" || !["safebooru.donmai.us", "danbooru.donmai.us"].includes(parsed.hostname) ||
        parsed.username || parsed.password || parsed.port || parsed.pathname !== "/" || parsed.search || parsed.hash) return "";
    return parsed.origin;
  } catch { return ""; }
}

export class SettingsView {
  constructor() {
    this.section = "comfyui";
    this.settings = null;
    this.secrets = [];
    this.loaded = false;
    this.sectionNodes = new Map();
    this.sectionToken = 0;
    this.loadToken = 0;
    this.saving = false;
    this.probing = false;
  }

  async mount(container) {
    this.root = container;
    this.section = this.consumeSectionRequest() || this.section;
    this.render();
    const token = ++this.loadToken;
    const cachedSettings = store.get("settings");
    const cachedSecrets = store.get("secrets");
    const [settingsResult, secretsResult] = await Promise.allSettled([
      cachedSettings ? Promise.resolve(cachedSettings) : withDeadline((signal) => api.settings({ signal }), 6000, "读取设置超时"),
      cachedSecrets ? Promise.resolve(cachedSecrets) : withDeadline((signal) => api.secrets({ signal }), 6000, "读取密钥状态超时"),
    ]);
    if (token !== this.loadToken) return;
    this.settings = settingsResult.status === "fulfilled" ? settingsResult.value : null;
    this.secrets = secretsResult.status === "fulfilled" ? secretsResult.value?.items || [] : [];
    if (this.settings) store.set("settings", this.settings);
    if (secretsResult.status === "fulfilled") store.set("secrets", { items: this.secrets });
    this.renderBody();
    this.loaded = true;
  }

  consumeSectionRequest() {
    const section = store.get("settingsSection");
    store.set("settingsSection", null);
    return typeof this[`sec_${section}`] === "function" ? section : null;
  }

  async activate() {
    const section = this.consumeSectionRequest();
    if (section) this.activateSection(section);
    if (store.get("settings")) return;
    try {
      this.settings = await withDeadline((signal) => api.settings({ signal }), 6000, "读取设置超时");
      store.set("settings", this.settings);
      this.sectionNodes.delete("lora");
      if (this.section === "lora") this.renderBody();
    } catch { /* Keep the settings draft if refreshing fails. */ }
  }

  render() {
    const root = this.root;
    root.innerHTML = "";
    root.append(
      el("div", { class: "view-head" }, [
        el("div", {}, [
          el("h1", { class: "h1" }, "设置"),
          el("div", { class: "lead" }, "连接与默认行为。密钥只显示配置状态，不显示内容。"),
        ]),
      ]),
      el("div", { class: "settings-layout" }, [
        el("nav", { class: "settings-nav", "aria-label": "设置分类" }, [
          ["comfyui", "ComfyUI 连接"], ["tls", "TLS"], ["auth", "认证与密钥"], ["ai_provider", "AI 提供商"], ["character_recognition", "角色识别"], ["lora", "网络与 LoRA"], ["defaults", "默认参数"], ["ui", "界面"], ["about", "关于与更新"],
        ].map(([id, label]) => {
          const b = el("button", { type: "button", "aria-current": this.section === id ? "true" : "false", dataset: { sec: id } }, esc(label));
          b.append(decorativeLine("circle", "wf-section-ring"));
          b.addEventListener("click", () => this.activateSection(id));
          return b;
        })),
        el("div", { class: "settings-main", id: "s-body" }, [loadingState("正在读取设置")]),
      ]),
    );
    this.bindEvents();
    this._eventsBound = true;
  }

  renderNav() {
    $$(".settings-nav button", this.root).forEach((b) => b.setAttribute("aria-current", b.dataset.sec === this.section ? "true" : "false"));
  }

  activateSection(section) {
    if (section === this.section) return;
    this.section = section;
    this.renderNav();
    if (this.sectionNodes.has(section)) {
      this.renderBody();
      return;
    }
    const token = ++this.sectionToken;
    const body = $("#s-body", this.root);
    body?.replaceChildren(loadingState("正在整理设置", { compact: true }));
    requestAnimationFrame(() => {
      setTimeout(() => {
        if (token === this.sectionToken && section === this.section) this.renderBody();
      }, 0);
    });
  }

  renderBody() {
    const body = $("#s-body", this.root);
    if (!body) return;
    if (!this.settings) {
      body.replaceChildren(el("div", { class: "empty" }, [ic("warn"), el("div", { class: "empty-title" }, "无法读取设置"), el("div", { class: "empty-desc" }, "请检查后端服务是否可用。")]));
      return;
    }
    let nodes = this.sectionNodes.get(this.section);
    if (!nodes) {
      const content = this[`sec_${this.section}`]();
      // replaceChildren 收到 null 会渲染出文本 "null"，这里统一过滤掉空项。
      nodes = (Array.isArray(content) ? content : [content]).filter(Boolean);
      this.sectionNodes.set(this.section, nodes);
      body.replaceChildren(...nodes);
      this.attachSaveButtons();
      if (this.section === "about") this.bindAboutEvents();
      if (this.section === "character_recognition") void this.refreshCharacterSources();
      return;
    }
    body.replaceChildren(...nodes.filter(Boolean));
    if (this.section === "character_recognition") void this.refreshCharacterSources();
  }

  input(id, value, opts = {}) {
    return el("input", { id, class: "input", type: "text", value: value ?? "", ...opts });
  }

  select(id, options, value) {
    return el("select", { id, class: "select" }, options.map((o) => {
      const [v, label] = Array.isArray(o) ? o : [o, o];
      return el("option", { value: v, selected: String(value) === String(v) }, esc(label));
    }));
  }

  /* ---------- ComfyUI ---------- */
  sec_comfyui() {
    const s = this.settings?.comfyui || {};
    return [
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [el("h3", {}, "ComfyUI 连接"), el("span", { class: "badge ok" }, "配置状态正常")]),
        el("div", { class: "sec-body" }, [
          el("div", { class: "field" }, [
            el("label", { for: "s-srv" }, "服务地址"),
            this.input("s-srv", s.server_address, { placeholder: "http://127.0.0.1:8188", autocomplete: "url" }),
            el("span", { class: "hint" }, "本地默认 http://127.0.0.1:8188"),
          ]),
          el("div", { class: "form-row" }, [
            el("div", { class: "field" }, [
              el("label", { for: "s-timeout" }, "连接超时（秒）"),
              this.input("s-timeout", s.connect_timeout ?? 30, { type: "number", min: "3" }),
            ]),
            el("div", { class: "field" }, [
              el("label", { for: "s-readtimeout" }, "读取超时（秒）"),
              this.input("s-readtimeout", s.read_timeout ?? 300, { type: "number", min: "10" }),
            ]),
          ]),
          el("button", { class: "btn btn-sm", id: "s-test", type: "button" }, [ic("refresh"), esc("测试连接")]),
        ]),
      ]),
    ];
  }

  /* ---------- LoRA 下载 ---------- */
  sec_lora() {
    const l = this.settings?.lora_download || {};
    const remote = this.settings?.comfyui_location?.kind === "remote";
    const scanHint = remote ? "当前连接的是远程 ComfyUI，LoRA 以服务器为准" : "扫描本机 LoRA 目录，把已有文件登记进本地库";
    return [
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [
          el("h3", {}, "LoRA 下载"),
          el("button", { class: "btn btn-sm", id: "s-lora-test", type: "button" }, [ic("refresh"), esc("测试下载链路")]),
        ]),
        el("div", { class: "sec-body" }, [
          el("div", { class: "field" }, [
            el("label", { for: "s-lora-mode" }, "下载模式"),
            this.select("s-lora-mode", [
              ["auto", "自动"],
              ["local", "本地下载"],
              ["comfyui_bridge", "ComfyUI Bridge"],
            ], l.mode || "auto"),
            el("span", { class: "hint" }, "auto：填了（或自动识别到）本地目录就本地下载，否则交给 ComfyUI 所在机器下载。"),
          ]),
          el("div", { class: "field" }, [
            el("label", { for: "s-lora-dir" }, "本地下载目录"),
            el("div", { class: "row gap-2" }, [
              this.input("s-lora-dir", l.local_dir || "", { placeholder: "ComfyUI 的 models/loras 目录，可留空自动识别", autocomplete: "off", spellcheck: "false" }),
              el("button", { class: "btn btn-sm", type: "button", id: "s-lora-scan", disabled: remote, title: scanHint }, [ic("refresh"), esc("扫描本机 LoRA")]),
            ]),
            el("span", { class: "hint" }, remote ? scanHint : "可留空，使用已选 ComfyUI 根目录下的 models/loras。"),
          ]),
          el("div", { class: "field" }, [
            el("label", { for: "s-lora-proxy" }, "搜索与下载代理（可选）"),
            this.input("s-lora-proxy", l.proxy || "", { placeholder: "留空自动用系统代理；或填 http://127.0.0.1:7890", autocomplete: "off", spellcheck: "false" }),
            el("span", { class: "hint" }, "用于搜索、缩略图和本机下载；留空时自动使用 Windows 系统代理或 HTTPS_PROXY 环境变量。仅支持 HTTP(S) 代理（Clash 请填 Mixed/HTTP 端口，不要填 socks5 端口）。"),
          ]),
          el("div", { class: "field" }, [
            el("label", { for: "s-lora-bridge-proxy" }, "Bridge 出网代理（可选）"),
            this.input("s-lora-bridge-proxy", l.bridge_proxy || "", { placeholder: "远程 ComfyUI 的代理，例如 http://192.168.0.114:7890", autocomplete: "off", spellcheck: "false" }),
            el("span", { class: "hint" }, "仅在 ComfyUI Bridge 所在机器需要单独代理时填写；留空自动复用上面的代理。"),
          ]),
          el("div", { class: "field" }, [
            el("label", { for: "s-lora-timeout" }, "来源请求超时（秒）"),
            this.input("s-lora-timeout", l.request_timeout ?? 60, { type: "number", min: "10", max: "180", step: "1" }),
            el("span", { class: "hint" }, "网络较慢时可调高；单次关键词搜索仍会使用更短预算，避免整个页面卡死。"),
          ]),
        ]),
      ]),
    ];
  }

  /* ---------- TLS ---------- */
  sec_tls() {
    const t = this.settings?.tls || {};
    return [
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [el("h3", {}, "TLS 传输")]),
        el("div", { class: "sec-body" }, [
          el("label", { class: "check" }, [
            el("input", { type: "checkbox", id: "s-tls-on", checked: !!t.enabled }),
            el("span", { class: "box" }, [ic("check")]),
            el("span", {}, esc("启用 HTTPS 传输")),
          ]),
          el("div", { id: "s-tls-sub", class: "stack-3" }, [
            el("label", { class: "check" }, [
              el("input", { type: "checkbox", id: "s-tls-verify", checked: t.verify !== false }),
              el("span", { class: "box" }, [ic("check")]),
              el("span", {}, esc("校验服务器证书")),
            ]),
            el("label", { class: "check" }, [
              el("input", { type: "checkbox", id: "s-tls-ca", checked: !!t.ca_configured }),
              el("span", { class: "box" }, [ic("check")]),
              el("span", {}, esc("使用自定义 CA 证书")),
            ]),
          ]),
          el("div", { class: "hint" }, "自签名或内网证书通常需要关闭证书校验或配置自定义 CA。"),
        ]),
      ]),
    ];
  }

  /* ---------- 认证与密钥 ---------- */
  sec_auth() {
    const a = this.settings?.auth || {};
    return [
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [el("h3", {}, "认证方式")]),
        el("div", { class: "sec-body" }, [
          el("div", { class: "field" }, [
            el("label", { for: "s-amode" }, "认证模式"),
            this.select("s-amode", [["none", "无需认证"], ["bearer", "Bearer Token / API Key"], ["basic", "Basic 用户名密码"]], a.mode || "none"),
          ]),
        ]),
      ]),
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [el("h3", {}, "密钥状态")]),
        el("div", { class: "sec-body stack-2" }, [
          el("div", { class: "notice info civitai-credential-guide" }, [
            el("b", {}, "Civitai 下载凭证获取方法"),
            el("ol", {}, [
              el("li", {}, "优先使用 API Key：登录 Civitai，打开账户设置，在 API Keys 区域创建 Key，然后填入下方的 Civitai API Token。绝大多数资源凭它即可下载。"),
              el("li", {}, "个别资源仍返回 HTTP 401 时才需要 Cookie：已登录 Civitai 的浏览器按 F12 → Network → 刷新页面 → 点第一个请求 → Request Headers 里整行复制 cookie。填入时直接整段粘贴即可，程序会自动清理前缀和多余内容。"),
              el("li", {}, "配置后可到 设置 → LoRA 下载 点击“测试下载链路”一键检查代理、连通性和凭证。"),
              el("li", {}, "Cookie 等同账户登录凭证，只能保存在自己的电脑；不要截图、发群或提交到 Git。失效后重新抓取。"),
            ]),
            el("a", { class: "btn btn-sm", href: "https://civitai.com/user/account", target: "_blank", rel: "noopener noreferrer" }, "打开 Civitai 账户设置"),
          ]),
          this.secretRows(),
        ]),
      ]),
    ];
  }

  secretRows(definitions = null) {
    const defaults = definitions || [
      { key: "comfyui_api_key", label: "ComfyUI API Key", desc: "用于反向代理 / 网关认证" },
      { key: "civitai_api_token", label: "Civitai API Token", desc: "公开 API 和有权限的资源下载" },
      { key: "civitai_cookie", label: "Civitai 登录 Cookie", desc: "作者要求登录的资源下载；从已登录浏览器复制 Cookie" },
      { key: "huggingface_api_token", label: "Hugging Face Token", desc: "需要权限的 Hugging Face 下载" },
      { key: "comfyui_bridge_token", label: "ComfyUI Bridge Token", desc: "远端 Bridge 启用鉴权时填写" },
      { key: "comfyui_client_cert", label: "客户端证书（可选）", desc: "mTLS 双向认证" },
      { key: "tls_ca_cert", label: "自定义 CA 证书", desc: "受信任的本地根证书" },
    ];
    const rows = defaults.map((d) => {
      const st = this.secrets.find((x) => x.key === d.key);
      const configured = !!st?.configured;
      return el("div", { class: "secret-row" }, [
        el("div", { class: "grow" }, [
          el("div", { class: "s-name" }, esc(d.label)),
          el("div", { class: "s-desc" }, esc(d.desc)),
        ]),
        configured
          ? el("span", { class: "badge ok" }, `已配置${st.updated_at ? " · " + esc(st.updated_at) : ""}`)
          : el("span", { class: "badge warn" }, "未配置"),
        configured
          ? el("button", { class: "btn btn-sm btn-danger", type: "button", "data-clear": d.key, "aria-label": `清除 ${d.label}` }, "清除")
          : el("button", { class: "btn btn-sm", type: "button", "data-set": d.key, "aria-label": `设置 ${d.label}` }, "设置"),
      ]);
    });
    const wrap = el("div", { class: "stack-2" }, rows);
    wrap.addEventListener("click", (e) => {
      const setBtn = e.target.closest("[data-set]");
      const clearBtn = e.target.closest("[data-clear]");
      if (setBtn) this.setSecretDialog(setBtn.dataset.set);
      if (clearBtn && !clearBtn.disabled) {
        clearBtn.disabled = true;
        const key = clearBtn.dataset.clear;
        void (async () => {
          try {
            await withDeadline((signal) => api.clearSecret(key, { signal }), 6000, "清除密钥超时");
            this.setSecretState(key, false);
            toast("已清除", "ok");
          } catch (err) {
            clearBtn.disabled = false;
            toast("操作失败：" + err.message, "err");
          }
        })();
      }
    });
    return wrap;
  }

  setSecretState(key, configured) {
    const current = this.secrets.find((item) => item.key === key) || { key };
    this.secrets = this.secrets.filter((item) => item.key !== key);
    this.secrets.push({ ...current, key, configured, updated_at: configured ? current.updated_at : null });
    store.set("secrets", { items: this.secrets });

    for (const root of [this.root, ...[...this.sectionNodes.values()].flat()]) {
      if (!root) continue;
      const buttons = $$('button[data-set], button[data-clear]', root);
      for (const button of buttons) {
        if ((button.dataset.set || button.dataset.clear) !== key) continue;
        const row = button.closest(".secret-row");
        const badge = row?.querySelector(".badge");
        const label = row?.querySelector(".s-name")?.textContent || key;
        if (badge) {
          badge.className = `badge ${configured ? "ok" : "warn"}`;
          badge.textContent = configured ? "已配置" : "未配置";
        }
        delete button.dataset.set;
        delete button.dataset.clear;
        if (configured) button.dataset.clear = key;
        else button.dataset.set = key;
        button.className = configured ? "btn btn-sm btn-danger" : "btn btn-sm";
        button.textContent = configured ? "清除" : "设置";
        button.setAttribute("aria-label", `${configured ? "清除" : "设置"} ${label}`);
        button.disabled = false;
      }
    }
  }

  setSecretDialog(key) {
    const label = ({ comfyui_api_key: "ComfyUI API Key", ai_api_key: "提示词 AI API Key", vision_api_key: "视觉理解 AI API Key", civitai_api_token: "Civitai API Token", civitai_cookie: "Civitai 登录 Cookie", huggingface_api_token: "Hugging Face Token", comfyui_bridge_token: "ComfyUI Bridge Token", comfyui_client_cert: "客户端证书", tls_ca_cert: "自定义 CA 证书" })[key] || key;
    const isApiKey = new Set(["comfyui_api_key", "ai_api_key", "vision_api_key", "civitai_api_token", "civitai_cookie", "huggingface_api_token", "comfyui_bridge_token"]).has(key);
    const overlay = el("div", { class: "overlay", role: "dialog", "aria-modal": "true", "aria-labelledby": "sk-title", "aria-describedby": "sk-desc" });
    overlay.append(el("div", { class: "modal" }, [
      el("div", { class: "modal-head" }, [el("h3", { id: "sk-title" }, esc(`设置 ${label}`)), el("button", { class: "icon-btn", type: "button", "aria-label": "关闭" }, [ic("x")])]),
      el("div", { class: "modal-body" }, [
        el("p", { class: "text-sm text-muted", id: "sk-desc" }, key === "civitai_api_token"
          ? "登录 Civitai → 账户设置 → API Keys 创建并复制 Key（推荐，优先用它即可下载绝大多数资源）。"
          : key === "civitai_cookie"
            ? "仅在 API Token 仍返回 401 时使用。复制方法：已登录 civitai.com 的浏览器按 F12 → Network（网络）→ 刷新页面 → 点第一个请求 → Request Headers（请求标头）→ 找到 cookie 一行，整行复制。直接粘贴即可，程序会自动去掉 cookie: 前缀和多余内容。Cookie 等同登录凭证，请勿分享。"
            : "密钥仅写入后端本机存储，界面不会回显；不会存储到浏览器 localStorage。"),
        (key === "civitai_api_token" || key === "civitai_cookie")
          ? el("p", { class: "text-sm" }, [
              el("a", { href: "https://civitai.com/user/account", target: "_blank", rel: "noopener noreferrer" }, "打开 Civitai 账户设置 ↗"),
            ])
          : null,
        isApiKey
          ? (key === "civitai_cookie"
              ? el("div", { class: "field" }, [
                  el("label", { for: "sk-val" }, "Cookie（可直接整段粘贴，支持多行）"),
                  el("textarea", { id: "sk-val", class: "textarea mono", rows: 5, autocomplete: "off", spellcheck: "false", placeholder: "cookie: civitai_token=…; …" }),
                ])
              : el("div", { class: "field" }, [
                  el("label", { for: "sk-val" }, "API Key / Token"),
                  el("input", { id: "sk-val", class: "input", type: "password", autocomplete: "new-password" }),
                ]))
          : el("div", { class: "field" }, [
            el("label", { for: "sk-val" }, "证书内容（PEM）"),
            el("textarea", { id: "sk-val", class: "textarea mono", rows: 6, placeholder: "-----BEGIN CERTIFICATE-----…" }),
          ]),
      ]),
      el("div", { class: "modal-foot" }, [
        el("button", { class: "btn", type: "button", id: "sk-cancel" }, "取消"),
        el("button", { class: "btn btn-primary", type: "button", id: "sk-save" }, "保存"),
      ]),
    ]));
    const previousFocus = document.activeElement;
    document.body.append(overlay);
    const close = () => {
      overlay.remove();
      document.removeEventListener("keydown", onKey);
      previousFocus?.focus();
    };
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    overlay.querySelector(".modal-head .icon-btn").addEventListener("click", close);
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key !== "Tab") return;
      const focusable = $$("button:not([disabled]), input:not([disabled]), textarea:not([disabled])", overlay);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    $("#sk-cancel", overlay)?.addEventListener("click", close);
    $("#sk-save", overlay)?.addEventListener("click", async () => {
      const v = $("#sk-val", overlay).value.trim();
      if (!v) { toast("内容不能为空", "warn"); return; }
      const save = $("#sk-save", overlay);
      if (save?.disabled) return;
      if (save) disabledButton(save, true, "保存中…");
      try {
        await withDeadline((signal) => api.setSecret(key, v, { signal }), 6000, "保存密钥超时");
        this.setSecretState(key, true);
        close();
        toast("已保存", "ok");
      } catch (e) {
        if (save) disabledButton(save, false, "保存");
        toast("保存失败：" + e.message, "err");
      }
    });
    $("#sk-val", overlay)?.focus();
  }

  /* ---------- AI 提供商 ---------- */
  sec_ai_provider() {
    const provider = this.settings?.ai_provider || {};
    const vision = this.settings?.vision_provider || {};
    const followsText = vision.follow_text_provider !== false;
    return [
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [
          el("h3", {}, "提示词 AI"),
          el("span", { class: "badge " + (provider.enabled ? "ok" : "") }, provider.enabled ? "已启用" : "未启用"),
        ]),
        el("div", { class: "sec-body" }, [
          el("label", { class: "check" }, [
            el("input", { type: "checkbox", id: "s-ai-enabled", checked: !!provider.enabled }),
            el("span", { class: "box" }, [ic("check")]),
            el("span", {}, esc("启用 AI 提示词优化")),
          ]),
          el("div", { class: "field" }, [
            el("label", { for: "s-ai-base-url" }, "Base URL"),
            this.input("s-ai-base-url", provider.base_url || "", {
              type: "url", placeholder: "https://api.openai.com/v1", autocomplete: "url", spellcheck: "false",
            }),
            el("span", { class: "hint" }, "填写 OpenAI 兼容接口的完整 /v1 地址。"),
          ]),
          el("div", { class: "form-row" }, [
            el("div", { class: "field" }, [
              el("label", { for: "s-ai-model" }, "主模型"),
              el("div", { class: "row gap-2" }, [
                this.input("s-ai-model", provider.model || "", { placeholder: "例如 gpt-4.1", autocomplete: "off", spellcheck: "false", list: "s-ai-model-list" }),
                el("button", { class: "btn btn-sm", type: "button", id: "s-ai-fetch-models", title: "从 Base URL 拉取可用模型列表" }, [ic("refresh"), esc("获取模型列表")]),
                el("button", { class: "btn btn-sm", type: "button", id: "s-ai-test-model", title: "用当前填写的配置发送一次最小请求" }, [ic("play"), esc("模型测试")]),
              ]),
              el("datalist", { id: "s-ai-model-list" }),
              el("span", { class: "hint", id: "s-ai-model-status" }, "用于提示词优化与主要文本任务。可拉取模型列表后直接选择。"),
            ]),
            el("div", { class: "field" }, [
              el("label", { for: "s-ai-utility-model" }, "轻量模型"),
              this.input("s-ai-utility-model", provider.utility_model || "", { placeholder: "例如 gpt-4.1-mini", autocomplete: "off", spellcheck: "false" }),
              el("span", { class: "hint" }, "用于快速分类和短文本任务。"),
            ]),
          ]),
          el("div", { class: "field" }, [
            el("label", { for: "s-ai-timeout" }, "请求超时（秒）"),
            this.input("s-ai-timeout", provider.timeout_seconds ?? 60, { type: "number", min: "5", max: "180", step: "1" }),
          ]),
          el("div", { class: "divider" }),
          el("div", { class: "field" }, [
            el("label", { id: "s-ai-key-label" }, "API Key"),
            el("div", { "aria-labelledby": "s-ai-key-label" }, this.secretRows([
              { key: "ai_api_key", label: "提示词 AI API Key", desc: "仅用于提示词优化和文本任务" },
            ])),
          ]),
          el("div", { class: "divider" }),
          el("div", { class: "field" }, [
            el("label", { class: "check" }, [
              el("input", { type: "checkbox", id: "s-prompt-injection-on", checked: !!(this.settings?.ui || {}).prompt_injection_enabled }),
              el("span", { class: "box" }, [ic("check")]),
              el("span", {}, esc("启用提示词注入（头部注入所有 AI 请求）")),
            ]),
            el("label", { for: "s-prompt-injection" }, "注入内容"),
            el("textarea", {
              id: "s-prompt-injection",
              rows: 4,
              placeholder: "任意指令文本。将作为最高优先级指令注入到每次 AI 请求的开头，AI 第一个读到的就是它",
              spellcheck: "false",
            }, esc((this.settings?.ui || {}).prompt_injection || "")),
            el("span", { class: "hint" }, "开启后，这段文字会拼到每一次 AI 请求（提示词转译、参考图理解、LoRA 匹配/搜索）system 提示词的最前面，是 AI 第一个读到的内容；会随请求消耗少量 token。关闭或留空即停用。「模型测试」诊断请求不注入。"),
          ]),
        ]),
      ]),
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [
          el("h3", {}, "视觉理解 AI"),
          el("span", { class: "badge " + (vision.enabled ? "ok" : "") }, vision.enabled ? "已启用" : "未启用"),
        ]),
        el("div", { class: "sec-body" }, [
          el("label", { class: "check" }, [
            el("input", { type: "checkbox", id: "s-vision-enabled", checked: !!vision.enabled }),
            el("span", { class: "box" }, [ic("check")]),
            el("span", {}, esc("启用参考图视觉理解")),
          ]),
          el("label", { class: "check" }, [
            el("input", { type: "checkbox", id: "s-vision-follow", checked: followsText }),
            el("span", { class: "box" }, [ic("check")]),
            el("span", {}, esc("跟随提示词 AI 的接口、模型和密钥")),
          ]),
          el("div", { class: "notice info" }, [
            ic("info", { width: "16", height: "16" }),
            el("span", { id: "s-vision-follow-note" }, followsText
              ? "当前沿用提示词 AI 的 Base URL、主模型和 API Key；视觉请求仍使用下方独立超时。"
              : "当前使用独立视觉接口和 vision_api_key，不会读取提示词 AI 的密钥。"),
          ]),
          el("div", { class: "field" }, [
            el("label", { for: "s-vision-base-url" }, "视觉 Base URL"),
            this.input("s-vision-base-url", vision.base_url || "", {
              type: "url", placeholder: "https://api.openai.com/v1", autocomplete: "url", spellcheck: "false", disabled: followsText,
            }),
          ]),
          el("div", { class: "form-row" }, [
            el("div", { class: "field" }, [
              el("label", { for: "s-vision-model" }, "视觉模型"),
              this.input("s-vision-model", vision.model || "", { placeholder: "例如 gpt-4.1", autocomplete: "off", spellcheck: "false", disabled: followsText }),
            ]),
            el("div", { class: "field" }, [
              el("label", { for: "s-vision-timeout" }, "请求超时（秒）"),
              this.input("s-vision-timeout", vision.timeout_seconds ?? 90, { type: "number", min: "5", max: "180", step: "1" }),
            ]),
          ]),
          el("div", { class: "divider" }),
          el("div", { class: "field" }, [
            el("label", { id: "s-vision-key-label" }, "独立 API Key"),
            el("div", { "aria-labelledby": "s-vision-key-label" }, this.secretRows([
              { key: "vision_api_key", label: "视觉理解 AI API Key", desc: "仅在关闭“跟随提示词 AI”时使用" },
            ])),
          ]),
        ]),
      ]),
    ];
  }

  /* ---------- 默认参数 ---------- */
  sec_defaults() {
    const d = this.settings?.defaults || {};
    const cat = store.get("catalog");
    const families = cat?.families || [];
    const workflows = (cat?.workflows || []).filter((workflow) => workflow.mode !== "video");
    return [
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [el("h3", {}, "默认参数")]),
        el("div", { class: "sec-body" }, [
          el("div", { class: "form-row" }, [
            el("div", { class: "field" }, [
              el("label", { for: "sd-family" }, "默认模型族"),
              el("select", { id: "sd-family", class: "select" }, families.length
                ? families.map((f) => el("option", { value: f.id, selected: (d.family || "anima") === f.id }, esc(f.label)))
                : [el("option", { value: "anima", selected: (d.family || "anima") === "anima" }, "Anima"), el("option", { value: "illustrious", selected: d.family === "illustrious" }, "Illustrious")]),
            ]),
            el("div", { class: "field" }, [
              el("label", { for: "sd-workflow" }, "默认工作流"),
              el("select", { id: "sd-workflow", class: "select" }, [
                el("option", { value: "", selected: !d.workflow }, "自动选择"),
                ...workflows.map((workflow) => el("option", {
                  value: workflow.id,
                  selected: d.workflow === workflow.id || d.workflow === workflow.name,
                }, esc(`[${workflow.family || "通用"} / ${workflow.mode || "通用"}] ${workflow.label}`))),
              ]),
              el("span", { class: "hint" }, `${workflows.length} 个内置工作流已载入。`),
            ]),
          ]),
          el("div", { class: "notice info" }, [
            ic("info", { width: "16", height: "16" }),
            el("span", {}, "步数、CFG、采样器和调度器默认使用工作流内置值；仅在生成页显式开启高级覆盖时才会改写。"),
          ]),
          el("div", { class: "form-row" }, [
            el("div", { class: "field" }, [
              el("label", { for: "sd-w" }, "默认宽度"),
              this.input("sd-w", d.width ?? 832, { type: "number", min: "256", max: "2048" }),
            ]),
            el("div", { class: "field" }, [
              el("label", { for: "sd-h" }, "默认高度"),
              this.input("sd-h", d.height ?? 1216, { type: "number", min: "256", max: "2048" }),
            ]),
          ]),
        ]),
      ]),
    ];
  }

  /* ---------- 界面 ---------- */
  sec_ui() {
    const u = this.settings?.ui || {};
    return [
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [el("h3", {}, "界面")]),
        el("div", { class: "sec-body" }, [
          el("div", { class: "field" }, [
            el("label", {}, "主题"),
            el("div", { class: "row gap-2" }, [
              el("button", { class: "cat-chip", type: "button", id: "s-theme-light", "aria-pressed": store.get("theme") === "light" ? "true" : "false" }, "浅色"),
              el("button", { class: "cat-chip", type: "button", id: "s-theme-dark", "aria-pressed": store.get("theme") === "dark" ? "true" : "false" }, "深色"),
              el("button", { class: "cat-chip", type: "button", id: "s-theme-pink", "aria-pressed": store.get("theme") === "pink" ? "true" : "false" }, "猛男粉"),
            ]),
            el("span", { class: "hint" }, "顶栏按钮或按 T 键循环切换。"),
          ]),
          el("label", { class: "check" }, [
            el("input", { type: "checkbox", id: "s-reduced", checked: u.reduced_motion ?? true }),
            el("span", { class: "box" }, [ic("check")]),
            el("span", {}, esc("减少动画 · 性能优先（跟随系统设置；低配设备自动启用）")),
          ]),
        ]),
      ]),
    ];
  }

  /* ---------- 事件（挂载时一次性绑定） ---------- */
  bindEvents() {
    const body = $("#s-body", this.root);
    if (!body) return;
    // TLS 开关联动子选项
    body.addEventListener("change", (e) => {
      if (e.target.id === "s-tls-on") {
        const sub = $("#s-tls-sub");
        if (sub) sub.hidden = !e.target.checked;
      }
      if (e.target.id === "s-vision-follow") {
        ["s-vision-base-url", "s-vision-model"].forEach((id) => {
          const input = body.querySelector("#" + id);
          if (input) input.disabled = e.target.checked;
        });
        const note = body.querySelector("#s-vision-follow-note");
        if (note) note.textContent = e.target.checked
          ? "当前沿用提示词 AI 的 Base URL、主模型和 API Key；视觉请求仍使用下方独立超时。"
          : "当前使用独立视觉接口和 vision_api_key，不会读取提示词 AI 的密钥。";
      }
    });
    body.addEventListener("click", (e) => {
      if (e.target.closest("#s-test")) {
        this.testConnection();
      }
      if (e.target.closest("#s-lora-test")) {
        void this.testLoraConnection();
      }
      if (e.target.closest("#s-lora-scan")) {
        void this.scanLocalLoras(e.target.closest("#s-lora-scan"));
      }
      if (e.target.closest("#s-ai-fetch-models")) {
        void this.fetchAiModels(e.target.closest("#s-ai-fetch-models"));
      }
      if (e.target.closest("#s-ai-test-model")) {
        void this.testAiModel(e.target.closest("#s-ai-test-model"));
      }
      const t = e.target.closest("#s-theme-light") || e.target.closest("#s-theme-dark") || e.target.closest("#s-theme-pink");
      if (t) {
        store.setTheme(t.id === "s-theme-light" ? "light" : t.id === "s-theme-dark" ? "dark" : "pink");
        $$(".cat-chip[aria-pressed]", body).forEach((c) => c.setAttribute("aria-pressed", "false"));
        t.setAttribute("aria-pressed", "true");
      }
    });
    // 保存按钮（委托）
    body.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-save-section]");
      if (btn) void this.saveSection(btn.dataset.saveSection, btn);
    });
  }

  attachSaveButtons() {
    const body = $("#s-body", this.root);
    if (!body) return;
    // 每个 section-card 底部追加保存按钮
    $$(".section-card", body).forEach((card) => {
      if (card.querySelector(".sec-save")) return;
      const btn = el("button", { class: "btn btn-primary sec-save", type: "button", "data-save-section": this.section, style: "align-self:flex-start" }, "保存");
      card.querySelector(".sec-body").append(btn);
    });
  }

  async testConnection() {
    if (this.probing) return;
    this.probing = true;
    const btn = $("#s-test", this.root);
    if (btn) disabledButton(btn, true, "检测中…");
    try {
      const res = await withDeadline((signal) => api.probe({ force: true }, { signal }), 12000, "连接检测超时，已取消本次等待");
      store.set("comfyui", res);
      toast(res.result === "ok" ? "连接正常" : "连接异常：" + (res.summary || ""), res.result === "ok" ? "ok" : "err");
    } catch (e) {
      toast("连接失败：" + e.message, "err");
    } finally {
      this.probing = false;
      if (btn) disabledButton(btn, false, "测试连接");
    }
  }

  /* 用输入框当前的 Base URL（未保存也能测）拉取模型列表；密钥用已保存的 Secret */
  aiTestPayload() {
    const payload = {};
    const baseUrl = $("#s-ai-base-url", this.root)?.value?.trim();
    if (baseUrl) payload.base_url = baseUrl;
    const model = $("#s-ai-model", this.root)?.value?.trim();
    if (model) payload.model = model;
    const timeout = parseInt($("#s-ai-timeout", this.root)?.value, 10);
    if (Number.isFinite(timeout)) payload.timeout_seconds = timeout;
    return payload;
  }

  setAiModelStatus(text, cls) {
    const status = $("#s-ai-model-status", this.root);
    if (status) {
      status.textContent = text;
      status.className = cls ? `hint ${cls}` : "hint";
    }
  }

  async fetchAiModels(btn) {
    if (this.fetchingAiModels) return;
    this.fetchingAiModels = true;
    if (btn) disabledButton(btn, true, "拉取中…");
    this.setAiModelStatus("正在获取模型列表…");
    try {
      const result = await api.aiListModels(this.aiTestPayload());
      const models = Array.isArray(result?.models) ? result.models : [];
      const list = $("#s-ai-model-list", this.root);
      if (list) list.replaceChildren(...models.slice(0, 300).map((m) => el("option", { value: m })));
      this.setAiModelStatus(
        models.length ? `获取到 ${result.count} 个模型，在主模型输入框中输入或选择` : "接口未返回任何模型",
        models.length ? "" : "warn",
      );
      if (models.length) $("#s-ai-model", this.root)?.focus();
    } catch (e) {
      this.setAiModelStatus("获取失败：" + e.message, "err");
    } finally {
      this.fetchingAiModels = false;
      if (btn) disabledButton(btn, false);
    }
  }

  async testAiModel(btn) {
    if (this.testingAiModel) return;
    this.testingAiModel = true;
    if (btn) disabledButton(btn, true, "测试中…");
    this.setAiModelStatus("正在测试模型…");
    try {
      const result = await api.aiTestModel(this.aiTestPayload());
      this.setAiModelStatus(`测试通过 · ${result.model} · ${result.latency_ms}ms · 回复「${(result.reply || "").slice(0, 40) || "—"}」${result.reasoning ? " · 这个模型会先思考再回答，出图前等待更久、用量更多" : ""}`);
    } catch (e) {
      this.setAiModelStatus("测试失败：" + e.message, "err");
    } finally {
      this.testingAiModel = false;
      if (btn) disabledButton(btn, false);
    }
  }

  async scanLocalLoras(btn) {
    if (this.scanningLoras || this.settings?.comfyui_location?.kind === "remote") return;
    this.scanningLoras = true;
    if (btn) disabledButton(btn, true, "扫描中…");
    try {
      const result = await api.loraScanLocal();
      const added = result?.added ?? 0;
      const matched = result?.matched_profiles ?? 0;
      toast(
        added > 0
          ? `已登记 ${added} 个本机 LoRA（${matched} 个匹配到角色档案）`
          : "扫描完成：目录里没有新文件（已登记的自动跳过）",
        "ok",
      );
      store.invalidateModelCatalog();
    } catch (e) {
      toast("扫描失败：" + e.message, "err");
    } finally {
      this.scanningLoras = false;
      if (btn) disabledButton(btn, false);
    }
  }

  async testLoraConnection() {
    const btn = $("#s-lora-test", this.root);
    if (btn) disabledButton(btn, true, "诊断中…");
    let report = null;
    try {
      report = await withDeadline((signal) => api.testLoraConnection({ signal }), 45000, "诊断超时，请稍后重试");
    } catch (e) {
      toast("诊断失败：" + e.message, "err");
      if (btn) disabledButton(btn, false, "测试下载链路");
      return;
    }
    if (btn) disabledButton(btn, false, "测试下载链路");
    this.showLoraTestReport(report);
  }

  showLoraTestReport(report) {
    const proxy = report?.proxy || {};
    const apiState = report?.api || {};
    const token = report?.token || {};
    const cookie = report?.cookie || {};
    const proxyLabel = proxy.value
      ? `${proxy.value}${proxy.source === "system" ? "（系统代理自动检测）" : proxy.source === "system-fallback" ? "（原代理不可达，已自动回退）" : ""}`
      : "未配置（直连）";
    const rows = [
      {
        name: "代理",
        state: proxy.reachable === null ? (proxy.value ? "ok" : "muted") : (proxy.reachable ? "ok" : "err"),
        text: (proxy.reachable === false
          ? `${proxyLabel} — ${proxy.error || "端口不可达"}`
          : proxy.error ? `${proxyLabel} — ${proxy.error}` : proxyLabel),
      },
      {
        name: "Civitai 连通",
        state: apiState.ok ? "ok" : "err",
        text: apiState.ok ? "可访问" : (apiState.error || "失败"),
      },
      {
        name: "Civitai API Token",
        state: !token.configured ? "muted" : (token.ok ? "ok" : "err"),
        text: !token.configured ? "未配置（多数资源可匿名下载）" : (token.ok ? "带凭据请求可访问；具体模型权限需下载时验证" : token.error || "请求失败"),
      },
      {
        name: "Civitai 登录 Cookie",
        state: !cookie.configured ? "muted" : (cookie.looks_valid ? "ok" : "warn"),
        text: !cookie.configured
          ? "未配置（仅受限资源需要）"
          : `${cookie.fields || 0} 个字段${cookie.looks_valid ? "，包含登录字段" : cookie.error ? "，" + cookie.error : ""}`,
      },
    ];
    const overlay = el("div", { class: "overlay", role: "dialog", "aria-modal": "true", "aria-labelledby": "lt-title" });
    overlay.append(el("div", { class: "modal" }, [
      el("div", { class: "modal-head" }, [
        el("h3", { id: "lt-title" }, report?.ok ? "来源 API 可访问" : "来源连接存在问题"),
        el("button", { class: "icon-btn", type: "button", "aria-label": "关闭" }, [ic("x")]),
      ]),
      el("div", { class: "modal-body" }, [
        el("div", { class: "stack-2" }, rows.map((row) => el("div", { class: "secret-row" }, [
          el("div", { class: "grow" }, [
            el("div", { class: "s-name" }, esc(row.name)),
            el("div", { class: "s-desc" }, esc(row.text)),
          ]),
          el("span", { class: "badge " + (row.state === "ok" ? "ok" : row.state === "err" ? "warn" : "") },
            row.state === "ok" ? "正常" : row.state === "err" ? "异常" : row.state === "warn" ? "可疑" : "—"),
        ]))),
        (report?.guidance || []).length
          ? el("div", { class: "notice warn" }, [
              el("b", {}, "建议操作"),
              el("ul", { style: "margin:6px 0 0 18px;padding:0" },
                report.guidance.map((item) => el("li", { class: "text-sm" }, esc(item)))),
            ])
          : el("div", { class: "notice info" }, "搜索与下载链路正常；如个别资源下载失败，多半是资源本身需要登录凭证。"),
      ]),
      el("div", { class: "modal-foot" }, [
        el("button", { class: "btn btn-primary", type: "button", id: "lt-close" }, "知道了"),
      ]),
    ]));
    document.body.append(overlay);
    const close = () => overlay.remove();
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    overlay.querySelector(".modal-head .icon-btn").addEventListener("click", close);
    $("#lt-close", overlay)?.addEventListener("click", close);
    document.addEventListener("keydown", function onKey(e) {
      if (e.key === "Escape") { close(); document.removeEventListener("keydown", onKey); }
    });
  }

  sec_character_recognition() {
    const settings = this.settings?.character_recognition || {};
    return [el("div", { class: "section-card" }, [
      el("div", { class: "sec-head" }, [el("h3", {}, "角色识别")]),
      el("div", { class: "sec-body stack-3" }, [
        el("label", { class: "row gap-2" }, [
          el("input", { id: "s-character-enabled", type: "checkbox", checked: settings.enabled !== false }),
          el("span", {}, "启用角色识别"),
        ]),
        el("div", { class: "field" }, [
          el("label", { for: "s-character-base-url" }, "首选角色数据源"),
          this.input("s-character-base-url", settings.base_urls?.[0] || settings.base_url || CHARACTER_SOURCES[0], { type: "url", autocomplete: "off", spellcheck: "false" }),
        ]),
        el("div", { id: "s-character-active", class: "text-sm text-muted" }, "当前使用：尚未连接"),
        el("ol", { id: "s-character-sources", class: "character-source-list" }),
        el("label", { class: "row gap-2" }, [
          el("input", { id: "s-character-appearance", type: "checkbox", checked: settings.appearance_default === true }),
          el("span", {}, "默认补全角色外貌"),
        ]),
        el("div", { class: "row wrap gap-2" }, [
          el("button", { id: "s-character-test", class: "btn btn-sm", type: "button", onclick: () => this.testCharacterConnection() }, [ic("link"), "测试连接"]),
          el("button", { id: "s-character-clear", class: "btn btn-sm", type: "button", onclick: () => this.confirmClearCharacterCache() }, [ic("trash"), "清空缓存"]),
        ]),
        el("div", { id: "s-character-status", class: "text-sm text-muted", role: "status" }),
      ]),
    ])];
  }

  characterSourceOrder() {
    const preferred = characterSourceUrl($("#s-character-base-url", this.root)?.value);
    return preferred ? [preferred, ...CHARACTER_SOURCES.filter((source) => source !== preferred)] : [];
  }

  async refreshCharacterSources() {
    const sources = this.characterSourceOrder();
    const target = $("#s-character-sources", this.root);
    if (!target) return;
    this.renderCharacterSources({ sources: sources.map((base_url) => ({ base_url })) });
    try {
      const result = await withDeadline((signal) => api.characterSources({ signal }), 6000, "读取数据源超时");
      if (target === $("#s-character-sources", this.root) && !this.characterTesting) this.renderCharacterSources(result);
    } catch { /* The configured list stays visible when the backend is unavailable. */ }
  }

  renderCharacterSources(result) {
    const list = $("#s-character-sources", this.root);
    const active = $("#s-character-active", this.root);
    const status = $("#s-character-status", this.root);
    if (active) active.textContent = `当前使用：${result?.active_source || "尚未连接"}`;
    if (list && Array.isArray(result?.sources)) {
      list.replaceChildren(...result.sources.map((item) => {
        const checked = Boolean(item.checked_at) || typeof item.ok === "boolean";
        const message = !checked ? "未检测" : item.reason
          ? (CHARACTER_SOURCE_REASONS[item.reason] || (item.status_code ? `请求失败（${item.status_code}）` : "暂不可用"))
          : "连接正常";
        return el("li", {}, [
          el("span", {}, item.base_url),
          el("span", { class: checked ? (item.reason ? "text-danger" : "text-success") : "text-muted" },
            `${checked ? (item.reason ? "✗ " : "✓ ") : ""}${message}`),
        ]);
      }));
    }
    if (!status) return;
    if (result?.reason === "proxy_required") {
      status.replaceChildren(
        el("span", {}, "无法连接角色数据源，国内网络通常需要在设置的网络选项中配置代理。"),
        el("button", { id: "s-character-proxy", class: "btn btn-sm", type: "button",
          onclick: () => this.activateSection("lora") }, [ic("link"), "设置 · 网络"]),
      );
    } else if (result?.reason === "forbidden") {
      status.textContent = "角色数据源拒绝访问，仍可使用本地记录";
    } else if (result?.ok === true) {
      status.textContent = "角色数据源连接正常";
    } else if (result?.reason || result?.ok === false) {
      status.textContent = "角色数据源不可用，仍可使用本地记录";
    }
  }

  async testCharacterConnection() {
    if (this.characterTesting) return;
    const status = $("#s-character-status", this.root);
    const base_urls = this.characterSourceOrder();
    if (!base_urls.length) {
      if (status) status.textContent = CHARACTER_SOURCE_ERROR;
      toast(CHARACTER_SOURCE_ERROR, "warn");
      return;
    }
    this.characterTesting = true;
    const button = $("#s-character-test", this.root);
    if (button) disabledButton(button, true, "检测中…");
    if (status) status.textContent = "正在连接角色数据源";
    try {
      const result = await withDeadline((signal) => api.characterTest({ base_urls }, { signal }), 34000, "连接检测超时");
      if (status === $("#s-character-status", this.root)) this.renderCharacterSources(result);
    } catch {
      if (status) status.textContent = "角色数据源不可用，仍可使用本地记录";
    } finally {
      this.characterTesting = false;
      if (button) disabledButton(button, false, "测试连接");
    }
  }

  confirmClearCharacterCache() {
    if (this.characterCacheDialog) return this.characterCacheDialog;
    this.characterCacheDialog = new Promise((resolve) => {
      const previousFocus = document.activeElement;
      const overlay = el("div", { class: "overlay", role: "dialog", "aria-modal": "true", "aria-labelledby": "character-cache-title" });
      const cancel = el("button", { id: "character-cache-cancel", class: "btn", type: "button" }, "取消");
      const confirm = el("button", { id: "character-cache-confirm", class: "btn btn-danger", type: "button" }, "清空缓存");
      const status = el("p", { class: "text-sm text-danger", role: "alert" });
      overlay.append(el("div", { class: "modal" }, [
        el("div", { class: "modal-head" }, [el("h3", { id: "character-cache-title" }, "清空角色缓存？")]),
        el("div", { class: "modal-body" }, [
          el("p", {}, "在线角色资料和缩略图将重新获取。手动填写的中文名会保留。"),
          status,
        ]),
        el("div", { class: "modal-foot" }, [cancel, confirm]),
      ]));
      let busy = false;
      const close = (result) => {
        if (busy) return;
        overlay.remove();
        document.removeEventListener("keydown", onKey);
        previousFocus?.focus();
        resolve(result);
      };
      const onKey = (event) => {
        if (event.key === "Escape") { event.preventDefault(); close(false); }
        if (event.key === "Tab") {
          event.preventDefault();
          if (document.activeElement === cancel) confirm.focus();
          else cancel.focus();
        }
      };
      cancel.addEventListener("click", () => close(false));
      confirm.addEventListener("click", async () => {
        if (busy) return;
        busy = true;
        cancel.disabled = confirm.disabled = true;
        try {
          await api.characterClearCache({ confirm: true });
          store.set("charactersDirty", true);
          busy = false;
          close(true);
          toast("角色缓存已清空，手动中文名已保留");
        } catch {
          busy = false;
          status.textContent = "缓存未清空，请检查连接后重试";
          cancel.disabled = confirm.disabled = false;
        }
      });
      overlay.addEventListener("click", (event) => { if (event.target === overlay) close(false); });
      document.addEventListener("keydown", onKey);
      document.body.append(overlay);
      cancel.focus();
    }).finally(() => { this.characterCacheDialog = null; });
    return this.characterCacheDialog;
  }

  async saveSection(section, button) {
    if (this.saving) return;
    const body = $("#s-body", this.root);
    if (!body) return;
    const val = (id) => body.querySelector("#" + id)?.value;
    const checked = (id) => !!body.querySelector("#" + id)?.checked;
    const patch = {};
    if (section === "comfyui") {
      patch.comfyui = {
        server_address: val("s-srv")?.trim(),
        connect_timeout: parseInt(val("s-timeout"), 10) || undefined,
        read_timeout: parseInt(val("s-readtimeout"), 10) || undefined,
      };
    } else if (section === "tls") {
      patch.tls = { enabled: checked("s-tls-on"), verify: checked("s-tls-verify"), ca_configured: checked("s-tls-ca") };
    } else if (section === "auth") {
      patch.auth = { mode: val("s-amode") || "none" };
    } else if (section === "ai_provider") {
      const enabled = checked("s-ai-enabled");
      const baseUrl = val("s-ai-base-url")?.trim() || "";
      if (enabled && !baseUrl) {
        toast("启用提示词优化前，请填写 Base URL。", "warn");
        body.querySelector("#s-ai-base-url")?.focus();
        return;
      }
      if (baseUrl) {
        try {
          const parsed = new URL(baseUrl);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("unsupported protocol");
        } catch {
          toast("Base URL 必须是有效的 HTTP 或 HTTPS 地址。", "warn");
          body.querySelector("#s-ai-base-url")?.focus();
          return;
        }
      }
      patch.ai_provider = {
        enabled,
        base_url: baseUrl,
        model: val("s-ai-model")?.trim() || "",
        utility_model: val("s-ai-utility-model")?.trim() || "",
        timeout_seconds: Math.max(5, Math.min(parseInt(val("s-ai-timeout"), 10) || 60, 180)),
      };
      const followText = checked("s-vision-follow");
      const visionBaseUrl = val("s-vision-base-url")?.trim() || "";
      if (!followText && checked("s-vision-enabled") && !visionBaseUrl) {
        toast("启用独立视觉理解前，请填写视觉 Base URL。", "warn");
        body.querySelector("#s-vision-base-url")?.focus();
        return;
      }
      if (!followText && visionBaseUrl) {
        try {
          const parsed = new URL(visionBaseUrl);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("unsupported protocol");
        } catch {
          toast("视觉 Base URL 必须是有效的 HTTP 或 HTTPS 地址。", "warn");
          body.querySelector("#s-vision-base-url")?.focus();
          return;
        }
      }
      patch.vision_provider = {
        enabled: checked("s-vision-enabled"),
        follow_text_provider: followText,
        base_url: visionBaseUrl,
        model: val("s-vision-model")?.trim() || "",
        timeout_seconds: Math.max(5, Math.min(parseInt(val("s-vision-timeout"), 10) || 90, 180)),
      };
      // 提示词注入属于提示词 AI 卡片，随本分区一起保存（ui 段为部分合并，互不覆盖）
      patch.ui = {
        prompt_injection: val("s-prompt-injection")?.trim() || "",
        prompt_injection_enabled: checked("s-prompt-injection-on"),
      };
    } else if (section === "character_recognition") {
      const baseUrls = this.characterSourceOrder();
      if (!baseUrls.length) {
        const status = $("#s-character-status", this.root);
        if (status) status.textContent = CHARACTER_SOURCE_ERROR;
        toast(CHARACTER_SOURCE_ERROR, "warn");
        return;
      }
      patch.character_recognition = {
        enabled: checked("s-character-enabled"), base_urls: baseUrls,
        appearance_default: checked("s-character-appearance"),
      };
    } else if (section === "defaults") {
      patch.defaults = {
        family: val("sd-family"),
        workflow: val("sd-workflow")?.trim() || null,
        width: parseInt(val("sd-w"), 10) || undefined,
        height: parseInt(val("sd-h"), 10) || undefined,
      };
    } else if (section === "lora") {
      patch.lora_download = {
        mode: val("s-lora-mode") || "auto",
        local_dir: val("s-lora-dir")?.trim() || "",
        proxy: val("s-lora-proxy")?.trim() || "",
        bridge_proxy: val("s-lora-bridge-proxy")?.trim() || "",
        request_timeout: Math.max(10, Math.min(parseInt(val("s-lora-timeout"), 10) || 60, 180)),
      };
    } else if (section === "ui") {
      patch.ui = {
        reduced_motion: checked("s-reduced"),
      };
      // 立即生效，不必等后端持久化完成
      try {
        localStorage.setItem("wfx-reduced-motion", checked("s-reduced") ? "1" : "0");
        window.__wfxApplyMotion?.();
      } catch { /* 忽略 */ }
    }
    this.saving = true;
    if (button) disabledButton(button, true, "保存中…");
    try {
      const updated = await withDeadline((signal) => api.saveSettings(patch, { signal }), 8000, "保存设置超时，已取消本次请求");
      this.settings = updated || { ...this.settings, ...patch };
      store.set("settings", this.settings);
      if (["comfyui", "tls", "auth", "lora"].includes(section)) store.invalidateModelCatalog();
      if (section === "character_recognition") store.set("charactersDirty", true);
      // Keep the currently visible controls untouched. Dropping only this
      // cached reference makes the normalized server values appear the next
      // time the section is opened without discarding drafts in other tabs.
      this.sectionNodes.delete(section);
      toast("已保存", "ok");
    } catch (error) {
      toast("保存失败：" + error.message, "err");
    } finally {
      this.saving = false;
      if (button) disabledButton(button, false, "保存");
    }
  }
  /* ---------- 关于与更新 ---------- */
  sec_about() {
    const nodes = [
      el("div", { class: "section-card" }, [
        el("div", { class: "sec-head" }, [el("h3", {}, "关于与更新"), el("span", { class: "badge neutral" }, "稳定版")]),
        el("div", { class: "sec-body stack-3" }, [
          el("div", { class: "row wrap gap-3 wf-version-labels" }, [
            el("div", { class: "pm-block" }, [el("span", { class: "pm-label" }, "当前版本"), el("span", { class: "pm-val mono", id: "up-version" }, "—")]),
            el("div", { class: "pm-block" }, [el("span", { class: "pm-label" }, "作者"), el("span", { class: "pm-val" }, "SakuraFan")]),
            el("div", { class: "pm-block" }, [el("span", { class: "pm-label" }, "更新渠道"), el("span", { class: "pm-val" }, "稳定版")]),
            el("div", { class: "pm-block" }, [el("span", { class: "pm-label" }, "上次检查"), el("span", { class: "pm-val", id: "up-last-check" }, "—")]),
          ]),
          el("div", { class: "row gap-2" }, [
            el("button", { class: "btn btn-sm", type: "button", id: "up-check" }, [ic("refresh"), esc("检查更新")]),
          ]),
          el("div", { id: "up-status", class: "up-status" }, [loadingState("正在获取更新状态", { compact: true })]),
        ]),
      ]),
    ];
    // “关于”分区每次重建都会走到这里，先退订旧监听再注册，
    // 否则每轮 保存→重开 会净增一个永不移除的全局监听器。
    if (this._aboutUnsub) this._aboutUnsub();
    this._aboutUnsub = updateBridge.onState((state) => this.renderUpdateState(state));
    updateBridge.getState().then((res) => {
      if (res.ok) this.renderUpdateState(res.state);
      else this.renderUpdateState({ phase: "failed", error: res.error || "无法连接更新服务" });
    });
    return nodes;
  }

  bindAboutEvents() {
    $("#up-check", this.root)?.addEventListener("click", () => {
      updateBridge.check().then((res) => {
        if (!res.ok) this.renderUpdateState({ phase: "failed", error: res.error || "检查失败" });
      });
    });
  }

  renderUpdateState(state) {
    const box = $("#up-status", this.root);
    if (!box) return;
    const lc = $("#up-last-check", this.root);
    if (lc && state.lastChecked) lc.textContent = new Date(state.lastChecked).toLocaleString("zh-CN");
    const ver = $("#up-version", this.root);
    if (ver && state.currentVersion) ver.textContent = state.currentVersion;
    const busy = state.busyTasks > 0;
    const active = ["checking", "downloading", "verifying", "installing", "restarting"].includes(state.phase);
    const checkButton = $("#up-check", this.root);
    if (checkButton) checkButton.disabled = active;
    let node;
    switch (state.phase) {
      case "idle":
        node = el("p", { class: "text-sm text-muted" }, "尚未检查更新。");
        break;
      case "checking":
        node = loadingState("正在检查更新…", { compact: true });
        break;
      case "upToDate":
        node = el("div", { class: "stack-1" }, [
          el("p", { class: "up-ok" }, [ic("check"), el("span", {}, `当前更新渠道未发现新版本 ${state.currentVersion || ""}`)]),
          manualUpdateHint(),
        ]);
        break;
      case "available":
        node = el("div", { class: "up-available stack-2" }, [
          el("div", { class: "stack-1" }, [
            el("b", { class: "up-new" }, `发现新版本 ${state.newVersion || ""}`),
            el("span", { class: "text-xs text-muted" }, [
              esc(`当前 ${state.currentVersion || "—"} · ${state.pubDate ? "发布时间 " + new Date(state.pubDate).toLocaleString("zh-CN") : ""} · 安装包 ${fmtBytesSize(state.sizeBytes)}`),
            ]),
          ]),
          state.notes ? el("p", { class: "up-notes text-sm" }, esc(state.notes)) : null,
          el("div", { class: "row gap-2" }, [
            el("button", { class: "btn btn-primary btn-sm", type: "button", id: "up-install", disabled: state.canInstall === false }, [ic("download"), esc(busy ? "等待任务完成后更新" : "下载并安装")]),
            el("button", { class: "btn btn-sm", type: "button", id: "up-later" }, "稍后提醒"),
          ]),
          busy ? el("span", { class: "text-xs", style: "color:var(--warn)" }, "当前有生成任务，安装需等任务完成后再执行。") : null,
        ]);
        break;
      case "downloading": {
        const pct = state.totalBytes ? Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100)) : null;
        node = el("div", { class: "stack-2" }, [
          el("div", { class: "row-between gap-3" }, [
            el("span", { class: "text-sm" }, "正在下载更新…"),
            el("span", { class: "text-xs mono text-muted" }, esc(`${fmtBytesSize(state.downloadedBytes)} / ${fmtBytesSize(state.totalBytes)}${state.speedBps ? " · " + fmtSpeed(state.speedBps) : ""}`)),
          ]),
          el("div", { class: "progress" + (pct ? "" : " indeterminate") }, [el("i", { style: pct ? `width:${pct}%` : "" })]),
        ]);
        break;
      }
      case "verifying":
        node = loadingState("正在验证更新签名…", { compact: true });
        break;
      case "installing":
        node = loadingState("正在安装更新，请稍候…", { compact: true });
        break;
      case "restarting":
        node = loadingState("更新完成，正在重启…", { compact: true });
        break;
      case "failed":
        node = el("div", { class: "stack-1" }, [
          el("p", { class: "text-sm", style: "color:var(--danger)" }, [ic("warn"), esc(` ${state.error || "检查失败，请检查网络"}`)]),
          el("p", { class: "text-xs text-muted" }, "应用使用系统代理访问 GitHub。请检查网络后重试。"),
          manualUpdateHint(),
        ]);
        break;
      default:
        node = el("p", { class: "text-sm text-muted" }, "—");
    }
    box.replaceChildren(node);
    $("#up-install", box)?.addEventListener("click", () => {
      updateBridge.download().then((res) => {
        if (!res.ok) toast(res.error || "下载失败", "err");
      });
    });
    $("#up-later", box)?.addEventListener("click", () => {
      this.renderUpdateState({ phase: "idle" });
    });
  }

}

function manualUpdateHint() {
  return el("p", { class: "text-xs text-muted" }, [
    "如长期提示无更新，请到 ",
    el("a", { href: RELEASES_URL, target: "_blank", rel: "noopener noreferrer" }, "GitHub Releases"),
    " 手动下载。",
  ]);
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

function disabledButton(button, disabled, label) {
  if (!button.dataset.wfxIcon && button.querySelector("svg")) button.dataset.wfxIcon = "refresh";
  // 首次禁用时记住原始文案；恢复时未传 label 则还原，避免把 undefined 渲染到按钮上。
  if (disabled && button.dataset.wfxLabel == null) button.dataset.wfxLabel = button.textContent.trim();
  const finalLabel = label ?? (disabled ? "" : button.dataset.wfxLabel) ?? "";
  button.disabled = disabled;
  button.replaceChildren(...(!disabled && button.dataset.wfxIcon ? [ic(button.dataset.wfxIcon), finalLabel] : [finalLabel]));
}
