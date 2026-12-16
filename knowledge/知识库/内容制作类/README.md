# 内容制作类

图片、视频、语音、叙事、3D与抠像。

[返回总目录](../README.md) · [机器索引](../../index.json) · [技能目录](../../../skills/README.md)

> 自动生成，请修改 index.json 后重新运行生成器。库内位置相对本目录；external:// 不是浏览器链接，按本机配置里的 roots.* 解析后读取（缺键即这台机器没有那份资料）。历史归档和项目资料不自动成为全局规则。

## 领域导航：先从这里选路线

| 文档名 | 简述 / 何时读 | 位置（相对本目录） | 权威 / 状态 · 更新 | id |
|---|---|---|---|---|
| [3D / Blender 领域地图（MCP 驱动、资产导入、导出、显存与坑）](<3d-领域地图.md>) | 用于快速了解3D / Blender 领域地图的资料范围、入口和分流关系；需要选择相关工具或查找该领域资料时先阅读。 | `3d-领域地图.md` | canonical / active · 2026-09-19 | `3d.method.overview` |
| [图片生成领域地图（选型/提示词/三阶段CG/抠像/接入 的路由）](<图片生成领域地图.md>) | 图片生成领域地图：按“选模型 / 写提示词 / 控密度 / 查案例 / 做关键镜头 CG / 调用出图 / 抠像 / 转视频”分流到对应条目，并给出管线视角（母版 → 构图 → 升维 → 降维 → 组合门禁）与跨项目铁律（母版先行、降维须以升维产物为底图、判官分只作诊断）。 | `图片生成领域地图.md` | canonical / active · 2026-12-16 | `image.method.overview` |
| [抠像与后处理领域地图（透明PNG / 绿幕mp4 / 批量视频）](<抠像与后处理领域地图.md>) | 用于快速了解抠像与后处理领域地图的资料范围、入口和分流关系；需要选择相关工具或查找该领域资料时先阅读。 | `抠像与后处理领域地图.md` | canonical / active · 2026-10-16 | `matting.method.overview` |
| [叙事/剧本领域地图（文档体系 + 防吃书校验 + 与配音/美术接口）](<叙事剧本领域地图.md>) | 用于快速了解叙事/剧本领域地图的资料范围、入口和分流关系；需要选择相关工具或查找该领域资料时先阅读。 | `叙事剧本领域地图.md` | canonical / active · 2026-09-19 | `narrative.method.overview` |

## 维护规范与当前流程

| 文档名 | 简述 / 何时读 | 位置（相对本目录） | 权威 / 状态 · 更新 | id |
|---|---|---|---|---|
| [科研宣传片分段制作（字数核算 → 分段切点 → 自包含文档 → 配图路径 → 模型选型）](<科研宣传片分段制作.md>) | 把口播稿转成分段视频描述与关键画面配图的完整做法：播读字数核算与帧对齐、四类切点处理、每段自包含文档结构、配图路径判据（实拍/程序绘制/图像模型/界面）、提示词正向写法与禁令分工、多模型横评方法与偏差类型、迭代修正清单、交付目录与文档口径、踩坑清单。参数为参考值，按项目条件调整。 | `科研宣传片分段制作.md` | implementation / active · 2026-11-21 | `content.method.research-film-breakdown` |
| [编辑契约（面向读者的文档编辑约定）](<编辑契约.md>) | 把用户材料整理成成稿时的判断口径：忠于信息不擅加核实意见、推测保持推测、正文独立可读、操作说明与正文分开、带媒体文档先保承载关系。 | `编辑契约.md` | canonical / active · 2026-11-04 | `content.spec.editorial-contract` |
| [语音语境配方库（同角色参考音选择与情绪语境方法）](<语音语境配方库.md>) | 按角色与场景选参考音、定情绪语境的通用配方；具体音色由项目维护，不凭通用知识推翻实测。 | `语音语境配方库.md` | process / active · 2026-11-23 | `content.voice.context-recipes` |
| [IndexTTS2 接口参考（/tts 18 参数与向量注入）](<IndexTTS2接口参考.md>) | IndexTTS2 的 /tts 接口 18 个位置参数固定顺序、向量模式注入写法与常见失败分支。 | `IndexTTS2接口参考.md` | implementation / active · 2026-11-23 | `content.voice.indextts2-api` |
| [参考音频与情绪制作记录](<参考音频与情绪制作记录.md>) | 参考音频规格与情绪制作流程的原始记录，配合 IndexTTS2 工作流使用。 | `参考音频与情绪制作记录.md` | process / active · 2026-11-23 | `content.voice.reference-selection` |
| [语音排障清单（远程直连与本地 worker 边界）](<语音排障清单.md>) | 语音合成排障顺序：先核密钥与目标模型，再查提示词、超时与音频体积；本地 worker 默认禁用。 | `语音排障清单.md` | process / active · 2026-11-23 | `content.voice.troubleshooting` |

