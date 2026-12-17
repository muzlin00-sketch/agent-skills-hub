# Agent 工具与技能池自身（meta）

> 环境归属：private（自有平台，与任职无关）
> 领域：meta　权威等级：canonical
> 这份文档记录"我们用什么工具干活、工具的现状与已知问题"——避免每次都重新踩。

## 1. 技能池与资料库的结构

| 位置 | 作用 | 规则 |
|---|---|---|
| `~/.agents/skills/` | 可执行能力（SKILL.md + scripts） | 只维护一份；脚本**自定位**（Node `fileURLToPath(import.meta.url)`、Python `Path(__file__)`），跨技能引用走同级目录 |
| `~/.agents/knowledge/` | 技术资料库（本目录） | `index.json` 是唯一登记源，`README.md` 由脚本生成；库外文件写 `external://` |
| `~/.agents/AGENTS.md` | 所有 agent 的发现入口 | 技能池 + 资料库两条规则的落点 |
| 工具自带技能目录（`~/.codex/skills`、`~/.zcode/skills`） | 该工具自带技能 | 用户技能不放这里 |

**权责**：agent 可新增登记、提迁移建议、修校验错误；**权威归属 / 删除 / 覆盖项目规范由用户拍板**。

## 2. 原生子代理（`subagent`：评审、构思与执行）

体系只有三层原生委派工具：外部 API 技能子代理入口（`subagent-caller` 及 `tools/lib/sub_call.mjs` / `tools/sub_job.mjs`）已于 2026-12-16 退役；`image-agent`、`video-gen-agent` 只负责多模态生成通道，不是通用评审入口。

| 类别 | 工具 | 能力边界 |
|---|---|---|
| 会话原生**独立子代理** | `subagent` | 干净上下文执行常规读写、改码与测试；本地进程内均为 `continuable` 会话并挂入统一子代理树（支持 `list_agents` 查状态、`send_message` 插话或唤醒续聊、`wait_agent` 等待），在插件勾选多候选模型时支持经 `list_subagent_models` 现查后成对传 `provider` + `model` |
| 会话原生**分叉子代理** | `subagent_fork` | 继承当前对话已完成轮次（省背景并复用前缀缓存），同样进子代理树支持 `list_agents` / `send_message`；不支持切换模型路由 |
| **大规模扇出** | `workflow` | 几十个同类任务通过 JS 脚本并行/流水线编排，`agent(prompt, opts)` 支持结构化 `schema` 校验及在插件授权池内传 `provider`/`model` |

- **选型与观测协议**见技能 [`subagent-dispatch`](../../../skills/subagent-dispatch/SKILL.md)：独立任务用 `subagent`，建立在当前对话之上用 `subagent_fork`，几十个同类扇出用 `workflow`；常见组合是「先 `subagent` / `subagent_fork` 并行只读侦察，再按互不重叠写域派具名 `subagent` 实现并用 `list_agents` / `send_message` 跟踪」。
- **可寻址性与后端边界（源码证实）**：DSH 本地进程内 `spawn` 与 `fork` 后端创建的子代理均为 `continuable` 持久 Session，自动挂入根会话的子代理树，可直接通过 `list_agents` 与 `send_message` 寻址（标准预设默认 `interrupt: false` 不注册 `interrupt_agent`；`team_task_*` 共享任务板按会话 opt-in）。仅外部 CLI 单次执行后端（`one-shot`）不进入子代理树、不接受后续消息。
- **模型设置完全归插件界面（行为对齐说明）**：DSH「子智能体」插件勾选的是**授权可选池**而非省略参数时的强制默认值（省略 `provider`/`model` 会继承父模型，且授权池按新会话首轮快照生效）。主代理首派前用 `list_subagent_models` 核对插件授权池并成对传参即可真正按插件设置运行，排障探针见 [`subagent-dispatch`](../../../skills/subagent-dispatch/SKILL.md)。
- **模型选型**：按任务需要（结构/技术准确性、美学/主观风格等）与当期证据，参考[子代理模型动态选型](./子代理模型动态选型.md)从授权池选 `provider`+`model`，并用其中的动态校准机制按需复核；池内没有合适型号时如实说明，不退回自审，也不存在授权池外的调用通道。
- **分工口径**：按具体型号的能力与任务表现证据选（当期配置示例与刷新方式见[子代理模型动态选型](./子代理模型动态选型.md)），不按品牌或家族预设能力；用户点名时在授权池内按点名执行。
- **不要用轮询 `git status` / 文件时间戳 / 日志尾推测进度**：工作区是多写者共享的，会把别人的并发改动误判成本任务产出（实测出现过把其他窗口的 `tools/autodl/*` 当成子代理产出）。要状态用 `list_agents`，要纠偏用 `send_message`，等汇合点用 `wait_agent`。

### 历史记录：外部 API 技能子代理（已退役，仅追溯）

> 以下为 2026-09 至 11 月外部 API 技能子代理时期的实测与修复记录；相关技能与脚本已删除，只作历史证据，不作为当前入口或选型依据。当前模型选型见[子代理模型动态选型](./子代理模型动态选型.md)。

#### 模型可用性实测（2026-09-19，逐模型真调一次，非 `--list-models` 自述）

> 历史记录：2026-11-11 起模型改为动态目录驱动，下表是当时的账号组实测，只作历史证据；当前版本能否调用以 `--dry-run` 与实际请求为准，别把下表当选型依据。

