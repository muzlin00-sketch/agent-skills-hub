# 通用类

技能与知识维护、记忆分层、agent工具和分发方法。

[返回总目录](../README.md) · [机器索引](../../index.json) · [技能目录](../../../skills/README.md)

> 自动生成，请修改 index.json 后重新运行生成器。库内位置相对本目录；external:// 不是浏览器链接，按本机配置里的 roots.* 解析后读取（缺键即这台机器没有那份资料）。历史归档和项目资料不自动成为全局规则。

## 维护规范与当前流程

| 文档名 | 简述 / 何时读 | 位置（相对本目录） | 权威 / 状态 · 更新 | id |
|---|---|---|---|---|
| [多写者并发写入纪律（同文件独占、禁 amend、临时索引只提交自己的 hunk、构建副作用、守卫时序）](<多写者并发写入纪律.md>) | 同一工作区多 agent/窗口并发改文件时的提交纪律：写域按文件独占、禁 amend、临时索引只带自己的 hunk、提交前机械复核、构建命令可能写穿别人目录、守卫与断言的时序；派发写任务或合并提交前读。 | `多写者并发写入纪律.md` | process / active · 2026-11-12 | `dev.method.multi-writer-git` |
| [给子代理写任务书（项目经理式委托，AI 不是机器）](<外部模型任务书写法.md>) | 主代理以项目经理视角向 DSH 原生子代理委托任务的写法：交代背景因果、真实边界、结果用途并放开解法与隐患上报，不用编号禁令与填空模板；附对照实证。 | `外部模型任务书写法.md` | canonical / active · 2026-12-16 | `meta.method.external-model-brief` |
| [成品观感优先准则：以实际成品观感为唯一验收标准（指标只用于定位问题）](<成品观感优先准则.md>) | 制作类任务验收必读：技术指标、流程完成、任务状态都不等于成品可用，要完整播放对照后按观感判定；冲突时观感优先并记录取舍。 | `成品观感优先准则.md` | canonical / active · 2026-10-17 | `meta.spec.finished-quality-first` |
| [项目文档体系](<项目文档体系.md>) | 建立或维护 AI 可读的项目文档体系时阅读：五层结构与七段骨架（含全库适用范围与不套骨架的例外）、源码索引硬规则（只写路径#符号、禁行号）、留/迁/生成三分与三类不能迁的例外（守卫解析内容/索引导航/时间戳记录）、doc-source-symbols 守卫与棘轮基线、单文档迁移验收清单与批次写域纪律，附常见反例与真实迁移实测证据。 | `项目文档体系.md` | canonical / active · 2026-12-13 | `shared.method.project-doc-system` |
| [知识库维护规范](<知识库维护规范.md>) | 用于约束知识库维护规范相关工作的执行口径、参数或检查要求；开始对应任务前阅读以保持实现一致。 | `知识库维护规范.md` | canonical / active · 2026-12-13 | `shared.spec.knowledge-maintenance` |
| [记忆分层与资料边界](<记忆分层与资料边界.md>) | 用于约束记忆分层与资料边界相关工作的执行口径、参数或检查要求；开始对应任务前阅读以保持实现一致。 | `记忆分层与资料边界.md` | canonical / active · 2026-12-13 | `shared.spec.memory-layers` |
| [技能编写与存放规范](<技能编写与存放规范.md>) | 用于约束技能编写与存放规范相关工作的执行口径、参数或检查要求；开始对应任务前阅读以保持实现一致。 | `技能编写与存放规范.md` | canonical / active · 2026-12-13 | `shared.spec.skill-authoring` |
| [子代理模型选型参考（DSH 原生子代理授权池）](<子代理模型动态选型.md>) | 面向 DSH 原生子代理授权池的模型选型参考：按任务角色给出当期配置示例——高性价比执行（如 DeepSeek 档）、强推理/设计（如 GPT 档）、文稿/审美与识图（如 Gemini 档），示例随可用池、证据与价格更新；说明官方文档、权威榜单、社区综合评价、实时价格/小样实测的选型与独立审查边界，并给出用 `tools/model-evidence-refresh.mjs` 按需生成证据包、抽查来源、记录日期并校准口径的动态机制。 | `子代理模型动态选型.md` | canonical / active · 2026-12-17 | `shared.impl.subagent-model-catalog` |
| [上游中转平台模型与人民币计价规范](<上游中转平台模型与人民币计价规范.md>) | 核对 12AI 与 GRS 的真实模型型号、本账号分组开通情况与人民币单价时读：写明 New-API 的 tiered_expr / 按次 / model_ratio 三分支算价、模型级 group_ratio 与促销只乘一次、usd_exchange_rate 币种口径、GRS credits/20000 与价格页解析边界、探活 max_tokens>=16，并给出排障判据；数字每次现查，本文只固定算法。 | `上游中转平台模型与人民币计价规范.md` | canonical / active · 2026-12-08 | `shared.spec.upstream-model-pricing` |

