import { api } from "./api.js";
import { store } from "./store.js";
import { el, $, $$, ic, toast } from "./utils.js";

export const ADULT_CONTENT_VERSION = "adult-content-v1";
let pendingConsent = null;

export function hasAdultConsent(settings = store.get("settings")) {
  return settings?.consents?.adult_content === ADULT_CONTENT_VERSION;
}

export function ensureAdultConsent() {
  if (hasAdultConsent()) return Promise.resolve(true);
  if (pendingConsent) return pendingConsent;
  pendingConsent = showConsent().finally(() => { pendingConsent = null; });
  return pendingConsent;
}

async function showConsent() {
  if (!store.get("settings")) {
    try { store.set("settings", await api.settings()); }
    catch {
      toast("无法读取内容确认，请稍后重试", "err");
      return false;
    }
  }
  if (hasAdultConsent()) return true;
  return new Promise((resolve) => {
    const overlay = el("div", {
      class: "overlay", role: "dialog", "aria-modal": "true",
      "aria-labelledby": "adult-title", "aria-describedby": "adult-desc",
    });
    const check = el("input", { id: "adult-check", type: "checkbox" });
    const accept = el("button", { id: "adult-accept", class: "btn btn-primary", type: "button", disabled: true }, "确认并继续");
    const cancel = el("button", { class: "btn", type: "button", id: "adult-cancel" }, "取消");
    const closeButton = el("button", { class: "icon-btn", type: "button", "aria-label": "关闭" }, [ic("x")]);
    const feedback = el("p", { class: "text-sm text-danger", role: "alert", hidden: true });
    overlay.append(el("div", { class: "modal" }, [
      el("div", { class: "modal-head" }, [el("h3", { id: "adult-title" }, "成人内容确认"), closeButton]),
      el("div", { class: "modal-body stack-3" }, [
        el("p", { id: "adult-desc", class: "text-sm" }, "生成图片和模型预览可能包含成人内容。请合法使用并尊重他人的权利，自行判断内容是否适合保存或传播。"),
        el("label", { class: "row", for: "adult-check" }, [
          check, el("span", {}, "我确认已满 18 岁，并已阅读和同意以上说明。"),
        ]),
        feedback,
      ]),
      el("div", { class: "modal-foot" }, [cancel, accept]),
    ]));
    const previousFocus = document.activeElement;
    let done = false, saving = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      overlay.remove();
      document.removeEventListener("keydown", onKey);
      previousFocus?.focus();
      resolve(value);
    };
    const close = () => { if (!saving) finish(false); };
    const onKey = (event) => {
      if (event.key === "Escape") { event.preventDefault(); close(); return; }
      if (event.key !== "Tab") return;
      const controls = $$("button:not([disabled]), input:not([disabled])", overlay);
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    check.addEventListener("change", () => { accept.disabled = !check.checked || saving; });
    accept.addEventListener("click", async () => {
      if (!check.checked || saving) return;
      saving = true;
      accept.disabled = cancel.disabled = closeButton.disabled = check.disabled = true;
      feedback.hidden = true;
      try {
        const saved = await api.saveSettings({ consents: { adult_content: ADULT_CONTENT_VERSION } });
        if (!hasAdultConsent(saved)) throw new Error("consent_not_saved");
        store.set("settings", saved);
        finish(true);
      } catch {
        feedback.textContent = "确认未保存，请检查连接后重试。";
        feedback.hidden = false;
      } finally {
        saving = false;
        cancel.disabled = closeButton.disabled = check.disabled = false;
        accept.disabled = !check.checked;
      }
    });
    cancel.addEventListener("click", close);
    closeButton.addEventListener("click", close);
    overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
    document.addEventListener("keydown", onKey);
    document.body.append(overlay);
    check.focus();
  });
}
