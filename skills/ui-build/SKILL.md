---
name: ui-build
description: 做网页、前端页面或组件、落地页、海报、封面、logo、PPT、PDF / 简历排版、图标等界面或视觉产出时使用；觉得页面太丑、模板感重或有明显 AI 味，需要重新设计或改版时也使用。纯 AI 出图转 `image-agent`，界面文案编写或审校转 `product-copywriting`。
scope: work
---

# 界面构建与质量

伞形技能。本文件只做路由和共性约束，具体流程在下列子目录的 `SKILL.md`，检索库与脚本就地保留在各自目录内。

**第三方许可与归属**：`ui-ux-pro-max`、`ui-styling` 等子技能包含随技能打包的第三方衍生内容，来源为上游 [NextLevelbuilder/UI-UX-Pro-Max-Skill](https://github.com/NextLevelbuilder/UI-UX-Pro-Max-Skill)。其中 `ui-styling` 以同目录 `LICENSE.txt` 为准适用 Apache-2.0；`ui-ux-pro-max` 及同源改写的 `design-system`、`visual/brand`、`visual/design`、`visual/banner-design` 适用上游 MIT（Copyright (c) 2024 Next Level Builder）。它们不受仓库根 MIT 许可覆盖，详见根目录 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) 与各目录内许可文件；官方飞书、即梦技能不随仓分发。

## 先路由

| 要做的事 | 读这个 |
|---|---|
| 定 token 体系（primitive → semantic → component）、CSS 变量、间距字阶 | `design-system/SKILL.md`；细节 `design-system/references/token-architecture.md` |
| 写界面代码：组件规格、状态与变体、无障碍属性 | `design-system/references/component-specs.md`、`states-and-variants.md` |
| 写 shadcn/ui 组件、主题定制、暗色模式、响应式布局 | `ui-styling/SKILL.md` |
| 把 token 接到 Tailwind config | `design-system/references/tailwind-integration.md` |
| 新产品/新页面要定风格、配色、字体、UX 规范 | `ui-ux-pro-max/SKILL.md`（本地检索库，先检索再动手） |
| 反模板化：界面"一眼 AI 生成"、要定美学方向或重构 | `ux-anti-slop/SKILL.md` |
| 界面质量：新建或改版后走质量环、补真实状态、做审计 | `polished-ui/SKILL.md` |
| 改版既有界面：按症状定位层级/间距/对齐/可读性 | `references/diagnose.md`；视觉技巧 `references/techniques.md` |
| 色彩系统怎么定（HSL 色阶、感知亮度、冷灰） | `references/color-systems.md`（可运行生成器 `references/tokens.css`） |
| 出品牌：品牌识别、品牌语气、品牌规范、品牌素材管理 | `visual/brand/SKILL.md` |
| 出 logo / CIP 手册 / SVG 图标 / 社媒配图 | `visual/design/SKILL.md`（Logo、CIP、Icon、Slides、Social Photos 各章节） |
| 出 banner / 封面 / 头图（社媒、广告、网页、印刷） | `visual/banner-design/SKILL.md`；尺寸与风格 `visual/banner-design/references/banner-sizes-and-styles.md` |
| 出演示文稿、pitch deck、Chart.js 数据图 | `visual/design/references/slides.md` + `slides-html-template.md` |

**顺序**：定方向（`ux-anti-slop`）→ 定 token（`design-system`）→ 实现（`ui-styling`）→ 补状态与审计（`polished-ui`）。视觉产出反过来：先定美术方向（`visual/brand` 已有一套规范时直接读）→ 出图（`image-agent`）→ 版式与文字在 HTML/CSS 里做 → 截图导出（`browser-control`）。已有项目直接进对应环节，不要每次从第一步重来。

## 视觉产出（`visual/`）

原 `ui-design` 已并入本技能：`visual/brand`（品牌）、`visual/design`（logo / CIP / 图标 / 演示文稿 / 社媒图）、`visual/banner-design`（banner 完整 5 步流程，含 22 种风格与各平台尺寸）。网页、海报、封面、PPT、PDF / 简历排版等视觉产出与界面改版统一命中本技能的设计基线与验收口径。配图与生图走 `image-agent`，HTML 版式截图走 `browser-control`。

**外部依赖缺失时走替代路线，不要卡住**（原文来自 Claude 生态整包，本机没有这些技能；随技能打包的 `ui-styling` 等上游组件来源与许可见 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) 及目录内 `LICENSE.txt` / `LICENSE`）：

| 原文引用 | 本机替代 |
|---|---|
| `ai-artist` / `ai-multimodal`（生成视觉素材） | `image-agent` 技能，走 GRS 或 12AI 通道 |
| `chrome-devtools`（HTML 截图导出） | `browser-control` 的 Playwright MCP（无头后台，不抢焦点） |
| `frontend-design`（写 HTML/CSS 版式） | 直接写 HTML/CSS，版式参考 `visual/design/references/slides-html-template.md` |
| `/ck:xxx`、`/ckm:xxx` 斜杠命令 | 本机无效，按对应章节的文字流程走 |