| 模型 | 结果 | 原因 / 处理 |
|---|---|---|
| `gpt-5.6-terra` | ❌ 不可用 | HTTP 404 `model_not_found`："not supported by any configured account in this group"——**账号组没开通**，密钥没问题 |
| `gpt-5.6-sol` | ✅ 可用 | 首响较慢（简单 prompt 约 20s），但稳定 |
| `gpt-5.6-luna` | ✅ **可用（已修）** | 原先报 400 `Unsupported parameter: 'temperature'`——该模型不接受 temperature；脚本改为按模型配置省略该参数后正常 |
| `gemini-3.6-flash` | ✅ 可用 | 识图默认 |
| `gemini-3.5-flash-lite` | ✅ 可用 | 轻量提取 |
| `claude-opus-4-8` | ✅ 可用 | 点名才用 |

**结论**：GPT 系 2/3 可用（terra 未开通）、Gemini 系 2/2 可用、Claude 可用。
区分两类失败很重要：**404 = 账号组未开通该模型**（换模型，别重试）；**400 = 参数被该模型拒绝**（是客户端问题，改成省略参数即可）。
`--list-models` 说"密钥已配置"**不等于**账号组真开通。

#### 为此做的代码修正（`tools/lib/sub_call.mjs`）

> 2026-09 的历史修复记录：其中 `defaultModel` / `fallbackModels` / 静态 `unavailable` 标记已被 2026-11-11 的动态目录与 unavailable 清单取代，保留仅为追溯「为什么当时改成这样」。

- `defaultModel`：`gpt-5.6-terra`（404）→ **`gpt-5.6-sol`**；新增 `fallbackModels`，
  默认模型不可用时**自动回退**并打印提示；**显式 `-m` 指定时只警告、不偷偷换模型**。
- 新增模型级 `noTemperature` 标记（luna 用），把原先硬编码在请求逻辑里的 claude 例外也并入配置。
- 新增模型级 `unavailable` 标记（terra 用，附原因），`--list-models` 会标出"⚠ 当前账号不可用"和"省略temperature"。

## 3. 本机环境口径（踩过的）

- **PowerShell 一律 pwsh 7**（`pwsh -NoProfile -File <脚本>`）：5.1 按 GBK 解码 UTF-8 脚本，
  中文路径/字符串会乱码。多行或含中文的命令写脚本文件，不要塞进 `-Command`。
- Python 输出中文需 `PYTHONIOENCODING=utf-8`。
- 临时文件放 `~/.codex/tmp/<任务>/`，项目目录只留定稿。
- 生成类任务共用一张 12GB 卡：见 [`../运维类/显存预算与归因纪律.md`](../运维类/显存预算与归因纪律.md)。

## 4. 新经验往哪沉淀

1. **跨项目方法论** → `knowledge/知识库/<分类>/`（本库为权威）；
2. **项目专属规范** → 留在项目仓库，在 `index.json` 登记 `external://` 指针；
3. **详细知识** → 优先迁入中文分类知识库；仅运行时强耦合、搬迁会破坏代码或深层引用的参考暂留 `skills/<技能>/references/` 并登记，判断见[记忆分层](./记忆分层与资料边界.md)；
4. **过程记录/调参日志** → 标 `authority: process`，不得当规范引用；
5. 改完跑 `node knowledge/tools/gen-readme.mjs && node knowledge/tools/check.mjs`。

## 5. GRS / Grsai 平台接入（2026-09-25 实调）

> 历史记录（2026-09-25）：当时为外部文本技能子代理接入 GRS，该文本调用链路已退役；以下平台接入事实供图像、视频等仍在用 GRS 的通道参考。

- 用户曾将评审子代理默认模型 `gpt-5.6-sol` 从 12AI 换到 GRS（Grsai）平台；文本调用器当时加了 `grs` provider 并路由。同日全链路实测：中文 UTF-8 正常、`temperature 0.6` 与
  `max_tokens 65536` 均被接受、`finish_reason=stop`，回复延迟约 6s。
- 端点形态：OpenAI 兼容 `{GRS_BASE_URL}/v1/chat/completions`（BASE_URL 默认
  `https://grsai.dakka.com.cn`，环境变量 `GRS_API_KEY` 可覆盖）；`/v1/models` 实测为 200（34 条、仅 id、无价格），模型按 12AI 同名目录继承档位与参考价，见[子代理模型动态选型](./子代理模型动态选型.md)。2026-09 记录的「无 `/v1/models`、模型表只能本地写死」已过时。
- 密钥：`GRS_API_KEY` 环境变量 > 项目 runtime 配置（须显式设置 `APP_RUNTIME_ENV`；`runtime.env` 回退只在显式设置时生效，代码不再内置默认路径），
  与 image-agent 技能同一来源，未新增密钥存放点。
- 平台同时承载生图（`/v1/api/generate` 异步任务，见 image-agent）；文本 chat 与生图互不影响。
- 排障口径沿用："404 = 未开通该模型，换模型别重试；400 = 参数问题，改参数"。
- curl 命令行直接发中文会因 Windows 控制台 GBK 编码产生乱码请求——测中文请走能按 UTF-8 发送请求的 Node/Python 脚本，不要用 `curl -d '中文'` 判断平台乱码。
