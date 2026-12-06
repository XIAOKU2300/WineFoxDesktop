# WineFox Desktop — 设计系统 (Design System)

> 现代 Windows 创作工具 × 纸稿 × 分级磨砂玻璃 × 手绘线条。
> 2026-12-06 用户确认：适中纸纹、炭灰底稿、淡樱粉纸。
> 保留玫瑰粉与金色、`app-logo.png`、月 / 远山 / 狐尾 / 地平线；
> 禁止高饱和堆叠、巨大渐变标题、游戏启动器卡片墙、远程素材与字体。

## 1. 设计原则

| 原则 | 落地 |
|---|---|
| 桌面工具感 | 紧凑行高、信息密度、明确的层级（顶栏/侧栏/内容区）、1px 低对比边框 |
| 纸稿 | 适中静态纸纹、铅笔页边线、裁切角标；内容纸片不模糊 |
| 艺术线条 | 所有强调状态可使用线条库；固定路径、`pathLength="1"`、非缩放笔触；装饰 `aria-hidden="true"` 且不可聚焦 |
| 分级玻璃 | G1 顶栏 / 侧栏：14px、1.08；G2 抽屉 / Toast / 进度 / 批量栏：20px、1.12；G3 模态 / 大图：24px、1.16，叠淡纸纹 |
| 无墙卡片 | 图片网格用细边框单元格，不用大卡片墙；装饰性渐变禁用，仅有单向 1px 高光 |
| 情感色克制 | 玫瑰粉主色 + 金色点缀，金仅用于装饰/边框/深色强调，不用作浅色文字 |

同屏有效背景模糊不超过 4 层。遮罩不做整屏模糊；打开模态时常驻外框退为实色纸。
通知只给最新两条分配模糊，较早的通知仍可读。减少透明度或动画时，全部玻璃退为实色纸。

| 线条 | 用途 |
|---|---|
| 手绘下划线 | 页面 / 面板标题、按钮悬停、角色命中 |
| 圈选 | 主导航当前页、设置分区、选中 chip / 模型族 |
| 波浪 | 区块分隔 |
| 勾 / 叉 | 成功、选中、失败与删除确认；不替代状态文字 |
| 裁切角标 | 画纸、纸片边缘 |
| 狐尾 / 月 / 远山 | 空态、等待、启动与品牌签名 |

## 2. 色彩与对比度（WCAG AA 实测）

| Token | 浅色 | 炭灰 | 淡樱 |
|---|---|---|---|
| `--paper` | `#F8F7F3` | `#222523` | `#FFF1F5` |
| `--paper-2` | `#EEEFEA` | `#2D322E` | `#F4DFE7` |
| `--paper-edge` | `#CDD1C9` | `#59625A` | `#DDBBC8` |
| `--paper-grain-opacity` | `.065` | `.090` | `.065` |
| `--ink` | `#252B2A` | `#F1F3EC` | `#442936` |
| `--ink-soft` | `#46514C` | `#BEC8C2` | `#684456` |
| `--pen-rose` | `#9B5067` | `#E7A1B6` | `#AD416B` |
| `--pen-gold`（装饰） | `#AD8748` | `#D8B678` | `#A78347` |
| `--action-bg` / 白字 | `#9B5067` | `#96465F` | `#A13C61` |
| `--glass-1-bg` | `rgba(255,255,252,.78)` | `rgba(35,40,37,.84)` | `rgba(255,247,250,.80)` |
| `--glass-2-bg` | `rgba(255,255,252,.88)` | `rgba(35,40,37,.90)` | `rgba(255,247,250,.90)` |
| `--glass-3-bg` | `rgba(255,255,252,.94)` | `rgba(35,40,37,.94)` | `rgba(255,247,250,.95)` |

`paper-shell.css` 把旧 `canvas/surface/text/muted/glass` 映射到新令牌，沿用页面既有布局。
正文与次级色来自 T9 已验收的相同令牌。以下使用 sRGB alpha 合成后计算相对亮度，
取纯黑 / 纯白底图的更坏值，比深浅纸色更严格（完整证据见 T9 验收报告）。

| 主题 | 层级 | 正文最低 | 次级最低 |
|---|---|---|---|
| 浅色 | G1 / G2 / G3 | 8.50 / 10.94 / 12.59 | 4.87 / 6.27 / 7.22 |
| 炭灰 | G1 / G2 / G3 | 8.00 / 9.80 / 11.17 | 5.21 / 6.39 / 7.28 |
| 淡樱 | G1 / G2 / G3 | 7.70 / 9.85 / 11.05 | 4.88 / 6.24 / 7.00 |

按钮白字对比度：浅色 5.62、炭灰 6.29、淡樱 6.30。
G3 叠最浓 `.15` 纸纹、纯白背景的附加极端测试最低为 4.53555，仍通过 AA。
链接另用深色墨水 `--link-ink`，状态文字用深绿 / 暗红 / 棕金，金色笔触不充当浅色正文。

## 3. 字体 / 间距 / 圆角 / 动效

