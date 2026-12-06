import { el, $, ic, copyText, loadingState, toast } from "./utils.js";
import { api } from "./api.js";
import { store } from "./store.js";
import { characterName, characterTags, characterThumb, characterDegradedMessage } from "./character-ui.js";
import { decorativeLine } from "./paper-art.js";

export class CharacterLibrary {
  constructor() {
    this.query = "";
    this.items = [];
    this.busy = false;
    this.error = "";
    this.loaded = false;
    this.serial = 0;
    this.editingTag = "";
    this.nameError = "";
    this.nameDraft = null;
    this.saving = new Set();
    this.active = true;
  }

  mount(container) {
    this.active = true;
    this.root = container;
    this.render();
    if (!this.loaded || store.get("charactersDirty")) {
      store.set("charactersDirty", false);
      return this.search();
    }
  }

  deactivate() {
    this.active = false;
    this.serial++;
    this.controller?.abort();
    this.busy = false;
  }

  render() {
    if (!this.root || !this.active) return;
    this.root.replaceChildren(el("section", { class: "character-library", "aria-labelledby": "characters-title" }, [
      el("div", { class: "lora-pane-heading" }, [
        el("h2", { id: "characters-title" }, "角色库"),
        el("span", { class: "text-xs text-muted" }, this.loaded ? `${this.items.length} 个角色` : ""),
      ]),
      el("form", { class: "character-search", onsubmit: (event) => { event.preventDefault(); this.search(); } }, [
        el("input", {
          class: "input", id: "characters-query", type: "search", maxlength: "100", value: this.query,
          placeholder: "搜索中文名、英文名或角色标签", "aria-label": "搜索角色",
          oninput: (event) => { this.query = event.target.value; },
        }),
        el("button", { class: "btn", type: "submit", disabled: this.busy, id: "characters-search" }, [ic("search"), this.busy ? "搜索中…" : "搜索"]),
      ]),
      this.error ? el("p", { class: "text-sm text-danger", role: "alert" }, this.error) : null,
      this.degraded ? el("p", { class: "text-sm text-muted", role: "status" }, characterDegradedMessage({ degraded: true })) : null,
      this.busy ? loadingState("正在查找角色", { compact: true }) : null,
      el("div", { class: "character-library-list", id: "characters-list" }, this.items.map((item) => this.itemRow(item))),
      !this.busy && !this.items.length ? el("p", { class: "text-sm text-muted" }, this.query ? "没有找到匹配角色，请尝试其他名称" : "暂无本地角色记录") : null,
    ]));
  }

  itemRow(item) {
    const names = item.zh_names || [];
    return el("article", { class: "character-library-item" }, [
      characterThumb(item),
      el("div", { class: "character-library-copy" }, [
        el("div", { class: "row wrap gap-2" }, [
          el("h3", {}, [characterName(item), decorativeLine("underline", "wf-character-rule wf-ink")]),
          item.user_zh_names?.length ? el("span", { class: "badge neutral" }, "手动中文名") : null,
        ]),
        el("span", { class: "text-xs text-muted" }, item.work_tag || "未记录作品"),
        el("span", { class: "character-tag-text" }, characterTags(item)),
        names.length > 1 ? el("span", { class: "text-xs text-muted" }, names.slice(1).join("、")) : null,
        this.editingTag === item.tag ? el("form", { class: "character-name-editor", onsubmit: (event) => {
          event.preventDefault();
          const input = event.currentTarget?.querySelector("input") || $("#character-zh-input", this.root);
          this.saveChineseNames(item, String(input?.value || "").split(/[,，\n]/));
        } }, [
          el("input", { class: "input", id: "character-zh-input", "aria-label": "角色中文名", maxlength: "1616", value: this.nameDraft ?? names.join("，"), placeholder: "最多 16 个中文名，用逗号分隔",
            oninput: (event) => { this.nameDraft = event.target.value; } }),
          el("button", { class: "btn btn-primary btn-sm", type: "submit", disabled: this.saving.has(item.tag) }, "保存"),
          el("button", { class: "btn btn-sm", type: "button", onclick: () => { this.editingTag = ""; this.render(); } }, "取消"),
          this.nameError ? el("p", { class: "character-name-error text-xs text-danger", role: "alert" }, this.nameError) : null,
        ]) : null,
      ]),
      el("div", { class: "character-library-actions" }, [
        el("button", { class: "icon-btn", type: "button", title: "复制标签", "aria-label": `复制 ${characterName(item)} 的标签`, onclick: () => this.copyCharacter(item) }, [ic("copy")]),
        el("button", { class: "btn btn-sm", type: "button", onclick: () => this.insertCharacter(item) }, [ic("gen"), "插入到提示词"]),
        el("button", { class: "btn btn-sm", type: "button", onclick: () => {
          this.editingTag = this.editingTag === item.tag ? "" : item.tag;
          this.nameError = "";
          this.nameDraft = null;
          this.render(); $("#character-zh-input", this.root)?.focus();
        } }, "编辑中文名"),
      ]),
    ]);
  }