## 详细参考：按任务读取

| 文档名 | 简述 / 何时读 | 位置（相对本目录） | 权威 / 状态 · 更新 | id |
|---|---|---|---|---|
| [Blender MCP 避坑清单（连接/执行/场景/超时/版本/安全，含证据等级与本机实测）](<Blender-MCP避坑清单.md>) | 用于记录Blender MCP 避坑清单中的具体案例、实测经验和问题处理结果；遇到类似情况或需要复盘时阅读。 | `Blender-MCP避坑清单.md` | implementation / active · 2026-09-19 | `3d.case.blender-mcp-pitfalls` |
| [Blender MCP 工具清单（31 个工具的实测必填/可选参数，按用途分组）](<Blender-MCP工具清单.md>) | 用于约束Blender MCP 工具清单相关工作的执行口径、参数或检查要求；开始对应任务前阅读以保持实现一致。 | `Blender-MCP工具清单.md` | implementation / active · 2026-09-19 | `3d.spec.blender-mcp-tools` |
| [AI 声音制作](<AI声音制作.md>) | 克隆音色的干声素材采集、处理与验收，以及配乐提示词写法与成品交付判据；解决不像本人、发音飘、情绪跑偏、成品带杂音。 | `AI声音制作.md` | implementation / active · 2026-12-01 | `content.method.ai-sound-production` |
| [AI 分镜生产与评级](<AI分镜生产与评级.md>) | 把剧本转成分镜表、按五级叠加原则给每个镜头判难度，再用九宫格、单帧线稿或结构人偶产出静态分镜并筛选。 | `AI分镜生产与评级.md` | implementation / active · 2026-12-01 | `content.method.ai-storyboard` |
| [AIGC 镜头制作](<AIGC镜头制作.md>) | 从剧本到交片的镜头制作判断框架：拆交付规格与复用空间、排站位与覆盖、定试跑预算与刹车线、挑片先验戏、粗剪交接与产能核算。 | `AIGC镜头制作.md` | implementation / active · 2026-12-01 | `content.method.aigc-shot-production` |
| [AIGC 场景与角色设计](<AIGC场景与角色设计.md>) | 静态设定图、场景图、角色图与道具图的设计路线判据：多元素拼接还是文生图定向、图修糊后降维再升维，含每条路线的失败模式与止损点；提示词按意图与约束描述、不套模板（含与 keyshot“降维”同名不同义的消歧）。 | `AIGC场景与角色设计.md` | implementation / active · 2026-12-01 | `content.method.aigc-visual-design` |
| [面向读者的文档编辑约定（仓库源版）](<document-editing/editorial-contract.md>) | 仓库侧原文：编辑时忠于用户信息、推测保持推测、正文独立可读、操作说明与正文分开。本机扩写后的 canonical 版本见 content.spec.editorial-contract（编辑契约）。 | `document-editing/editorial-contract.md` | implementation / active · 2026-11-12 | `content.spec.editorial-contract-source` |
| [飞书文档编辑的执行经验](<document-editing/feishu-api-lessons.md>) | lark-cli 文档读写接口优先、快照与局部更新、资源块保留、失败先查远端再重试、Windows 参数转义等执行经验。 | `document-editing/feishu-api-lessons.md` | implementation / active · 2026-11-12 | `content.spec.feishu-api-lessons` |
| [生图实测经验库（模型分工矩阵 / 画风路线 / 三阶段设定图 / UI 资产专项）](<生图实测经验库.md>) | 生图实测案例库：模型分工矩阵、画风路线（当期目标画风示例）、三阶段设定图流程、提示词铁律、UI/图标资产专项、图表横评、评审走原生 subagent（按插件授权池选模型，换判官型号须重算基线）与翻车记录；条目各自标日期，分数/阈值/型号属当期观察。 | `生图实测经验库.md` | implementation / active · 2026-12-16 | `image.case.experience` |
| [关键镜头 CG 判据与案例（三阶段判据 / 例外 / 母版与空间站位 / 实测经验）](<关键镜头CG判据与案例.md>) | 关键镜头 CG 的判据页：提示词按镜头撰写不套模板、三阶段判据与例外（升维/降维/文字静物）、降维必须以升维产物为底图、门禁不依赖单一判官（判官走原生 subagent（按授权池选模型）、换型号即换度量衡须重算基线）、母版先行与统一空间站位、带条件的实测经验与存量图批量修复；撰写指南在 keyshot-pipeline/references/prompt-writing.md。 | `关键镜头CG判据与案例.md` | implementation / active · 2026-12-16 | `image.spec.keyshot-templates` |
| [生图模型选型与社区弱项（2026-08 快照；型号以实时目录为准）](<生图模型选型.md>) | 生图模型的社区实测定位与弱项（以 2026-08 当期 4 个主力型号为例）、档位与像素映射、来源清单；型号与默认一律以 image_call.mjs --list-models 的实时目录与当期授权为准，本文只留选型判据与历史快照。 | `生图模型选型.md` | implementation / active · 2026-12-16 | `image.spec.model-selection` |
| [提示词密度、模板化与画质副作用（不套模板 / 工艺词反噬 / 方差代理）](<提示词密度与画质副作用.md>) | 提示词密度、模板化与画质副作用的取向与案例：模板化会把底图缺陷固化（悬空/断柄/手握空仍被判高分）、无信息量修饰不产生控制力、必写信息清单（结构接触/景别机位/光）、工艺词写成正面目标会反噬噪点、可选方差代理只做前后对比；含 2026-11-30 一次同底图同模型长/短对照（数值属当期例证，不是阈值）。写或精简提示词、排查噪点/颗粒/塑料感时阅读。 | `提示词密度与画质副作用.md` | implementation / active · 2026-12-01 | `image.spec.prompt-density` |
| [生图提示词范式（GPT 简洁直白 / Gemini 自然语言 brief）+ 反模式](<生图提示词范式.md>) | 生图提示词的两套范式（GPT 系简洁直白 / Gemini 系自然语言 brief，只示范措辞倾向）、反模式清单（含“套模板”）、编辑与图生图写法、迭代工作流；含“描述意图与约束、不套模板、工艺词不进正面目标”的现行取向与判据页指针。 | `生图提示词范式.md` | implementation / active · 2026-12-01 | `image.spec.prompting` |
| [出版级写文审阅标准（结构 / 文笔 / AI 味）](<出版级写文审阅标准.md>) | 用于约束出版级写文审阅标准相关工作的执行口径、参数或检查要求；开始对应任务前阅读以保持实现一致。 | `出版级写文审阅标准.md` | implementation / active · 2026-12-16 | `narrative.spec.writing-standards` |
| [Blender MCP 详细操作指南](<blender-mcp-详细操作.md>) | 用于记录Blender MCP 详细操作指南的完整操作步骤、检查点和历史上下文；需要复现或追溯该技能时阅读，本文是当前在用的详细操作手册。 | `blender-mcp-详细操作.md` | implementation / active · 2026-12-16 | `shared.spec.blender-mcp-详细操作` |
| [图片生成代理详细操作指南](<image-agent-详细操作.md>) | 图片生成代理的调用手册：参数速查、模型选择（按实时目录读、型号只作当期示例）、密钥与 Base URL 解析、异步任务轮询与续查、结果下载与扩展名处理、比例/档位实测、评审走原生 subagent（按插件授权池选模型）、常见问题与清理卫生。 | `image-agent-详细操作.md` | implementation / active · 2026-12-16 | `shared.spec.image-agent-详细操作` |
| [关键镜头 CG 管线详细操作指南](<keyshot-pipeline-详细操作.md>) | 关键镜头 CG 管线的阶段级操作手册：模型分工（当期示例）、资产分析与参考图纪律、构图/升维/降维各阶段操作（提示词按镜头撰写）、降维底图硬约束、门禁与止损、连续画面派生、母版先行、统一空间站位、棋盘立绘、九宫格与评审经验。 | `keyshot-pipeline-详细操作.md` | implementation / active · 2026-12-16 | `shared.spec.keyshot-pipeline-详细操作` |
| [视频提示词写法（按镜头/段落撰写 / H3 三核心字段通道格式 / [Shot N] 分段 / 镜头运动）](<视频提示词模板.md>) | 视频提示词写法：按镜头/段落写清主体、动作、运镜、节奏与约束，再按 H3 三核心字段（通道格式）落位，模板只作信息清单；含首行对齐指令、[Shot N] 分段与切镜、镜头运动=类型+幅度+速度、说话人/对白/画面文字与参考职责写法。 | `视频提示词模板.md` | implementation / active · 2026-12-01 | `video.spec.prompt-template` |
| [Seedance 2.5 即梦官方：30 秒一条多镜头与参考素材纪律](<Seedance即梦-多镜头与参考素材.md>) | 即梦官方 Seedance 2.5 一条生成 25-30 秒多镜头的参考素材摆法与提示词纪律，含时长与参考图张数上限；与 H3 六段式模板是两套做法，不要混用。 | `Seedance即梦-多镜头与参考素材.md` | implementation / active · 2026-11-19 | `video.spec.seedance-multishot` |
| [语境配方库（冷嘲/幽怨/疑惑等实配样本）](<语境配方库.md>) | 用于记录语境配方库中的具体案例、实测经验和问题处理结果；遇到类似情况或需要复盘时阅读。 | `语境配方库.md` | implementation / active · 2026-09-01 | `voice.case.context-recipes` |
| [念法设计：代入法 / 停顿改写 / 多 take 择优 / 验收](<念法设计.md>) | 用于说明念法设计：代入法 / 停顿改写 / 多 take 择优 / 验收的通用方法、流程和判断依据；遇到相应任务或需要选择执行路径时阅读。 | `念法设计.md` | canonical / active · 2026-09-19 | `voice.method.delivery-design` |
| [8 维情绪调色表（IndexTTS2 向量）](<情绪调色表.md>) | 用于说明8 维情绪调色表的通用方法、流程和判断依据；遇到相应任务或需要选择执行路径时阅读。 | `情绪调色表.md` | implementation / active · 2026-09-01 | `voice.method.emotion-palette` |
| [参考音工程：素材量化筛选 / 拼接 / 变调 / 审计](<参考音工程.md>) | 用于说明参考音工程：素材量化筛选 / 拼接 / 变调 / 审计的通用方法、流程和判断依据；遇到相应任务或需要选择执行路径时阅读。 | `参考音工程.md` | canonical / active · 2026-10-16 | `voice.method.ref-engineering` |
| [IndexTTS2 API 参数与诊断细节](<IndexTTS2-API参数与诊断.md>) | 用于约束IndexTTS2 API 参数与诊断细节相关工作的执行口径、参数或检查要求；开始对应任务前阅读以保持实现一致。 | `IndexTTS2-API参数与诊断.md` | implementation / active · 2026-09-01 | `voice.spec.indextts2-api` |
