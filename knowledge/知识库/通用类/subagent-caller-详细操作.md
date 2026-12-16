# subagent-caller 详细操作

> 环境归属：private（自有平台，与任职无关）
> **已退役（2026-12-16）**：外部 API 技能子代理（`subagent-caller`）连同 `tools/lib/sub_call.mjs`、`tools/sub_job.mjs` 已整体退役；本文是历史归档，仅作追溯，不再提供可执行入口。现行子代理入口见 [subagent-dispatch](../../../skills/subagent-dispatch/SKILL.md)。

- 资料等级：`implementation`（实现版本资料）。
- 来源：原 `skills/subagent-caller/SKILL.md`（技能已退役删除）。
- 修订记录：分层归档完整保留迁移前原文（含 frontmatter），仅修正指向技能的相对脚本路径。
- 历史资料需按需核实：开头 sol 同时被写成 404 与可用、旧平台介绍、PowerShell 5.1 示例及模型能力均保留原貌，不视为当前事实；执行以当前脚本与最新实测为准，PowerShell 使用 pwsh。
- 原文 references/知识库旧链接暂保留，由主 agent 统一迁移更新。
- **2026-11-11 起模型路由改为动态目录驱动**（12AI 价格表 + GRS 列表，按画像选型）：本文所有具体型号清单（sol / terra / gemini-3.6-flash 等）与静态平台路由均属历史记录，不作当前口径；选型算法与实测见[子代理模型动态选型](./子代理模型动态选型.md)。

## 当前实现摘要（2026-10-16 合并）

执行入口当时以 `skills/subagent-caller/SKILL.md` 和脚本为准（均已退役）。本次吸收仓库跨平台路径、独立凭据来源和读图路由，保留本机默认模型与 GRS 回退。

- 默认严谨任务 `gpt-5.6-sol`，图片未指定模型时 `gemini-3.6-flash`；默认总超时 900 秒、连接 180 秒，环境变量可覆盖。
- `--max-tokens` 在当前本机脚本中已弃用并忽略（改名 `--max-output-tokens`）；输出默认不设上限、由模型自限，输入默认 400k tokens 护栏。预算口径见[子代理模型动态选型](子代理模型动态选型.md)。
- 配置路径使用平台路径拼接；`CODEX_HOME` 指定 Codex 配置目录，默认用户目录下 `.codex`，不改变共享技能池。
- 12AI：环境变量 → Codex 配置目录内的 `subagent-twelveai.key` → 兼容 provider 段 → 已知平台 URL 主机匹配；不从共享技能目录读取旧密钥 JSON。
- GRS：环境变量 → Codex 配置目录内的 `subagent-grs.key` → `APP_RUNTIME_ENV` 指向的项目 runtime 配置 → provider 段及已知平台主机匹配。`runtime.env` 回退只在显式设置 `APP_RUNTIME_ENV` 时生效，代码不再内置默认路径；未设置时不做回退并给出提示。
- 配置可解析不代表账号模型开通；本次验证不产生付费请求。主代理可直接读图时先取一手证据，无法看图时按当前会话工具使用视觉桥，独立审美或细节复审再选子代理。
- 修订原因：团队版本与本机版本各有增量，合并路径与凭据兼容能力，避免恢复历史 terra 默认、旧输出参数及单平台假设。

## 迁移前完整原文（历史归档，不作为当前命令模板）

---
name: subagent-caller
description: 调用外部 AI 子代理（GPT / Gemini / Claude 三系模型）获取第二 AI 视角，辅助任务拆解与规划、代码审查、方案头脑风暴、技术问答、知识补充和图片/截图/图表分析。默认 gpt-5.6-sol 承担严谨任务与评审打分；带 -i 识图时自动选 gemini-3.6-flash（美学与创意判断以 gemini 为准，结构/文字问题以 gpt 为准）；claude-opus-4-8 点名才用。通过 ../../../tools/lib/sub_call.mjs 一行命令完成 HTTP 调用（默认流式，识图自动转非流式）、UTF-8 编码和超时控制。当用户需要独立分析视角、跨模型验证、识图或"再问一个 AI"时使用本技能。
---

# Subagent Caller

> **相关资料库（所有 agent 共用）**
> - 模型可用性实测（**`gpt-5.6-sol` 在当前账号返回 404**、`gpt-5.6-sol` 实测可用）
>   与分工口径：[`../../knowledge/知识库/通用类/Agent工具与技能池.md`](Agent工具与技能池.md)
> - 资料总索引：[`../../knowledge/index.json`](../../index.json)
>
> **排障口径**：`--list-models` 报"密钥已配置"**不代表账号组真的开通**；遇到
> `404 model_not_found` 直接换 `-m` 重试（如 `-m gpt-5.6-sol`），不要当网络问题反复重试。