  async search(query = this.query) {
    const serial = ++this.serial;
    this.controller?.abort();
    this.controller = new AbortController();
    this.query = String(query || "").trim();
    if (Array.from(this.query).length > 100) {
      this.busy = false;
      this.error = "角色搜索不能超过 100 个字符";
      this.render();
      return;
    }
    this.busy = true;
    this.error = "";
    this.render();
    try {
      const response = await api.characterSearch({ q: this.query, limit: 30 }, { signal: this.controller.signal });
      if (serial !== this.serial) return;
      this.items = Array.isArray(response?.items) ? response.items : [];
      this.degraded = !!response?.degraded;
      this.loaded = true;
    } catch (error) {
      if (serial !== this.serial || error?.name === "AbortError") return;
      this.error = "角色查询失败，请稍后重试";
    } finally {
      if (serial === this.serial) { this.busy = false; this.render(); }
    }
  }

  async copyCharacter(item) {
    try { await copyText(characterTags(item)); toast("已复制角色标签"); }
    catch { toast("复制失败，请重试", "err"); }
  }

  insertCharacter(item) {
    const draft = store.get("genParams") || {};
    const params = draft.params || {};
    const prompt = String(params.prompt || "").trim();
    const existing = new Set(prompt.split(/[,，]/).map((part) => part.trim().toLowerCase()));
    const tags = [item.tag, item.work_tag].filter((tag, index, values) => tag && values.indexOf(tag) === index && !existing.has(tag.toLowerCase()));
    const strengths = store.get("loraStrengths");
    const loras = typeof draft.loras?.entries === "function" ? [...draft.loras.entries()].map(([id, value]) => ({
      ...value, id, ...(strengths?.get(String(value.name || id).replace(/\\/g, "/")) || {}),
    })) : [];
    store.set("generationReplay", {
      prompt: [prompt, ...tags].filter(Boolean).join(", "),
      negative_prompt: params.negative || "", family: draft.family, workflow: draft.workflow, mode: draft.mode || "txt2img",
      width: params.width, height: params.height, loras,
      include_character_appearance: draft.includeCharacterAppearance,
    });
    window.location.hash = "#/generate";
  }

  async saveChineseNames(item, names, button) {
    if (this.saving.has(item.tag)) return;
    const zh_names = [...new Set(names.map((value) => String(value).trim()).filter(Boolean))];
    this.nameError = zh_names.length > 16 ? "最多填写 16 个中文名，请减少后重试"
      : zh_names.some((name) => Array.from(name).length > 100 || /[\x00-\x1f]/.test(name) || !/[\u3400-\u9fff]/u.test(name))
        ? "每个中文名需包含汉字，且不超过 100 字" : "";
    if (this.nameError) {
      this.nameDraft = names.join("，");
      this.render();
      toast(this.nameError, "warn");
      return;
    }
    this.saving.add(item.tag);
    if (button) button.disabled = true;
    try {
      const updated = await api.characterUpdate(item.tag, { zh_names });
      this.items = this.items.map((entry) => entry.tag === item.tag ? updated : entry);
      this.editingTag = "";
      this.nameDraft = null;
      toast("已保存角色中文名");
    } catch {
      toast("中文名保存失败，请重试", "err");
    } finally {
      this.saving.delete(item.tag);
      if (button) button.disabled = false;
      this.render();
    }
  }
}
