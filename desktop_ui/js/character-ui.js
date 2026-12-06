import { el, ic } from "./utils.js";
import { decorativeLine } from "./paper-art.js";

export const CHARACTER_SOURCES = { cache: "本地记录", wiki: "公开角色资料", llm: "AI 候选已核验" };

export function characterName(item) {
  return item?.zh_names?.[0] || item?.name || item?.tag || "未命名角色";
}

export function characterTags(item) {
  return [...new Set([item?.tag, item?.work_tag].filter(Boolean))].join(", ");
}

export function characterThumbnailUrl(item) {
  const value = String(item?.thumbnail_url || "");
  if (!/^\/api\/v1\/characters\/[^/?#]+\/thumbnail$/.test(value)) return "";
  try {
    const tag = decodeURIComponent(value.split("/")[4]);
    if (!tag || tag === "." || tag === ".." || /[\\/\x00-\x1f]/.test(tag)) return "";
  } catch { return ""; }
  return value;
}

export function characterThumb(item, className = "") {
  const thumb = el("div", { class: `character-thumb ${className}`, "aria-hidden": "true" }, [ic("image")]);
  const url = characterThumbnailUrl(item);
  if (url) {
    const image = el("img", {
      src: url, alt: "", loading: "lazy", decoding: "async", referrerpolicy: "no-referrer",
      onerror: () => { image.remove(); thumb.classList.add("is-unavailable"); },
    });
    thumb.replaceChildren(image);
  }
  return thumb;
}

export function characterBadges(recognition, id) {
  const items = Array.isArray(recognition?.matches) ? recognition.matches : [];
  return el("div", { id, class: "character-result-tags", hidden: !items.length, "aria-label": "实际识别的角色" },
    items.map((item) => el("span", { class: "badge", title: characterTags(item) }, [ic("image"), characterName(item), decorativeLine("underline", "wf-character-rule wf-ink")])));
}

export function characterReplayParams(recognition) {
  if (!Array.isArray(recognition?.matches)) return {};
  const characters = recognition.matches.filter((item) => item?.tag).slice(0, 8);
  return {
    character_confirmations: [...new Set(characters.map((item) => item.tag))],
    characters: characters.map((item) => ({ ...item })),
    ...(typeof recognition.appearance_requested === "boolean"
      ? { include_character_appearance: recognition.appearance_requested } : {}),
  };
}

export function characterDegradedMessage(recognition) {
  if (!recognition?.degraded) return "";
  return "角色数据源暂时不可用，当前仅使用本地记录";
}