通过 `../../../tools/lib/sub_call.mjs` 调用 12AI 平台的外部模型（**GPT / Gemini / Claude 三系**，模型选择见下文）作为外部子代理，获得独立分析视角。子代理不了解项目上下文，每次调用都建议提供完整背景。

## 调用命令

脚本绝对路径（任意项目目录下均可直接使用；若技能路径变化，用技能根目录下的
`../../../tools/lib/sub_call.mjs` 定位）：

```powershell
node "$env:USERPROFILE\.agents\tools\lib\sub_call.mjs" -s "角色" -p "提示词" [选项]
```

### PowerShell 调用注意事项

- 路径必须加引号：`node "$env:USERPROFILE\.agents\tools\lib\sub_call.mjs"`
- 提示词含双引号需转义：`-p "他说：\"你好\""`
- 提示词含 `$` 用单引号：`-p '变量是 $var'`（避免 PS 展开）
- 长文本（>100 字）优先用管道或文件，不要拼进命令行：
  `Get-Content -Raw task.txt | node "脚本路径" -s "角色" --stdin` 或 `-f task.txt`
- 提示词来源 `-p` / `-f` / `--stdin` 三选一，不要混用
- 不要用 `&&` 或管道拼接多条命令，先写文件再单独执行
- 图片用 `-i 路径`（可多次），不要手动 base64 内嵌
- 中文内容直接写，不要额外转码

## 参数速查

| 参数 | 说明 | 典型值 |
|------|------|--------|
| `-s` | 系统提示词（角色+领域知识） | `"你是资深{领域}专家"` |
| `-p` | 内联提示词 | 短提示词用这个 |
| `-f` | 从文件读取提示词 | 长提示词建议用文件 |
| `--stdin` | 从标准输入读取提示词 | `Get-Content -Raw task.txt \| node ... --stdin` |
| `-i` | 图片路径（可多次） | 自动 base64 编码 |
| `-m` | 模型 | 见下方模型选择；不传时自动选 |
| `-t` | 温度 0~2 | 审查 0.3 / 通用 0.5~0.7 / 创意 0.8~0.9 |
| `--max-tokens` | 最大输出 | **旧名，已弃用**：改用 `--max-output-tokens`；不传则输出不设上限、由模型自限。需要短输出时在提示词里写明字数（如"回答不超过 300 字"）|
| `--stream` | 显式流式 | 已经是默认，保留兼容 |
| `--no-stream` | 强制非流式 | 需要完整响应再处理时用；识图会自动走非流式 |
| `--json` | JSON 结构化输出 | 程序解析时用，含 usage、finishReason 与耗时 |
| `-q` | 静默（只输出内容） | 配合 `-o` 保存时使用 |
| `-o` | 保存到文件 | `-o result.txt` |
| `--list-models` | 列出可用模型 | 查看当前模型表 |

## 模型选择

智囊模型只保留 GPT / Gemini / Claude 三系：

| 模型 | 定位 | 使用场景 |
|------|------|---------|
| `gpt-5.6-sol`（默认） | GPT 旗舰，贵；严肃稳重、不易出错。**走 GRS 平台（2026-09-25 起）** | 普通问答、技术问题、代码审查、任务拆解等严谨任务优先 |
| `gpt-5.6-luna` | 最便宜 | 批量轻量调用、预算敏感（**该模型不接受 temperature，脚本已按模型配置省略**） |
| `gpt-5.6-terra` | ⚠️ **当前账号未开通（HTTP 404 model_not_found）** | 2026-09-19 实测不可用，不要指定；默认已改为 sol，未指定时脚本会自动回退 |
| `gemini-3.6-flash` | 识图强、创意美学强、活泼发散 | 只做**识图 + 美学/创意建议**（识图描述、风格建议、头脑风暴）；带 `-i` 且未指定 `-m` 时自动使用（禁用 lite） |
| `gemini-3.5-flash-lite` | 轻量快速提取 | 仅供快速信息提取（表格/价格等）；审美/评审类识图默认不使用 |
| `claude-opus-4-8` | 最贵（与 gpt-sol 同档） | 明确要求用 Claude 才用；审美与中文创作顶尖 |