## 详细参考：按任务读取

| 文档名 | 简述 / 何时读 | 位置（相对本目录） | 权威 / 状态 · 更新 | id |
|---|---|---|---|---|
| [工程改动分析案例（地址契约统一 / 前后端注册表落地）](<工程改动分析案例.md>) | 两则工程案例：改 Provider 地址前先对齐 BASE_URL 契约，以及前后端注册表的分层落地形状；做同类改动时对照。 | `工程改动分析案例.md` | process / active · 2026-11-28 | `dev.case.change-analysis` |
| [同类 Bug 类别清单（症状对号入座 + 全库扩散 checklist）](<同类Bug类别清单.md>) | 把缺陷症状归到可对号入座的类别，每类附全库扩散 checklist；修一个缺陷、排查同类根因时读。 | `同类Bug类别清单.md` | process / active · 2026-11-28 | `dev.dataset.bug-class-catalog` |
| [功能板块审查方法（五维判据、三档硬编码判定、评分卡格式、闭环纪律、真实案例与反模式）](<功能板块审查方法.md>) | 功能板块完成后如何组织真正挡得住缺陷的独立审查：除单文件笔误、纯文案微调等 L0 微修外，由不同于实现写者的干净上下文审查；按触碰面用架构、前端、单一真源、权限边界、资金不变量五维判据取证，产出必须改/不必改清单并三选一闭环，附假守卫、探针残留案例与反模式。 | `功能板块审查方法.md` | canonical / active · 2026-12-17 | `dev.method.feature-review` |
| [Agent 工具与技能池自身（结构规则、原生子代理/扇出选型与可观测性、历史模型实测、环境口径、沉淀流程）](<Agent工具与技能池.md>) | 记录技能池与资料库结构、原生 subagent/subagent_fork/workflow 的选型与可观测协议（list_subagent_models 授权池、list_agents/send_message/wait_agent）、外部 API 技能子代理的历史实测与退役说明、本机环境口径和沉淀流程。 | `Agent工具与技能池.md` | canonical / active · 2026-12-16 | `meta.method.agent-tooling` |
| [分发包设计与安装器：三类东西分开打包 / 版本目录+链接 / 沙箱逐项验收（含 Windows .cmd 调用与 staging 递归坑）](<分发包设计与安装器.md>) | 用于说明分发包设计与安装器：三类东西分开打包 / 版本目录+链接 / 沙箱逐项验收的通用方法、流程和判断依据；遇到相应任务或需要选择执行路径时阅读。 | `分发包设计与安装器.md` | canonical / active · 2026-09-19 | `meta.method.distribution` |
| [DeepSeek Harness（DSH）底座：插件架构、智能体运行时、上下文压缩、工具/MCP、子代理与队友、技能发现、沙箱、本地插件](<DeepSeek Harness 底座.md>) | 改造本机智能体接线、排查上下文变长/工具不可见/子代理不可寻址前先读：DSH 的 turn 与工具循环、压缩触发公式与全部配置项、MCP 与 readOnly 的核实结论、子代理 roster 与 steer/interrupt、技能 rank 表、沙箱模式与 fail-closed、profile/patch 本地插件挂法。 | `DeepSeek Harness 底座.md` | canonical / active · 2026-11-11 | `meta.spec.deepseek-harness` |
| [架构先行方法详细操作指南](<architecture-first-详细操作.md>) | 用于记录架构先行方法详细操作指南的完整操作步骤、检查点和历史上下文；需要复现或追溯该技能时阅读，本文是当前在用的详细操作手册。 | `architecture-first-详细操作.md` | implementation / active · 2026-12-16 | `shared.spec.architecture-first-详细操作` |
| [持续生产沉淀详细操作指南](<continuous-production-详细操作.md>) | 用于记录持续生产沉淀详细操作指南的完整操作步骤、检查点和历史上下文；需要复现或追溯该技能时阅读，本文是当前在用的详细操作手册。 | `continuous-production-详细操作.md` | implementation / active · 2026-10-16 | `shared.spec.continuous-production-详细操作` |
| [REA 逆向工具选型速查（未安装）](<REA逆向工具选型速查.md>) | REA（逆向一切）MCP 工具速查：仓库清单、为何不建议装 dsh-rea 薄封装、Ghidra/jadx 等前置依赖与本机现状、合理使用边界。当前未安装，需要逆向时先读此篇。 | `REA逆向工具选型速查.md` | canonical / active · 2026-10-21 | `shared.ref.rea-tooling` |