- 字体栈沿用 `tokens.css`：界面 Segoe UI / 新宋体 / 微软雅黑，标题 Yu Mincho / 宋体，
  等宽 Cascadia Mono / Consolas。**无新增或外部字体**。
- 字号：11/12/13/14/16/20/28px；行高 1.35–1.55。
- 间距：4/8/12/16/24/32/48（`--sp-1..7`）。
- 圆角：控件 3–7px、重复项和模态 8px；徽章 / 筛选沿用已有形状。
- 动效只允许 `transform`、`opacity`、`stroke-dashoffset`、必要的 `clip-path`。
  禁止对 `filter`、`backdrop-filter`、`box-shadow`、尺寸与位置属性做关键帧或过渡。
- `--ease-pen: cubic-bezier(.18,.76,.28,1)`；落笔 620ms、起纸 180ms、晕开 300ms、
  叠纸 360ms、生产出图显影不超过 700ms。等待笔触可循环，其他状态不循环；隐藏页全部暂停。
- 玻璃模糊值固定，出现时只改变透明度与缩放；悬停加深阴影使用静态阴影层的 opacity。
- 无障碍集中于 `accessibility.css`：显式 `reduce` 或系统 reduce 且未显式 `full` 时，
  动画 / 过渡 / 模糊为零，保留静态纸纹与线条；高对比度去纸纹、加深边框。
- 缩放：rem 基准 14px，布局使用弹性 + 断点（1100/980/720/620px），覆盖 125%–200% DPI 与 1280×720、1920×1080。

| 语汇 | 表现 | 用途 |
|---|---|---|
| 落笔 | 归一化线条从 1 描到 0 | 标题、圈选、勾叉、空态 |
| 起纸 | 上移 2px、旋转不超过 .3°、静态阴影层淡入 | 图片与可交互纸片 |
| 晕开 | opacity + scale(.98 → 1) | 模态、Toast、抽屉 |
| 叠纸 | 从下方 12px 滑入 | 页面、分区、向导 |
| 显影 | 擦除铅笔遮罩露出原图 | 生成结果；减少动画直接显示 |

## 4. 无障碍

- 完整 `:focus-visible` 焦点环（2px `--ring`），Tab 顺序 = 文档顺序；
- 跳过链接（skip-link）、`aria-current="page"` 导航、`role="tablist/tab"` 模式切换、
  模态 `role="dialog" aria-modal` + Esc 关闭 + 初始焦点、Toast `role="status/alert"` + aria-live；
- 网格单元格可聚焦（tabindex=0）+ Enter/Space 预览；
- 快捷键：`Ctrl+Enter` 生成、`T` 切换主题（输入框内不拦截）。

## 5. 信息架构

```
WineFox Desktop
├─ 向导（首启门禁，8 步）
│   欢迎 → ComfyUI 地址 → 认证/TLS → 连接检测 → 模型与节点 → 模型族/工作流 → 旧数据导入 → 完成
├─ 生成  左：模型族/工作流/LoRA/队列 ｜ 中：画布（拖放） ｜ 右：提示词/负面/种子/尺寸/步数/CFG/采样器
├─ 历史  cursor 分页 + 搜索 + 状态筛选 + 预览 + 收藏 + 回收站（恢复/彻底删除）
├─ 收藏  分类 chip 筛选 + 备注/分类编辑 + 搜索 + 新建
├─ 模型与环境    checkpoint/节点/环境配置；ready/missing/incompatible
├─ LoRA          已安装/发现/匹配测试；本地档案、搜索下载与自动匹配统一入口
├─ 设置  ComfyUI 连接 / TLS / 认证与密钥 / 默认参数 / 界面
└─ 诊断  版本、ComfyUI、节点缺失、配置健康、日志摘要、脱敏导出
```

## 6. 安全约定

- **不渲染绝对路径**：所有名称经 `sanitizeName()`（取路径最后一段）；诊断页 URL 只显示 host。
- **密钥仅显示配置状态**：`GET /api/v1/secrets` 只返回 `{key, configured, updated_at}`；
  值仅通过 `PUT /api/v1/secrets/{key}` 写入；**token/密钥不写入 localStorage**。
- 无外部资源：无 CDN、无远程字体/图片/脚本；mock 图片为内联 SVG data URI。
- Mock 仅在 `?mock=1` / `?dev=1` 时动态 import `desktop_ui/dev/mock.js`，生产默认不启用。

## 7. API 契约（Agent 07 后端实现）

Base：`/api/v1`，JSON。错误统一 `{ "error": string }` + 非 2xx 状态码；离线时 fetch 拒绝。