**可用性分工（2026-09-19 逐模型实调）**：GPT 系 `sol` ✅ / `luna` ✅（省略 temperature 后）/
`terra` ❌ 未开通；Gemini 系 `3.6-flash` ✅ / `3.5-flash-lite` ✅；`claude-opus-4-8` ✅。
**区别对待两类报错**：404 = 账号组没开通该模型（换模型，别重试）；400 = 参数被该模型拒绝（客户端问题，改参数即可）。
完整实调记录与代码修正见资料库 [`../../knowledge/知识库/通用类/Agent工具与技能池.md`](Agent工具与技能池.md)。

选型速记（2026-08-09 用户分工）：**细节评审/打分默认 `gpt-5.6-sol`**（严格、逐项、给分数、
结构/文字/技术准确性以 gpt 为准）；Gemini（`gemini-3.6-flash`，禁用 lite）负责
**识图 + 美学/创意建议**——**美学、主观风格、气质契合度等主观判断以 Gemini 为准**，
gpt 的审美结论仅作参考（gpt 擅长细节但美学主观判断稳定性一般）；
两模型结论冲突时：结构/文字问题听 gpt，美学取舍听 gemini，用户拍板最优先。
点名 Claude 或需要顶尖审美创作才用 `claude-opus-4-8`（最贵）。

完整模型表与各模型默认参数以 `--list-models` 输出为准（避免文档与代码不一致）。

`*-image` 后缀的模型是生图模型，不能用于识图。

**输出与输入（2026-08-10 用户确认）**：输出不做任何编码限制，始终按模型最大输出能力发送（各模型 ≥30000，
见 `--list-models`）；要省 token 就在提示词里控制字数（如"回答不超过 300 字"），不要依赖输出上限参数。
输入也不做截断控制——输入由模型上下文窗口自然约束，超长输入请手动拆分文件。

## 提示词黄金法则

子代理完全不知道项目上下文，每次调用建议提供：项目背景、当前状态、技术栈、具体任务、约束条件、期望输出格式。模板：

```text
## 项目背景
[项目是什么，整体目标]
## 当前状态
[已有什么基础，卡在哪里]
## 技术栈
[语言/框架/版本]
## 具体任务
[需要子代理做什么]
## 约束条件（可选）
[不能改动的限制]
## 期望输出
[格式、详细程度、维度]
```

## 调用模式

### 任务拆解（低温度）

```powershell
node "$env:USERPROFILE\.agents\tools\lib\sub_call.mjs" -s "你是资深{领域}架构师" -f task.txt -t 0.3
```

### 代码审查（低温度）

```powershell
node "$env:USERPROFILE\.agents\tools\lib\sub_call.mjs" -s "你是资深代码审查专家。从正确性、安全性、性能、可维护性审查。" -f review.txt -t 0.3
```

### 头脑风暴（高温度）

```powershell
node "$env:USERPROFILE\.agents\tools\lib\sub_call.mjs" -s "你是有创意的技术顾问" -p "问题描述..." -t 0.9
```

### 图片分析（识图默认 gemini-3.6-flash；细节评审建议显式 -m gpt-5.6-sol）

```powershell
node "$env:USERPROFILE\.agents\tools\lib\sub_call.mjs" -s "你是{领域}专家" -p "分析这张图片" -i image.png
```

### 静默保存（不污染输出）

```powershell
node "$env:USERPROFILE\.agents\tools\lib\sub_call.mjs" -q -s "你是翻译" -p "把以下翻译成英文：xxx" -o translated.txt
```

### 管道输入（长提示词不用写临时文件）

```powershell
Get-Content -Raw task.txt | node "$env:USERPROFILE\.agents\tools\lib\sub_call.mjs" -s "你是资深架构师" --stdin -t 0.3
```

### 结构化输出（程序解析，含 token 用量）

```powershell
node "$env:USERPROFILE\.agents\tools\lib\sub_call.mjs" --json -s "你是翻译" -p "翻译成英文：你好"
# stdout 为 JSON: {content, model, temperature, maxTokens, stream, usage, finishReason, elapsedMs, output}
# finishReason 为 "length" 时表示已达模型最大输出上限，应拆分任务
```

## 结果处理

- stdout 直接输出回复内容（纯文本、中文无乱码）
- `--json` 模式下 stdout 只有 JSON，`usage` 含 prompt/completion/total token 消耗
- 非 `--json` 模式下，输出被 `length` 截断时 stderr 会给出警告；正常不会发生，若发生说明已到模型输出上限，应拆分任务
- 阅读并理解子代理输出，不要直接搬运到最终答案；标注哪些观点来自子代理
- 回复为空或超时：切换模型重试

