/* WineFox Desktop — Dev Mock（仅开发用）
 * 仅在 URL 带 mock=1 或 dev=1 时由 app.js 动态导入；生产默认不启用。
 * 通过替换 fetch 拦截 /api/v1/*，模拟：success / queued / fail / offline / history 场景。
 * 图片全部为内联 SVG data URI（无任何外部请求）。
 */

const SCENARIOS = new Set(["success", "queued", "fail", "offline", "history", "wizard", "unconfigured", "missing-model", "missing-node", "no-ai", "character-offline"]);

function svgImage(seed, label, w = 832, h = 1216) {
  const palette = [
    ["#F6E9E3", "#A45C73"], ["#EFE6DA", "#8A6E4B"], ["#E8E4EF", "#6E5B8A"],
    ["#E4EEE8", "#3D7A63"], ["#F2E8D8", "#B07A3C"], ["#E9E2EE", "#7C5E87"],
  ];
  const [bg, fg] = palette[Math.abs(seed) % palette.length];
  const r1 = 18 + (Math.abs(seed) % 26), r2 = 10 + (Math.abs(seed) % 14);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <rect width="${w}" height="${h}" fill="${bg}"/>
  <circle cx="${w - r1 * 3}" cy="${r1 * 2}" r="${r1}" fill="none" stroke="${fg}" stroke-width="2"/>
  <path d="M${w * 0.3} ${h * 0.42} c ${w * 0.1} ${-h * 0.08} ${w * 0.2} ${-h * 0.08} ${w * 0.3} 0 c ${w * 0.1} ${-h * 0.08} ${w * 0.2} ${-h * 0.08} ${w * 0.3} 0"
        fill="none" stroke="${fg}" stroke-width="2.5" stroke-linecap="round"/>
  <path d="M${w * 0.32} ${h * 0.5} h ${w * 0.36}" stroke="${fg}" stroke-width="1.2" stroke-linecap="round"/>
  <circle cx="${w * 0.5}" cy="${h * 0.56}" r="${Math.min(w, h) * 0.12}" fill="none" stroke="${fg}" stroke-width="1.4"/>
  <text x="${w * 0.5}" y="${h * 0.72}" text-anchor="middle" font-family="Segoe UI, sans-serif" font-size="${Math.min(w, h) * 0.045}" fill="${fg}">${label} · ${Math.abs(seed)}</text>
</svg>`;
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

const FAKE_WORKFLOWS = [
  { id: "finish_illustrious_api", label: "Illustrious 标准", mode: "txt2img", family: "illustrious" },
  { id: "finish_illustrious_multi_lora_api", label: "Illustrious 多 LoRA", mode: "txt2img", family: "illustrious" },
  { id: "finish_optimized_api", label: "Anima 优化", mode: "txt2img", family: "anima" },
  { id: "img2img_illustrious_api", label: "Illustrious 图生图", mode: "img2img", family: "illustrious" },
  { id: "img2img_illustrious_multi_lora_staged_api", label: "Illustrious 分段图生图", mode: "img2img", family: "illustrious" },
  { id: "wan_i2v_api", label: "Wan 图生视频", mode: "i2v", family: "anima" },
];
FAKE_WORKFLOWS.forEach((workflow) => Object.assign(workflow, {
  valid: true, compatible: workflow.mode !== "i2v", missing_nodes: workflow.mode === "i2v" ? ["WanVideoModelLoader"] : [], missing_models: [],
}));

const FAKE_LORAS = [
  { id: "lora_1", label: "角色：星野", family: "illustrious", tags: ["角色"], strength: 0.8 },
  { id: "lora_2", label: "画风：水墨", family: "illustrious", tags: ["画风"], strength: 0.7 },
  { id: "lora_3", label: "角色：莲", family: "illustrious", tags: ["角色"], strength: 0.85 },
  { id: "lora_4", label: "画风：厚涂", family: "illustrious", tags: ["画风"], strength: 0.6 },
  { id: "lora_5", label: "Anima 风格", family: "anima", tags: ["画风"], strength: 0.8 },
];

const FAKE_LORA_LIBRARY = [
  { id: "lib_verina", name: "Verina - Resonator", filename: "verina_illustrious_v12.safetensors", family: "illustrious", state: "installed", disabled: false, character: "维里奈", role: "character", aliases: ["维里奈", "Verina"], triggers: ["verina_ww", "blonde hair", "green eyes"], preview: svgImage(31, "Verina", 512, 512) },
  { id: "lib_jinhsi", name: "Jinhsi Character XL", filename: "jinhsi_character_xl.safetensors", family: "illustrious", state: "installed", disabled: false, character: "今汐", role: "character", aliases: ["今汐", "Jinhsi"], triggers: ["jinhsi_ww", "white hair", "dragon horns"], preview: svgImage(32, "Jinhsi", 512, 512) },
  { id: "lib_ink", name: "Eastern Ink Wash Style", filename: "eastern_ink_wash_v3.safetensors", family: "illustrious", state: "installed", disabled: true, character: "", role: "style", aliases: ["水墨", "国风水墨"], triggers: ["ink wash", "chinese painting"], preview: svgImage(33, "Ink", 512, 512) },
  { id: "lib_light", name: "Soft Cinematic Light", filename: "soft_cinematic_light.safetensors", family: "illustrious", state: "installed", disabled: false, character: "", role: "style", aliases: ["电影柔光"], triggers: ["cinematic lighting", "soft rim light"], preview: svgImage(34, "Light", 512, 512) },
  { id: "lib_old", name: "Legacy Portrait Detail", filename: "legacy_portrait_detail.safetensors", family: "illustrious", state: "quarantined", disabled: true, character: "", role: "detail", aliases: ["旧版细节"], triggers: ["portrait detail"], preview: svgImage(35, "Legacy", 512, 512) },
  { id: "lib_anima", name: "Anima Pastel Finish", filename: "anima_pastel_finish.safetensors", family: "anima", state: "installed", disabled: false, character: "", role: "style", aliases: ["柔和彩绘"], triggers: ["pastel finish", "soft color"], preview: svgImage(36, "Anima", 512, 512) },
];
FAKE_LORA_LIBRARY.forEach((item) => Object.assign(item, {
  strength_model: 0.75, strength_clip: 0.75, has_chinese_name: /[\u3400-\u9fff]/.test([item.character, ...item.aliases].join(" ")),
}));

// Handwritten development fixtures; these are not an imported character dataset.
const FAKE_CHARACTERS = [
  { tag: "hatsune_miku", name: "Hatsune Miku", work_tag: "vocaloid", zh_names: ["初音未来", "初音"], other_names: ["初音ミク", "Hatsune Miku"], appearance_tags: ["aqua_hair", "aqua_eyes", "twintails"] },
  { tag: "furina_(genshin_impact)", name: "Furina", work_tag: "genshin_impact", zh_names: ["芙宁娜"], other_names: ["Furina"], appearance_tags: ["white_hair", "blue_eyes"] },
  { tag: "alice_margatroid", name: "Alice Margatroid", work_tag: "touhou", zh_names: ["爱丽丝", "爱丽丝·玛格特罗依德"], other_names: ["Alice"], appearance_tags: ["blonde_hair", "blue_eyes"] },
  { tag: "alice_(wonderland)", name: "Alice", work_tag: "alice_in_wonderland", zh_names: ["爱丽丝"], other_names: ["Alice"], appearance_tags: ["blonde_hair", "blue_eyes"] },
].map((item, index) => ({
  ...item, user_zh_names: [], source: "cache", post_count: 1000 - index * 100,
  thumbnail_url: `/api/v1/characters/${encodeURIComponent(item.tag)}/thumbnail`, fetched_at: Date.now() / 1000,
}));

function mockCharacterRecognition(prompt, { enabled = true, appearance = false, confirmations, degraded = false } = {}) {
  const text = String(prompt || "").toLowerCase();
  const groups = new Map();
  if (enabled) for (const item of FAKE_CHARACTERS) {
    const names = [item.tag, item.name, ...item.zh_names, ...item.other_names].filter(Boolean);
    const matchedName = names.sort((a, b) => b.length - a.length).find((name) => text.includes(name.toLowerCase()));
    if (!matchedName) continue;
    const key = matchedName.toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...item, matched_name: matchedName });
  }
  const matches = [], candidates = [];
  for (const items of groups.values()) {
    if (items.length === 1) matches.push(items[0]);
    else candidates.push(...items);
  }
  const selected = !enabled ? [] : Array.isArray(confirmations)
    ? confirmations.map((tag) => [...matches, ...candidates].find((item) => item.tag === tag)).filter(Boolean) : matches;
  const hasHairRequest = /(?:白发|黑发|蓝发|红发|金发|粉发|white[ _]hair|black[ _]hair|blue[ _]hair|red[ _]hair|blonde[ _]hair|pink[ _]hair)/i.test(text);
  const resolved = selected.map((item) => ({
    ...item, applied_appearance: appearance ? item.appearance_tags.filter((tag) => !(hasHairRequest && /_hair$/.test(tag))) : [],
  }));
  return {
    matches: resolved, candidates, degraded, reason: degraded ? "network_unavailable" : "",
    appearance_requested: appearance, applied_appearance: [...new Set(resolved.flatMap((item) => item.applied_appearance))],
  };
}

function mockLoraPreview(body) {
  const prompt = String(body.source_prompt || body.prompt || "").toLowerCase();
  const family = body.family || "illustrious";
  const matched = FAKE_LORA_LIBRARY.filter((item) => item.family === family && item.state === "installed" && !item.disabled &&
    [item.name, item.character, ...item.aliases, ...item.triggers].filter(Boolean).some((name) => prompt.includes(name.toLowerCase())));
  return {
    prompt: body.prompt || "", family,
    matches: matched.slice(0, Number(body.limit || 10)).map((item) => ({
      ...item, name: item.filename, score: 1, source: "rule", connector: item.role === "style" ? "with style" : "with character",
    })),
  };
}

const FAKE_LORA_SEARCH = [
  { id: "search_verina_1", source: "civitai", name: "Verina | Wuthering Waves", version_name: "Illustrious v1.2", base_model: "Illustrious XL", trained_words: ["verina_ww", "blonde hair", "green eyes"], download_count: 18420, heart_count: 2130, nsfw: false, preview_token: svgImage(41, "Verina", 512, 640) },
  { id: "search_verina_2", source: "huggingface", name: "Verina Resonator Costume", version_name: "v1.0", base_model: "Illustrious XL", trained_words: ["verina costume", "green dress"], download_count: 4210, heart_count: 380, nsfw: false, preview_token: svgImage(42, "Costume", 512, 640) },
  { id: "search_ink_1", source: "civitai", name: "Modern Chinese Ink Style", version_name: "v3.1", base_model: "Illustrious XL", trained_words: ["modern ink", "ink wash"], download_count: 12980, heart_count: 1490, nsfw: false, preview_token: svgImage(43, "Ink", 512, 640) },
  { id: "search_light_1", source: "civitai", name: "Cinematic Character Lighting", version_name: "XL v2", base_model: "Illustrious XL", trained_words: ["cinematic light", "rim light"], download_count: 9050, heart_count: 720, nsfw: false, preview_token: svgImage(44, "Light", 512, 640) },
];
for (let index = 5; index <= 27; index += 1) {
  const seed = FAKE_LORA_SEARCH[(index - 5) % 4];
  FAKE_LORA_SEARCH.push({
    ...seed,
    id: `search_demo_${index}`,
    name: `${seed.name} · Demo ${index}`,
    preview_token: svgImage(40 + index, `Demo ${index}`, 512, 640),
  });
}

const FAKE_CHECKPOINTS = [
  { id: "ckpt_1", name: "Illustrious-XL-v2.0.safetensors", family: "illustrious", size: 6925 * 1024 * 1024, compat: "ready" },
  { id: "ckpt_2", name: "perfectdeliberate_v90.safetensors", family: "illustrious", size: 6938 * 1024 * 1024, compat: "ready" },
  { id: "ckpt_3", name: "anima_mix_v3.safetensors", family: "anima", size: 3421 * 1024 * 1024, compat: "ready" },
  { id: "ckpt_4", name: "nova3DCGXL_ilV90.safetensors", family: "illustrious", size: 6890 * 1024 * 1024, compat: "incompatible", warning: "与当前家族配置不匹配（检测到却未在家族配置中登记）" },
  { id: "ckpt_5", name: "dreamlike_anime_2.safetensors", family: "anima", size: 2048 * 1024 * 1024, compat: "missing", missing_reason: "模型文件在磁盘上缺失，请重新放置后刷新" },
];

const FAKE_NODES = [
  { name: "ComfyUI-AstrBot-LoraBridge", installed: true, version: "1.2.0" },
  { name: "comfyui_controlnet_aux", installed: true, version: "1.0.0" },
  { name: "ComfyUI-WanVideoWrapper", installed: false, install_hint: "通过 ComfyUI Manager 安装：ComfyUI-WanVideoWrapper" },
];

const MOCK_PROMPTS = [
  "傍晚的日式庭院，一只有着橙色皮毛的狐狸趴在缘侧，纸灯发出暖光，空气中有淡淡的水汽",
  "水墨风格的山间神社，晨雾缭绕，朱红鸟居若隐若现，远处是层叠的远山",
  "雨后的街道，少女撑着透明雨伞走过便利店，霓虹灯倒映在积水中",
  "冬日窗边，白猫蜷缩在暖炉旁，窗外飘着细雪，一杯热茶冒着白气",
  "夏日祭典，金鱼捞、苹果糖，浴衣少女仰望夜空中的烟火",
];

let seq = 1;
const jobs = new Map();
const loraDownloads = new Map();
const history = [];
const favorites = [];
let historyCursorSeq = 0;

function makeJob(payload, characterSettings = {}, scenario = "success") {
  const id = "job_" + String(seq++);
  const seed = payload.seed != null && payload.seed >= 0 ? payload.seed : Math.floor(Math.random() * 1e9);
  const job = {
    id,
    status: "queued",
    progress: 0,
    seed,
    mode: payload.mode || "txt2img",
    prompt: payload.prompt || "",
    negative_prompt: payload.negative_prompt,
    width: payload.width || payload.params?.width || 832, height: payload.height || payload.params?.height || 1216,
    steps: payload.steps, cfg: payload.cfg,
    sampler: payload.sampler, scheduler: payload.scheduler,
    family: payload.family, workflow: payload.workflow,
    // 与真实后端一致：任务接口返回 Unix 秒（desktop_runtime/_iso_to_epoch），
    // 用于验证前端 parseDate 对两种格式的兼容。
    created_at: Date.now() / 1000,
    queue_position: jobs.size + 1,
    error: null,
    image: null,
    meta: {},
  };
  const automatic = FAKE_LORA_LIBRARY.filter((item) =>
    item.family === job.family && item.state === "installed" && !item.disabled &&
    [item.name, item.character, ...item.aliases, ...item.triggers].filter(Boolean)
      .some((value) => job.prompt.toLowerCase().includes(String(value).toLowerCase())));
  const actual = (payload.loras?.length ? payload.loras : Object.hasOwn(payload, "auto_lora_confirmations")
    ? payload.auto_lora_confirmations : automatic.map((item) => ({ name: item.filename, label: item.character || item.name, strength_model: item.strength_model, strength_clip: item.strength_clip })))
    .slice(0, 3).map((item) => ({
      ...item, name: item.name || item.id, strength: item.strength_model ?? item.strength ?? 0.75,
      strength_model: item.strength_model ?? item.strength ?? 0.75, strength_clip: item.strength_clip ?? item.strength_model ?? item.strength ?? 0.75,
    }));
  const recognition = mockCharacterRecognition(job.prompt, {
    enabled: characterSettings.enabled !== false,
    appearance: payload.include_character_appearance ?? characterSettings.appearance_default === true,
    confirmations: payload.character_confirmations, degraded: scenario === "character-offline",
  });
  const additions = [...new Set(recognition.matches.flatMap((item) => [item.tag, item.work_tag, ...item.applied_appearance]).filter(Boolean))];
  const finalPrompt = [job.prompt, ...additions.filter((tag) => !job.prompt.includes(tag))].join(", ");
  job.meta = {
    loras: actual,
    character_recognition: recognition,
    auto_lora: { source: payload.loras?.length ? "manual" : actual.length ? "auto_exact" : "none", reason: actual.length ? "" : "no_candidates", loras: actual },
    prompt_debug: { raw_prompt: job.prompt, final_prompt: finalPrompt, final_positive: finalPrompt, loras: actual, character_recognition: recognition, family: job.family, workflow: job.workflow, seed },
  };
  jobs.set(id, job);
  return job;
}

function completeJob(job, scenario) {
  job.progress = 1;
  job.status = scenario === "fail" ? "failed" : "completed";
  job.error = scenario === "fail" ? "模拟失败：采样器在 40% 处报错（mock scenario=fail）" : null;
  if (job.status === "completed") {
    job.image = { id: "history_" + job.id, url: svgImage(job.seed, job.mode === "img2img" ? "img2img" : "txt2img", job.width || 832, job.height || 1216) };
    job.result = { history_id: job.image.id, image: job.image };
  }
  history.unshift({
    id: job.result?.history_id || job.id,
    prompt: job.prompt,
    negative_prompt: job.negative_prompt,
    seed: job.seed,
    width: job.width, height: job.height,
    steps: job.steps, cfg: job.cfg,
    family: job.family, workflow: job.workflow,
    status: job.status,
    favorite: false,
    trashed: false,
    image: job.image,
    metadata: { loras: job.meta.loras, auto_lora: job.meta.auto_lora, character_recognition: job.meta.character_recognition },
    // 历史表独立记录写入时刻，真实后端为 ISO 字符串
    created_at: new Date().toISOString(),
  });
}

let seeded = false;
function seedHistory() {
  if (seeded) return;
  seeded = true;
  const now = Date.now();
  for (let i = 0; i < 26; i++) {
    const seed = 1000 + i * 137;
    const prompt = MOCK_PROMPTS[i % MOCK_PROMPTS.length];
    const item = {
      id: "hist_" + String(++historyCursorSeq).padStart(4, "0"),
      prompt,
      negative_prompt: i % 3 === 0 ? "低画质, 模糊, 变形" : null,
      seed,
      width: 832, height: 1216,
      steps: 24, cfg: 7,
      family: i % 2 ? "illustrious" : "anima",
      workflow: FAKE_WORKFLOWS[i % FAKE_WORKFLOWS.length].id,
      status: "completed",
      favorite: i % 4 === 0,
      trashed: false,
      image: { url: svgImage(seed, "hist", 832, 1216) },
      created_at: new Date(now - i * 3600 * 1000 * 7).toISOString(),
    };
    history.push(item);
    if (item.favorite) {
      favorites.push({ id: "fav_" + item.id, history_id: item.id, note: ["构图参考", "配色灵感", "待复刻", "光影练习"][i % 4], category: ["参考", "灵感", "角色", "场景"][i % 4], prompt: item.prompt, image: item.image, created_at: item.created_at });
    }
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function installMock({ scenario = "success" } = {}) {
  globalThis.__WINEFOX_DEV_MOCK__ = true;
  const sc = SCENARIOS.has(scenario) ? scenario : "success";
  const offline = sc === "offline";
  const mockSettings = {
    wizard: { completed: true },
    comfyui: { server_address: "http://127.0.0.1:8188", ssl_verify: true, connect_timeout: 30, read_timeout: 300 },
    tls: { enabled: false, verify: true, ca_configured: false },
    auth: { mode: "bearer" },
    defaults: { family: "illustrious", workflow: "finish_illustrious_api", steps: 24, cfg: 7, sampler: "euler_ancestral", width: 832, height: 1216 },
    ai_provider: { enabled: sc !== "no-ai", base_url: "http://127.0.0.1:11434/v1", model: "mock-model", tested: sc !== "no-ai" },
    character_recognition: { enabled: true, base_url: "https://safebooru.donmai.us", appearance_default: false },
    consents: {},
    ui: { reduced_motion: true },
  };
  let mockConnected = !["fail", "unconfigured"].includes(sc);

  const base = {
    health: () => json(offline ? { status: "offline" } : {
      status: sc === "fail" ? "degraded" : "ok",
      app: { name: "WineFox Desktop", version: "1.0.0-mock" },
      plugin: { name: "astrbot_plugin_comfyui_pro_UltraPlusMax", version: "8.5.10" },
      comfyui: sc === "fail" ? { connected: false, version: null } : { connected: true, version: "0.3.25" },
      first_run: sc === "wizard",
      time: new Date().toISOString(),
    }),
    settings: () => json(mockSettings),
    secrets: () => json({ items: [
      { key: "comfyui_api_key", configured: true, updated_at: "2025-08-01 10:00" },
      { key: "comfyui_client_cert", configured: false },
      { key: "tls_ca_cert", configured: false },
    ] }),
    comfyui: () => json(!mockConnected ? { online: false, ok: false, connected: false } : { online: true, ok: true, connected: true, version: "0.3.25", devices: [{ type: "cuda", name: "mock" }], nodes_total: 320, custom_nodes: FAKE_NODES, missing: FAKE_NODES.filter((n) => !n.installed) }),
    probe: () => json(sc === "fail" ? {
      result: "warn",
      summary: "版本过旧（mock）",
      steps: [
        { id: "connect", label: "连接 ComfyUI 服务", status: "ok", detail: "已连接 127.0.0.1:8188" },
        { id: "info", label: "读取对象信息 / 版本", status: "ok", detail: "v0.3.25" },
        { id: "nodes", label: "检查自定义节点", status: "warn", detail: "1 个节点缺失：ComfyUI-WanVideoWrapper" },
        { id: "summary", label: "汇总", status: "warn", detail: "缺少 Wan 视频节点" },
      ],
    } : {
      result: "ok",
      summary: "一切正常",
      steps: [
        { id: "connect", label: "连接 ComfyUI 服务", status: "ok", detail: "已连接 127.0.0.1:8188" },
        { id: "info", label: "读取对象信息 / 版本", status: "ok", detail: "v0.3.25" },
        { id: "nodes", label: "检查自定义节点", status: "ok", detail: "全部就绪" },
        { id: "summary", label: "汇总", status: "ok", detail: "模型与节点可用" },
      ],
    }),
    catalog: () => json({
      families: [
        { id: "anima", label: "Anima", description: "经典 Anima 系列，通用二次元插画" },
        { id: "illustrious", label: "Illustrious", description: "Illustrious-XL 系列，多 LoRA 与精细控制" },
      ],
      checkpoints: sc === "missing-model" ? [] : FAKE_CHECKPOINTS,
      loras: FAKE_LORAS,
      workflows: FAKE_WORKFLOWS.map((item) => sc === "missing-node" ? { ...item, compatible: false, missing_nodes: ["CheckpointLoaderSimple"] } : item),
      nodes: FAKE_NODES,
    }),
    models: () => json({
      checkpoints: FAKE_CHECKPOINTS,
      loras: FAKE_LORAS,
      nodes: FAKE_NODES,
      missing_nodes: FAKE_NODES.filter((n) => !n.installed),
      download: { enabled: true, mode: "local", local_configured: true },
    }),
    diagnostics: () => json({
      app: { name: "WineFox Desktop", version: "1.0.0-mock", build: "dev-mock" },
      plugin: { name: "astrbot_plugin_comfyui_pro_UltraPlusMax", version: "8.5.10" },
      comfyui: sc === "fail" ? { connected: false, version: null, url: "http://127.0.0.1:8188" } : { connected: true, version: "0.3.25", url: "http://127.0.0.1:8188" },
      nodes: { total: 320, missing: FAKE_NODES.filter((n) => !n.installed).map((n) => n.name) },
      config_health: [
        { id: "server", label: "服务地址", status: "ok", detail: "已配置" },
        { id: "api_key", label: "API Key", status: "ok", detail: "已配置" },
        { id: "wan_nodes", label: "Wan 视频节点", status: sc === "fail" ? "warn" : "ok", detail: sc === "fail" ? "ComfyUI-WanVideoWrapper 未安装" : "就绪" },
      ],
      log_tail: {
        truncated: true,
        lines: [
          "[info] WineFox Desktop 启动，插件版本 8.5.10",
          "[info] 连接 ComfyUI 成功（127.0.0.1:8188）",
          sc === "fail" ? "[warn] 自定义节点缺失：ComfyUI-WanVideoWrapper" : "[info] 自定义节点全部就绪",
          "[info] 生成任务完成：seed=123456 · 24 步 · 2.3s",
          sc === "fail" ? "[error] 采样失败：Sampling error (mock)" : "[info] 队列空闲",
        ],
      },
    }),
  };

  // 动态路由
  async function route(path, opts) {
    const method = (opts?.method || "GET").toUpperCase();
    const u = new URL(path, location.origin);

    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    if (u.pathname === "/api/v1/health") return await wait(150), base.health();
    if (u.pathname === "/api/v1/settings" && method === "GET") return await wait(100), base.settings();
    if (u.pathname === "/api/v1/settings" && (method === "PUT" || method === "PATCH")) {
      const patch = JSON.parse(opts.body || "{}");
      for (const [key, value] of Object.entries(patch)) {
        if (value && typeof value === "object" && !Array.isArray(value)) mockSettings[key] = { ...(mockSettings[key] || {}), ...value };
      }
      if (patch.comfyui) mockConnected = !!mockSettings.comfyui.server_address;
      return await wait(120), base.settings();
    }
    if (u.pathname === "/api/v1/ai/test" && method === "POST") {
      mockSettings.ai_provider.tested = true;
      return json({ ok: true, tested: true, message: "模型测试通过" });
    }
    if (u.pathname === "/api/v1/ai/models" && method === "POST") return json({ models: ["mock-model"] });
    if (u.pathname === "/api/v1/secrets" && method === "GET") return await wait(100), base.secrets();
    if (u.pathname.startsWith("/api/v1/secrets/")) {
      const key = decodeURIComponent(u.pathname.split("/").pop());
      if (method === "DELETE") return json({ ok: true, key, configured: false });
      if (method === "PUT") return json({ ok: true, key, configured: true });
    }
    if (u.pathname === "/api/v1/comfyui") return await wait(100), base.comfyui();
    if (u.pathname === "/api/v1/comfyui/probe" || u.pathname === "/api/v1/probe") return await wait(600), base.probe();
    if (u.pathname === "/api/v1/catalog") return await wait(150), base.catalog();
    if (u.pathname === "/api/v1/models") return await wait(150), base.models();
    if (u.pathname === "/api/v1/characters/preview" && method === "POST") {
      const body = JSON.parse(opts.body || "{}");
      return await wait(350), json({
        ...mockLoraPreview(body),
        character_recognition: mockCharacterRecognition(body.source_prompt || body.prompt, {
          enabled: mockSettings.character_recognition.enabled,
          appearance: body.include_character_appearance === true, degraded: sc === "character-offline",
        }),
      });
    }
    if (u.pathname === "/api/v1/characters" && method === "GET") {
      const query = String(u.searchParams.get("q") || "").toLowerCase();
      const items = FAKE_CHARACTERS.filter((item) => !query || [item.tag, item.name, item.work_tag, ...item.zh_names, ...item.other_names]
        .some((name) => name.toLowerCase().includes(query)));
      return await wait(220), json({ items: items.slice(0, Number(u.searchParams.get("limit") || 30)), total: items.length, degraded: sc === "character-offline", reason: sc === "character-offline" ? "network_unavailable" : "" });
    }
    if (u.pathname === "/api/v1/characters/test" && method === "POST") {
      return await wait(200), json({ ok: sc !== "character-offline", reason: sc === "character-offline" ? "network_unavailable" : "" });
    }
    if (u.pathname === "/api/v1/characters/cache/clear" && method === "POST") {
      const body = JSON.parse(opts.body || "{}");
      if (body.confirm !== true) return json({ error: "需要确认清空缓存" }, 422);
      FAKE_CHARACTERS.forEach((item) => { item.fetched_at = 0; });
      return json({ ok: true, cleared: FAKE_CHARACTERS.length });
    }
    const characterMatch = u.pathname.match(/^\/api\/v1\/characters\/([^/]+)(?:\/(thumbnail))?$/);
    if (characterMatch) {
      const item = FAKE_CHARACTERS.find((entry) => entry.tag === decodeURIComponent(characterMatch[1]));
      if (!item) return json({ error: "角色不存在" }, 404);
      if (characterMatch[2] && method === "GET") {
        return new Response(decodeURIComponent(svgImage(23, "Character", 160, 160).split(",").slice(1).join(",")), { headers: { "Content-Type": "image/svg+xml" } });
      }
      if (method === "PATCH") {
        const patch = JSON.parse(opts.body || "{}");
        if (!Array.isArray(patch.zh_names)) return json({ error: "中文名格式错误" }, 422);
        item.user_zh_names = [...new Set(patch.zh_names.map(String).map((value) => value.trim()).filter(Boolean))];
        item.zh_names = [...item.user_zh_names];
      }
      return json(item);
    }
    if (u.pathname === "/api/v1/lora/library/match-preview" && method === "POST") {
      const body = JSON.parse(opts.body || "{}");
      return await wait(450), json(mockLoraPreview(body));
    }
    if (u.pathname === "/api/v1/lora/library" && method === "GET") {
      const family = u.searchParams.get("family") || "illustrious";
      const includeQuarantined = u.searchParams.get("include_quarantined") === "1";
      const items = FAKE_LORA_LIBRARY.filter((item) => item.family === family && (includeQuarantined || item.state !== "quarantined"));
      return await wait(220), json({ items, total: items.length });
    }
    const loraLibraryMatch = u.pathname.match(/^\/api\/v1\/lora\/library\/([^/]+)(?:\/(quarantine|restore))?$/);
    if (loraLibraryMatch) {
      const [, id, action] = loraLibraryMatch;
      const item = FAKE_LORA_LIBRARY.find((entry) => entry.id === decodeURIComponent(id));
      if (!item) return json({ error: "LoRA 档案不存在" }, 404);
      if (method === "PATCH") Object.assign(item, JSON.parse(opts.body || "{}"));
      if (method === "POST" && action === "quarantine") { item.state = "quarantined"; item.disabled = true; }
      if (method === "POST" && action === "restore") item.state = "installed";
      return await wait(180), json(item);
    }
    if (u.pathname === "/api/v1/lora/search" && method === "GET") {
      const query = String(u.searchParams.get("q") || "").toLowerCase();
      const family = u.searchParams.get("family") || "illustrious";
      const page = Math.max(1, Number(u.searchParams.get("page") || 1));
      const pageSize = Math.max(1, Math.min(Number(u.searchParams.get("limit") || 20), 20));
      const requestedSources = u.searchParams.getAll("source");
      let items = FAKE_LORA_SEARCH.filter((item) => !requestedSources.length || requestedSources.includes(item.source));
      if (query.includes("verina") || query.includes("维里奈")) items = items.filter((item) => item.id.includes("verina"));
      const total = items.length;
      const start = (page - 1) * pageSize;
      return await wait(650), json({
        query,
        family,
        items: items.slice(start, start + pageSize),
        page,
        page_size: pageSize,
        total,
        has_more: start + pageSize < total,
        searched_terms: [query, query.includes("维里奈") ? "Verina" : query],
        errors: [],
      });
    }
    if (u.pathname === "/api/v1/lora/bridge/probe" && method === "POST") {
      return await wait(380), json({ ok: true, mode: "local", message: "本机 LoRA 目录可写，安装通道已就绪" });
    }
    if (u.pathname === "/api/v1/lora/downloads" && method === "POST") {
      const body = JSON.parse(opts.body || "{}");
      const result = FAKE_LORA_SEARCH.find((item) => item.id === body.result_id);
      if (!result) return json({ error: "搜索结果已过期" }, 404);
      const id = "lora_download_" + String(++seq);
      const job = { id, status: "running", message: "正在读取模型信息", progress: { percent: 12 }, result_id: result.id, alias: body.alias || "", result: null };
      loraDownloads.set(id, job);
      return json(job, 202);
    }
    const loraDownloadMatch = u.pathname.match(/^\/api\/v1\/lora\/downloads\/([^/]+)$/);
    if (loraDownloadMatch && method === "GET") {
      const job = loraDownloads.get(loraDownloadMatch[1]);
      if (!job) return json({ error: "下载任务不存在" }, 404);
      const next = Math.min(100, Number(job.progress?.percent || 0) + 34);
      job.progress = { percent: next };
      job.message = next < 70 ? "正在下载 LoRA 文件" : next < 100 ? "正在整理预览与触发词" : "安装完成";
      if (next >= 100) {
        job.status = "completed";
        const source = FAKE_LORA_SEARCH.find((item) => item.id === job.result_id);
        const filename = String(source?.name || "downloaded_lora").replace(/[^0-9a-z]+/gi, "_").replace(/^_|_$/g, "").toLowerCase() + ".safetensors";
        job.result = { filename };
        if (!FAKE_LORA_LIBRARY.some((item) => item.filename === filename)) {
          FAKE_LORA_LIBRARY.unshift({ id: "lib_download_" + String(seq), name: source?.name || "Downloaded LoRA", filename, family: "illustrious", state: "installed", disabled: false, character: job.alias, role: "character", aliases: job.alias ? [job.alias] : [], triggers: source?.trained_words || [], preview: source?.preview_token || "" });
        }
      }
      return json(job);
    }
    if (u.pathname === "/api/v1/diagnostics/export") return json({ format: "json", content: JSON.stringify({ app: base.diagnostics(), note: "脱敏导出（mock）" }, null, 2) });
    if (u.pathname === "/api/v1/diagnostics") return await wait(150), base.diagnostics();

    if (u.pathname === "/api/v1/uploads" && method === "POST") {
      const file = opts.body?.get?.("file");
      const name = file?.name || "ref.png";
      return json({ url: svgImage(7, "ref", 512, 768), name, width: 512, height: 768 });
    }

    if (u.pathname === "/api/v1/jobs" && method === "POST") {
      const job = makeJob(JSON.parse(opts.body || "{}"), mockSettings.character_recognition, sc);
      // 模拟进度推进
      const advance = () => {
        const j = jobs.get(job.id);
        if (!j) return;
        if (j.status === "queued") {
          j.status = "running";
          j.progress = 0.12;
          setTimeout(advance, sc === "queued" ? 5200 : sc === "fail" ? 500 : 800);
        } else if (j.status === "running") {
          j.progress = Math.min(1, j.progress + (sc === "queued" ? 0.22 : 0.3));
          if (j.progress >= 1) { completeJob(j, sc); }
          else setTimeout(advance, sc === "fail" && j.progress > 0.45 ? 250 : 800);
        }
      };
      setTimeout(advance, sc === "queued" ? 5000 : 300);
      return json(job, 202);
    }
    const jobMatch = u.pathname.match(/^\/api\/v1\/jobs\/([^/]+)(?:\/(cancel))?$/);
    if (jobMatch) {
      const [, id, cancel] = jobMatch;
      const job = jobs.get(id) || history.find((h) => h.id === id);
      if (!job) return json({ error: "任务不存在" }, 404);
      if (cancel) { job.status = "cancelled"; return json({ ok: true, status: "cancelled" }); }
      return json(job);
    }

    if (u.pathname === "/api/v1/history/stats" && method === "GET") {
      seedHistory();
      return json({ generated_24h: history.filter((item) => item.status === "completed" && new Date(item.created_at).getTime() >= Date.now() - 86400000).length });
    }
    if (u.pathname === "/api/v1/history" && method === "GET") {
      seedHistory();
      const limit = parseInt(u.searchParams.get("limit") || "24", 10);
      const cursor = parseInt(u.searchParams.get("cursor") || "0", 10);
      const q = (u.searchParams.get("q") || "").toLowerCase();
      const status = u.searchParams.get("status");
      const trash = u.searchParams.get("trash") === "1";
      let items = history.filter((h) => h.trashed === trash);
      if (q) items = items.filter((h) => (h.prompt || "").toLowerCase().includes(q) || String(h.seed).includes(q));
      if (status === "favorite") items = items.filter((h) => h.favorite);
      else if (status) items = items.filter((h) => h.status === status);
      const total = items.length;
      const page = items.slice(cursor, cursor + limit);
      return json({ items: page, total, next_cursor: cursor + limit < total ? cursor + limit : null, prev_cursor: cursor > 0 ? Math.max(0, cursor - limit) : null });
    }
    const histAct = u.pathname.match(/^\/api\/v1\/history\/([^/]+)\/(favorite|unfavorite|trash|restore|purge)$/);
    if (histAct) {
      const [, id, act] = histAct;
      const it = history.find((h) => h.id === id);
      if (!it) return json({ error: "记录不存在" }, 404);
      if (act === "favorite") it.favorite = true;
      if (act === "unfavorite") it.favorite = false;
      if (act === "trash") it.trashed = true;
      if (act === "restore") it.trashed = false;
      if (act === "purge") history.splice(history.indexOf(it), 1);
      return json({ ok: true });
    }

    if (u.pathname === "/api/v1/categories") {
      seedHistory();
      // 与真实后端一致：{name, count}（前端做字段归一化兼容）
      const counts = {};
      favorites.forEach((f) => { counts[f.category] = (counts[f.category] || 0) + 1; });
      return json({ items: Object.entries(counts).map(([name, count]) => ({ name, count })) });
    }
    if (u.pathname === "/api/v1/favorites" && method === "GET") {
      seedHistory();
      const q = (u.searchParams.get("q") || "").toLowerCase();
      const cat = u.searchParams.get("category");
      let items = favorites.filter((f) => !cat || f.category === cat);
      if (q) items = items.filter((f) => (f.note || "").toLowerCase().includes(q) || (f.prompt || "").toLowerCase().includes(q));
      return json({ items, total: items.length });
    }
    if (u.pathname === "/api/v1/favorites" && method === "POST") {
      const body = JSON.parse(opts.body || "{}");
      // 与真实后端一致：新建的提示词收藏没有图片（前端用占位徽记渲染）
      const fav = { id: "fav_" + String(++seq), note: body.note || "", category: body.category || "未分类", prompt: body.prompt || "", created_at: new Date().toISOString() };
      favorites.unshift(fav);
      return json(fav, 201);
    }
    const favMatch = u.pathname.match(/^\/api\/v1\/favorites\/([^/]+)$/);
    if (favMatch) {
      const id = favMatch[1];
      const idx = favorites.findIndex((f) => f.id === id);
      if (idx < 0) return json({ error: "收藏不存在" }, 404);
      if (method === "DELETE") { favorites.splice(idx, 1); return json({ ok: true }); }
      if (method === "PUT") {
        const body = JSON.parse(opts.body || "{}");
        favorites[idx] = { ...favorites[idx], ...body };
        return json(favorites[idx]);
      }
    }

    return json({ error: `mock 未实现：${method} ${u.pathname}` }, 404);
  }

  const originalFetch = window.fetch;
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || "";
    if (url.includes("/api/v1/")) {
      if (offline) {
        await new Promise((r) => setTimeout(r, 120));
        throw new TypeError("Failed to fetch (mock offline)");
      }
      const urlObj = typeof input === "string" ? new URL(input, location.origin) : new URL(input.url, location.origin);
      const pathname = urlObj.pathname;
      // history/favorites 查询串保留
      const opts = init || {};
      opts.body = opts.body;
      return route(pathname + urlObj.search, { ...opts, url: urlObj });
    }
    return originalFetch(input, init);
  };
}