| 方法 | 路径 | 用途 | 关键响应 |
|---|---|---|---|
| GET | `/health` | 健康/首启 | `{status, app:{name,version}, plugin:{version}, comfyui:{connected,version}, first_run:bool}` |
| GET | `/settings` | 读设置（无密钥） | `{wizard:{completed}, comfyui:{server_address,ssl_verify,connect_timeout,read_timeout}, tls:{enabled,verify,ca_configured}, auth:{mode}, defaults:{family,workflow,steps,cfg,sampler,width,height}, ui:{reduced_motion}}` |
| PUT | `/settings` | 部分合并保存 | 同上 |
| GET | `/secrets` | 密钥配置状态 | `{items:[{key,configured,updated_at?}]}` |
| PUT | `/secrets/{key}` | 写入密钥 `{value}` | `{ok,configured}` |
| DELETE | `/secrets/{key}` | 清除密钥 | `{ok}` |
| GET | `/comfyui` | 连接详情 | `{connected,version,devices,nodes_total,custom_nodes:[{name,installed,version}],missing:[]}` |
| POST | `/probe` | 连接检测（向导第 4 步） | `{result:'ok'|'warn'|'fail', summary, steps:[{id,label,status:'pending'|'running'|'ok'|'warn'|'fail',detail}]}` |
| GET | `/catalog` | 生成页资源 | `{families:[{id,label,description}], checkpoints:[{id,name,family,size,compat}], loras:[{id,label,family,tags,strength,compat}], workflows:[{id,label,mode:'txt2img'|'img2img'|'i2v'|'any',family}], nodes:[{name,installed,version}]}` |
| GET | `/models` | 模型页 | `{checkpoints:[], loras:[], nodes:[], missing_nodes:[], download:{enabled:false, reason:'v1 不支持在线下载'}}` |
| POST | `/uploads` | 上传参考图 (multipart `file`) | `{url, name, width, height}` |
| POST | `/jobs` | 提交任务 | `{id, status:'queued', queue_position, seed(解析后)}` (202) |
| GET | `/jobs/{id}` | 任务状态 | `{id,status:'queued'|'running'|'completed'|'failed'|'cancelled',progress:0..1,image:{url,width,height}?,seed,error?,queue_position?}` |
| POST | `/jobs/{id}/cancel` | 取消 | `{ok}` |
| GET | `/history?cursor&limit&q&status&trash=1` | cursor 分页 | `{items:[{id,prompt,negative_prompt,seed,width,height,steps,cfg,family,workflow,status,favorite,trashed,image:{url},created_at}], total, next_cursor, prev_cursor}` |
| POST | `/history/{id}/favorite` · `/unfavorite` · `/trash` · `/restore` · `/purge` | 操作 | `{ok}` |
| GET | `/categories` | 收藏分类计数 | `{items:[{id,label,count}]}` |
| GET | `/favorites?q&category` | 收藏列表 | `{items:[{id,note,category,prompt,image:{url},created_at}], total}` |
| POST | `/favorites` | 新建 `{note,category,prompt}` | 201 收藏对象 |
| PUT/DELETE | `/favorites/{id}` | 改/删 | 收藏对象 / `{ok}` |
| GET | `/diagnostics` | 诊断页 | `{app, plugin, comfyui:{connected,version,url}, nodes:{total,missing:[]}, config_health:[{id,label,status:'ok'|'warn'|'fail',detail}], log_tail:{lines:[], truncated}}` |
| POST | `/diagnostics/export` | 脱敏日志导出 | `{format:'json', content:'...'}`（内容不得含绝对路径与密钥） |

**轮询规则（前端实现）**：`running` → 1s；`queued` → 2s；请求失败 → 指数退避 1,2,4,8s → 封顶 10s。

**字段约定**：`image.url` 可为 `/media/...`、`blob:` 或 `data:`；`compat ∈ ready|missing|incompatible`；
所有名称类字段由后端给 basename（前端另有兜底清洗）。

## 8. 目录结构

```
desktop_ui/
├─ index.html          应用外壳（向导 + 顶栏 + 侧栏 + 视图容器）
├─ css/  tokens.css（令牌）· base.css（重置/焦点）· components.css（组件）· pages.css（页面布局）
│       materials.css（纸 / G1–G3）· line-art.css（笔触）· motion.css（动效语汇）
│       paper-shell.css（外壳与控件）· accessibility.css（统一系统偏好）
├─ js/   app.js（引导/路由/门禁）· api.js（客户端/轮询退避）· store.js（内存态）
│       utils.js（工具/图标/toast）· views/{wizard,generate,history,favorites,models,settings,diagnostics}.js
│       line-art.js（固定 SVG 库）· decorations.js（纯表现装饰）
├─ dev/  mock.js（仅 ?mock=1|dev=1 加载；场景 success/queued/fail/offline/history）
│       style_lab.html / .css / .js（独立风格样张；生产不加载）
└─ DESIGN_SYSTEM.md
```

## 9. 开发 Mock 场景

`index.html?mock=1&scenario=success|queued|fail|offline|history`
- success：任务 1–3s 完成，含 26 条历史与收藏种子数据
- queued：任务先排队 5s（2s 轮询可见）再运行再完成
- fail：连接降级、节点缺失、任务失败（错误可见于历史）
- offline：所有请求拒绝（验证诊断页离线可用、无崩溃）
- history：等价 success（历史页数据种子）