## 常见问题

- 退出码 1：提示词为空、图片不存在、未知模型、未配置密钥、请求超时或子代理返回空内容。
- 请求超时：默认总超时 180s（`TWELVEAI_TIMEOUT_SEC` 可调），连接超时 30s（`TWELVEAI_CONNECT_TIMEOUT_SEC`）。
- 输出截断：默认输出=模型最大能力（≥30000，见 `--list-models`），正常不会截断；若仍出现 `finish_reason=length`，说明已到该模型单次输出上限，应拆分任务。输出长度控制请走提示词（写明字数），脚本不做编码限制。
  原因与依据：12AI 官方文档（doc.12ai.org/docs/api/chat-completions）已把 `max_tokens` 标为不推荐，
  新请求优先使用 `max_completion_tokens`（包含可见输出与推理 token）——脚本已按此修复
  （12AI 平台发 `max_completion_tokens`，其他平台发 `max_tokens`）。
  带深度推理的模型（gpt-5.6-sol/terra 等）若用旧字段可能把推理 token 算进可见输出上限，导致莫名截断。
   **注意：上下文窗口 ≠ 单次输出上限**。模型上下文（gpt-5.6 系数百 K、gemini-3.6-flash 原生 1M）是
   输入+输出总预算；单次回复能被生成多长由输出上限（max_completion_tokens）决定，gemini-3.6-flash 官方
   最大输出 65,536，其余模型按 64K 高上限配置，均 ≥30000。所以上下文再大，一次回复依然可能触顶截断，
   但正常任务远不会触顶；真触顶就拆分任务，不要调输出参数。
- 识图输出不稳定：12AI 的 gemini 图片流式响应偶发截断（平台端），脚本对识图强制非流式以规避；如遇截断，确认走的是识图路径（带 `-i`）后重试或换模型。
- 未找到密钥：设置 `TWELVEAI_API_KEY`，或确认 config.toml 中 twelveai 配置存在（脚本会优先检查 `CODEX_HOME`）。
- 长输出中断：已生成的部分内容会保留并提示，配合 `-o` 会自动落盘，不会白丢。
- 图片路径含中文：优先复制到纯 ASCII 路径再传给 `-i`（如 `%TEMP%`）。

## 评审图尺寸规范（硬性要求）

评审/识图默认用**原图**，不要为了传输方便先压缩；仅当原图超过 5MB 时才允许缩放，且：

- 输出文件尽量保持 **≥1.5MB**，避免低于 1MB 的糊图；
- 长边尽量保持 **≥1536px**，避免压到 1024px 级别的糊图；
- 压缩统一用高画质 JPEG（q95），且只降尺寸不降采样质量。

准备评审副本统一走脚本（自动判断：≤5MB 原样复制，>5MB 高质量缩放并校验下限）：

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.agents\skills\subagent-caller\scripts\prep_review_image.ps1" `
  -InputPath "原图.png" -OutputPath "评审副本.jpg"
```

脚本输出 `PASS`（原样）/ `OK`（合格缩放）/ `LOW`（低于下限，需重做）。
图片路径含中文时，把准备好的评审副本放到纯 ASCII 路径再传给 `-i`。

## 评审波动校验（2026-08-09 实测补充）

AI 评审（gpt-5.6-sol 打分 / gemini-3.6-flash 识图）可能对同一资产给出不稳定结论：
- 四道封印纹样 10+ 轮迭代，同一版 gpt 打分先 9.2 后 7.9，往返横跳；
- 破煞按"标准楷体"被批太正，用户指出演出特效字应有艺术感，用户拍板即定稿。

**规则**：
1. 同一资产连续两轮评审分数波动 >1.5 分，视为评审噪声，**停止继续套评审**，
   把当前最优出图交给用户拍板。
2. 风格/审美类结论（"像不像 XX""有没有冲击力"）以用户判断为准，评审仅作参考；
   结构性结论（文字是否准确、是否纯平面、有无伪字）可继续依赖评审。
3. 连续多轮不升（8.5 分上下）时同样停止 AI 迭代，交用户决策，不要无限追分。

## 临时文件卫生（防堆积）

- 评审副本、临时提示词、裁剪参考、`-o` 输出统一落 `$CODEX_HOME/tmp/<任务>/`
  （如 `<USER_HOME>\.agents\tmp\art_tmp`），**项目目录只保留定稿**。
- 本脚本不会自动清理；堆积时显式运行（默认 dry-run 只报不删）：

```powershell
# 预览超过 7 天未动的临时文件
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.agents\skills\subagent-caller\scripts\cleanup_tmp.ps1" -Days 7
# 确认后真正删除（默认只允许清理 $env:USERPROFILE\.codex\tmp，防误删）
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.agents\skills\subagent-caller\scripts\cleanup_tmp.ps1" -Days 7 -Apply
```

## 图片/截图查看（主模型看图兜底，建议使用）

当 Codex 主模型不支持图片输入（例如 `view_image` 不可用或报错）而任务需要查看
图片/截图时，**建议**用本技能让子代理识图，不要跳过：

```powershell
node "$env:USERPROFILE\.agents\tools\lib\sub_call.mjs" -q `
  -s "你是{领域}专家，仔细看图并准确描述/提取内容" `
  -p "具体问题（如：逐条提取这张截图中所有模型的价格）" `
  -i "图片路径.png" -o "result.txt"
```