## 过程记录：历史原文与决策依据，不作当前操作指令

| 文档名 | 简述 / 何时读 | 位置（相对本目录） | 权威 / 状态 · 更新 | id |
|---|---|---|---|---|
| [技能整理审计与迁移记录（2026-10-16）](<技能整理审计-2026-10-16.md>) | 用于保存技能整理审计与迁移记录的过程记录、变更依据和审计证据；需要追溯整理经过或历史决策时阅读，本文属于历史归档。 | `技能整理审计-2026-10-16.md` | process / active · 2026-10-16 | `meta.log.skill-audit-20261016` |
| [同类技能体检原文（2026-11-25，Gemini 4）](<同类技能体检-2026-11-25.md>) | 按「把 SOTA 模型当同事」的标尺体检 feature-review、image-agent、keyshot-pipeline 与出版级写文审阅标准的原文，指出固定维度评分卡、固定条数、无条件必写条款等填表化设计与改法方向。 | `同类技能体检-2026-11-25.md` | process / active · 2026-11-25 | `meta.log.skill-batch-review-2026-11-25` |
| [设计类技能合并记录（2026-10-29）](<技能合并记录-2026-10-29.md>) | 记录设计类 9 个技能合并为 ui-design / ui-build 的依据、目录结构、不迁移 data 与 scripts 的原因及回滚方式；追溯 2026-10-29 技能整理决策时阅读，属历史过程记录。 | `技能合并记录-2026-10-29.md` | process / active · 2026-10-29 | `meta.log.skill-merge-20261029` |
| [sub_call 工具链审查原文（2026-11-25，Gemini 4）](<sub_call工具链审查-2026-11-25.md>) | 对 subagent-caller、sub_call.mjs、writing-review、subagent-dispatch 的一次整体审查原文，给出技能正文、脚本参数与 profile 提示词三层的问题清单与改写示范。 | `sub_call工具链审查-2026-11-25.md` | process / active · 2026-11-25 | `meta.log.sub-call-review-2026-11-25` |

## 已替代或归档条目（仅追溯）

| 文档名 | 简述 / 何时读 | 旧位置 | 权威 / 状态 · 更新 | id |
|---|---|---|---|---|
| [外部子代理调用详细操作指南（已退役）](<subagent-caller-详细操作.md>) | 已退役的外部 API 子代理方案，作为未来无原生子代理宿主时的可选备选架构与参数参考；现行委派由 subagent-dispatch 承担。 | `subagent-caller-详细操作.md` | implementation / archived · 2026-12-16 | `shared.spec.subagent-caller-详细操作` |