**视觉类共性约束**：一次给 2–3 个明确美术方向（各自不同风格与配色），不是同一版微调；已有 logo/色板/字体先查 `visual/brand`，冲突以品牌规范为准；尺寸与安全区查表不凭记忆；交付物要拿到文件（PNG/SVG/HTML/PDF 落盘）；文字与图形分开生成，图像模型容易把字画坏，文字层用 HTML/CSS 叠。

**视觉类验收**：缩到手机大小仍读得清主体与文字；成品和说好的方向对得上（"极简"不出成"花哨"）；同一套物料跨尺寸的色值/字体/圆角/间距一致；图标在 16px 下仍可辨。

## 可直接运行的入口

```powershell
# 风格 / 配色 / 字体 / UX 规范 / 图表 / 图标 / 动效检索
python ~/.agents/skills/ui-build/ui-ux-pro-max/scripts/search.py "dashboard analytics" --domain style
python ~/.agents/skills/ui-build/ui-ux-pro-max/scripts/search.py "search interaction" --domain ux
# 一次生成整套设计系统建议
python ~/.agents/skills/ui-build/ui-ux-pro-max/scripts/search.py "SaaS tool" --design-system --format markdown
# 技术栈专属规范（react / vue / svelte / flutter / swiftui / wpf / winui / avalonia / threejs 等 22 个）
python ~/.agents/skills/ui-build/ui-ux-pro-max/scripts/search.py "form validation" --stack react

# 生成 token 并校验
node ~/.agents/skills/ui-build/design-system/scripts/generate-tokens.cjs
node ~/.agents/skills/ui-build/design-system/scripts/validate-tokens.cjs -d src/

# 加 shadcn/ui 组件、生成 Tailwind 配置
python ~/.agents/skills/ui-build/ui-styling/scripts/shadcn_add.py button dialog
python ~/.agents/skills/ui-build/ui-styling/scripts/tailwind_config_gen.py

# 幻灯片版式 / 文案 / 图表策略检索
python ~/.agents/skills/ui-build/design-system/scripts/search-slides.py "metrics dashboard" -d layout

# 视觉产出：logo / CIP 检索与生成、品牌规范同步到 token
python ~/.agents/skills/ui-build/visual/design/scripts/logo/search.py "tech startup modern" --design-brief -p "BrandName"
python ~/.agents/skills/ui-build/visual/design/scripts/cip/search.py "business card letterhead" --domain deliverable
node ~/.agents/skills/ui-build/visual/brand/scripts/sync-brand-to-tokens.cjs
```

Windows 上用 `python`，不要 `python3`。检索类脚本带 `--help`，参数以实际输出为准；`--domain` 和 `--stack` 的完整取值跑一次 `--help` 就有。

## 共性约束

- **先检索再动手。** `ui-ux-pro-max` 的本地库有 79 种风格、192 套产品配色、74 组字体搭配、119 条 UX 规范——不要凭印象编配色和字号。
- **先定 token，再写组件。** 颜色、间距、圆角、字号不散落在组件里，集中在 semantic 层；改主题时只改一处。
- **每个屏幕留一个非模板决策。** 布局、字号对比、留白节奏、图形语言至少有一处是针对这个产品想的，不是通用模板。
- **状态要真实。** 空状态、加载、错误、超长文本、无权限、离线——至少补到能看见的程度，不是只做 happy path。
- **可达性不是加分项。** 对比度、焦点态、键盘可达、语义标签按可用线做，不追求满分。
- 用户明确指定风格或要求保留现有视觉语言时，可偏离上面的默认做法。

## 验收看什么

1. 截图看首屏：三秒内说得清这是什么产品、主操作在哪。
2. 切到 420px：把**每个外壳**都过一遍，侧栏 / 导航的折叠行为是否与主站一致——不许一个收成轨道、一个硬占宽。
3. 竖屏记下三个数：`scrollWidth ≤ innerWidth`、外壳侧栏占宽、主内容最小可读宽；底部固定元素不遮主操作，角落小字（注释 / 版本号 / 免责）是换行或隐藏，不是被裁一半。
4. 关掉图片和字体加载：布局不塌。
5. 深色模式：不是简单反色，暗面层次和对比度仍然成立。
6. 走一遍空列表、加载中、提交失败三种状态：有话说、有下一步动作。
7. 对照 `ux-anti-slop` 的黑名单：没有紫渐变、居中 hero 配三卡片、图标乱撒、所有元素权重均等。

外壳优先的完整口径、假通过清单与断言写法见 `polished-ui/SKILL.md`「竖屏 / 移动设备适配（外壳优先）」。

## 相关

- 纯图形产出（logo、banner、海报、CIP、演示文稿） → 本技能 `visual/`：`visual/brand/SKILL.md`、`visual/design/SKILL.md`、`visual/banner-design/SKILL.md`
- 生图与截图 → `../image-agent/SKILL.md`、`../browser-control/SKILL.md`