注意事项：
- **细节评审/打分**（构图、设定合规、逐项过否）用 `-m gpt-5.6-sol`；Gemini 只用于识图描述与美学/创意建议，两者可交叉验证。
- 整页长截图（全高截图）容易漏读下半部分，建议在提示词里要求"完整、逐条、不要遗漏"；
  必要时让子代理先说明它看到了多少内容，再分块截图重试。
- 截图优先复制到纯 ASCII 路径（如 `%TEMP%`）再传给 `-i`，避免中文路径问题。
- 表格/价格类内容，主代理应同时用页面 innerText/DOM 文本交叉核对，不要只信视觉提取。

## 三平台与密钥（2026-09-25 更新）

- 平台 1：12AI —— gpt-5.6-luna / gemini-3.6-flash / gemini-3.5-flash-lite / gpt-5.6-terra（未开通）
  密钥：`TWELVEAI_API_KEY` 环境变量 > config.toml `[model_providers.twelveai] experimental_bearer_token`
  该平台同时提供**生图**（`nano-banana-pro-stable`，见 image-agent）与**视频生成**
  （`MiniMax-H3`、`seedance-2.0` 等，走 `/v1/task/submit`，见 video-gen-agent 的
  `../../../skills/video-gen-agent/scripts/ai12_video_call.mjs`）；三条线共用同一个 `AI12_API_KEY`，只是视频侧读的是
  项目 runtime 配置（`APP_RUNTIME_ENV` 指向文件，须显式设置）的 `AI12_API_KEY` 字段（2026-10-15 起）。

- 平台 3：GRS / Grsai —— **gpt-5.6-sol（评审/严谨任务默认模型，2026-09-25 起路由到此）**
  密钥：`GRS_API_KEY` 环境变量 > 项目 runtime 配置的 `GRS_API_KEY`（须显式设置 `APP_RUNTIME_ENV`，代码不再内置默认路径）
  端点：`{GRS_BASE_URL:-https://grsai.dakka.com.cn}/v1/chat/completions`（OpenAI 兼容；`temperature`/`max_tokens` 实测均接受；
  **无 `/v1/models` 端点**，`--list-models` 的密钥状态检查仍可用，模型可用性只能实测）。
  生图走同一平台的 `/v1/api/generate` 异步任务接口（见 image-agent 技能），两者互不影响。
- 路由：`CONFIG.models` 每个模型标 `provider`。当前 gpt-5.6-sol → grs，其余 → 12AI；
  平台切换只需改 `../../../tools/lib/sub_call.mjs` 里对应模型的 `provider` 字段。
- 稳定性：网络层错误与 5xx 自动重试（最多 3 次，递增退避）；默认流式，避免等全量响应触发连接超时（连接超时只覆盖到响应头返回）。
  只有带 `-i` 的识图请求会自动转非流式；长思考模型（如 gemini-4-neon 跑审查）非流式极易在 180s 连接超时上失败。
## 写作子代理（待选型）

写作子代理模型尚未选定。选型确定后，再把选中的模型加入
`../../../tools/lib/sub_call.mjs` 的 `CONFIG.models` 白名单并在此补充调用说明与价格。

密钥解析顺序：`TWELVEAI_API_KEY` 环境变量 > config.toml 的
`[model_providers.twelveai] experimental_bearer_token`（路径遵循 `CODEX_HOME`，
默认 `~/.codex/config.toml`）。脚本不再内置任何密钥，两者都未配置时
直接报错退出，避免明文凭证残留在脚本里。
