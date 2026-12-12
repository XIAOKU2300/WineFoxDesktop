/* WineFox Desktop — 旧版插件数据解析
 * 支持提示词笔记本（{ entries: { id: {...} } }）、收藏元数据，以及它们的数组形式。
 * 只提取提示词文本，其余字段（发送者、群号等）不带入。
 */

const CATEGORY = "旧版导入";
const PROMPT_KEYS = ["draw_prompt", "template_text", "raw_prompt", "prompt"];
const TITLE_KEYS = ["title", "note", "summary"];

const firstText = (record, keys) => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
};

function records(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  if (firstText(value, PROMPT_KEYS)) return [value];
  for (const key of ["entries", "favorites", "items", "records"]) {
    if (value[key] && typeof value[key] === "object") return Object.values(value[key]);
  }
  return Object.values(value);
}

export function parseLegacyPrompts(value) {
  const seen = new Set();
  const result = [];
  for (const record of records(value)) {
    if (!record || typeof record !== "object") continue;
    const prompt = firstText(record, PROMPT_KEYS).slice(0, 8000);
    if (!prompt || seen.has(prompt)) continue;
    seen.add(prompt);
    result.push({ note: (firstText(record, TITLE_KEYS) || prompt).slice(0, 80), category: CATEGORY, prompt });
  }
  return result;
}
