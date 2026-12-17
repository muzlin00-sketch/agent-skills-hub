# video-gen-agent 详细操作

> 环境依赖：company（公司内网/开发主机，离职或换环境即失效；本机（当前这台机器）上不依赖此项也能运行）

本文是 [video-gen-agent 技能](../../../skills/video-gen-agent/SKILL.md) 的实现版本资料：调用方式、通道协议、实测耗时、多镜头 PV 策略、动作迁移与长片拼接、本机部署与排障。

- 能力与规格（型号矩阵、分辨率档、时长区间、参考素材上限）统一登记在[视频模型能力目录](视频模型能力目录.md)，本文不重复。
- 当期在售型号、账号组开通状态与成本以 `upstream-model-pricing` 或各通道脚本的实时目录 / `--status` 为准；本文记录的实测耗时与开通情况仅代表当时样本。
- 脚本路径相对本技能目录；`tools/` 等项目路径相对对应项目，不属于本技能脚本目录。

> **相关资料库（所有 agent 共用）**
> - 视频生成领域地图（模式/参数/提示词/放大/质检 的路由）：
>   [`../../knowledge/知识库/内容制作类/视频生成领域地图.md`](视频生成领域地图.md)
> - 显存预算与归因纪律（生成前用实测命令看清占用构成，别靠猜）：
>   [`../../knowledge/知识库/运维类/显存预算与归因纪律.md`](../运维类/显存预算与归因纪律.md)
> - 资料总索引：[`../../knowledge/index.json`](../../index.json)

## 定位

本技能是"视频生成子代理"：凡是与视频生成相关的任务都由它接手。**默认走云端；本机是例外不是备胎**，成片都归档到本机视频归档目录（`~/.agents/config/local.json` 的 `outputs.video`）。

选路顺序是「先定模式与硬需求 → 再查当期有没有满足它的型号 → 最后按顺位兜底」：按任务形态定模式（T2VA / I2VA / FL2VA / Ref2VA）与硬需求（单段时长、首尾帧、参考素材类型、分辨率档），到[视频模型能力目录](视频模型能力目录.md)看哪些型号原生支持该能力，再用 `upstream-model-pricing` 或脚本实时目录 / `--status` 确认当期在售与开通。通道顺位与选路原则见[视频生成领域地图](视频生成领域地图.md)。

| 顺位 | 通道 | 入口 | 职责与适用场景 |
|---|---|---|---|
| 1 | **GRS 云端** | [scripts/grs_h3_call.mjs](../../../skills/video-gen-agent/scripts/grs_h3_call.mjs) | 默认首选：免本机 GPU、自带音轨、有实测耗时基线。只收图/音频参考，没有参考视频 |
| 2 | **12AI 云端** | [scripts/ai12_video_call.mjs](../../../skills/video-gen-agent/scripts/ai12_video_call.mjs) | GRS 抽风/限流，或需要 GRS 没有的型号与档位（参考视频、多素材组合、更长单段）时的第二顺位 |
| 3 | **可选远程加速节点**（地址见本机配置键 `endpoints.compute2.url`，不写进共享文档） | 见"可选远程加速节点" | **转深度/法线/灯光默认在本机完成**；远程预处理接口是**可选加速，只有用户显式要求时才用**。它的 `lightx2v_r2v` 生成能力同属可选，需本次授权覆盖 |
| 4 | **本机 MiniMax H3**（ComfyUI + cu130，权重 NVMe） | [scripts/h3_call.mjs](../../../skills/video-gen-agent/scripts/h3_call.mjs) | **例外通道**：云端无可用档位、需自定义工作流（FL2VA/R2V）、需 FlashVSR 放大、或大批量抽卡省成本。用前说明理由与代价 |

各通道能出什么规格的型号、什么分辨率与时长，查[视频模型能力目录](视频模型能力目录.md)；不要在本文或技能正文里维护第二份型号表。

云端优先的代价与边界：按次计费、采样细节（步数/shift）不可调、prompt 长度有硬上限（GRS 10000 / 12AI 5000 字符）。**要求精细可控、要放大超分、或要自定义工作流时才下移本机**；下移不是因为"云端慢一点"或"习惯了"。本机 12GB 卡跑长段易 OOM（实测 15 秒双视频参考 OOM），这本身也是不应默认本机的理由。

### 云端任务的中断与续查（两个云端脚本都支持）

云端任务是**服务端异步执行**的，本地进程被杀/超时/关机都**不会**取消它，也不会白花钱。两个脚本都在提交成功后立刻把 `taskId` 落盘，并支持续查：

- 提交后立即写出 `<outDir>/<requestId>.pending.json`（含 `taskId` 与一行 `resume` 命令）；完成时自动删除，并写出 `<requestId>.json` 完整结果。
- 续查：`node <脚本> --query <taskId>` —— 接着轮询并下载，**不重新提交**。
- **铁律：本地中断 ≠ 任务失败，不要为了"重试"重新提交**（会重复计费）。先看本机视频归档目录（`outputs.video`）下的 `.pending.json`，或从终端日志里取 `taskId` 续查。
- 12AI 实测印证：本轮本地轮询被中断，续查时任务其实**早已完成**（19.8 分钟里绝大部分时间本地都没在等）。

| 任务 | 处理方式 |
|---|---|
| 图片 → 视频 | I2VA（首帧图 + 官方提示词结构） |
| 文字 → 视频 | T2VA |
| 首尾帧 → 视频 | FL2VA |
| 多参考（身份/风格/运动/声音） | Ref2VA：云端优先（GRS 只收图/音频，要参考视频走 12AI）；本机 Ref2VA 需另下 ref2va 权重（当前未装） |
| 视频放大/超分 | FlashVSR 2×（124 帧约 56s，音频透传）——**只能走本机** |
| 出片质检 | 抽帧 + 识图子代理检查文字/手部/结构/肢体 |
| 画质或动作不满意 | 换 seed 重抽，或调 shift/步数后重抽（后者仅本机可调） |
| 云端全部不可用/要自定义工作流 | 本机 [scripts/h3_call.mjs](../../../skills/video-gen-agent/scripts/h3_call.mjs)（416×544·90 帧 60-71s；512×896·124 帧约 4.5 分钟；占满 12GB 卡） |

## 快速决策

| 需求 | 模式 | 通道与型号 | 参数档 |
|---|---|---|---|
| 文字 → 视频 | T2VA | 云端优先：按需查能力目录选当期在售型号（GRS → 12AI） | 本机默认采样见右列；云端按平台参数 |
| 图片 → 视频（首帧） | I2VA | 同上（`-i` 传首帧） | 同上 |
| 首尾帧 → 视频 | FL2VA | 先查能力目录里原生支持首尾帧的型号，再核实当期通道是否开通；不可用则走本机（需自定义 FL2VA 工作流）或分段 | 本机 res_multistep 20 步 |
| 参考链（云端） | T2VA/I2VA + 参考 | 按参考素材类型选通道：只要图/音频可走 GRS，要参考视频走 12AI | 平台默认采样 |
| 参考链（本机） | Ref2VA | 需另下 ref2va 权重 | res_multistep + beta 调度器 |
| 长片（长单段） | — | 先查能力目录里支持长单段的型号，再核实当期通道开通；不可用就只能分段生成再拼接 | — |
| 要精细可控 / 放大 / 自定义工作流 | 本机 | fl2va pruned int8 | res_multistep 20 步 或 turbo 6-8 步 |
| 视频放大 | FlashVSR | 超分模型（仅本机） | 2×，音频透传 |

## 工作流

1. 明确任务类型（上表）与时长、画幅、风格；无媒体 = T2VA，图片 = I2VA，首尾帧 = FL2VA。
2. 选通道：**默认云端**，先按任务能力需求到能力目录找支持的型号、再核实当期通道是否在售，按 GRS → 12AI 顺序选路；只有云端无可用档位、要自定义工作流/放大/精细控制、或批量控成本时才下移本机，并说明理由。
3. 写提示词：读 [视频提示词模板.md](视频提示词模板.md)。先按镜头/段落写清主体、动作、运镜、节奏与约束，再按通道格式落位（首行对齐指令 + 三核心字段是 H3 通道要求，不是写作句式；模板只作信息清单）。
4. 选参数：读 [视频生成参数.md](视频生成参数.md)。云端分辨率/时长按平台参数，本机默认 480p 抽卡 / 768p 精选，20 步为质量基线。
5. 出片：GRS → [scripts/grs_h3_call.mjs](../../../skills/video-gen-agent/scripts/grs_h3_call.mjs)（默认）；12AI → [scripts/ai12_video_call.mjs](../../../skills/video-gen-agent/scripts/ai12_video_call.mjs)（GRS 不可用或需要其独占型号）；本机 → [scripts/h3_call.mjs](../../../skills/video-gen-agent/scripts/h3_call.mjs)（例外）。完成后视频归档到本机视频归档目录（`outputs.video`，见 `~/.agents/config/local.json`）。
6. 质检：抽帧 + 识图子代理（subagent-caller）检查文字、手部、结构、肢体比例；不满意换 seed 重抽（本机还可调 shift/步数）。
7. 需要更高分辨率时用 FlashVSR 放大（本机 ComfyUI 内另建放大工作流，音频透传）。

### 多镜头 PV 长段策略（实测经验）

- 多镜头项目先按任务能力需求与[视频生成领域地图](视频生成领域地图.md)的通道顺位定下通道与型号（型号能不能出长单段查[视频模型能力目录](视频模型能力目录.md)，当期是否在售查 `upstream-model-pricing` 或 12AI 的 `--status`），再优先按该模型允许的**较长完整单段**生成，段数越少、拼接断层越少。只有需要验证单个动作或排查镜头时才缩短。
- 每个长段应先由 GPT/导演设计完整的节奏单元（例如 8 小节），段内包含起势、变化、落点和下一段衔接状态；不要把一个连续动作拆成多个 2–5 秒请求再硬拼。
- 连续性锚点写进每段提示词：角色外观、画幅、主色、镜头中心、图形母题、起始状态和结束状态。下一段开头要明确承接上一段的末态；同一角色参考图保持顺序不变。
- 动画归属按用户需求确定。用户要求 H3 平面 AE PV 时，色面、遮罩、切片、剪影、图形转场与角色动画都写入 H3 描述；后期处理选段、音乐、必要文字修正及轻量剪辑，不用程序图形代替主体动画。精确文字或复杂 UI 可由后期完成，但不是所有 PV 的默认动画方案。
- Ref2VA 使用六字段，尤其保留 `detailed_description` 和 `<Audio 1>` 职责。场景图作身份参考时明确提取哪个人物、舍弃房间和其他人物；不要将身份图当作首帧。平面 PV 先用一个15秒完整段验风格，确认平面空间、图形节奏和单人/物件镜头后再批量生成。双主角不等于每镜同框。
- 实测教训：角色同框与音乐参考不构成 PV 风格证据；比较抽帧不能证明音频参考改善卡点，需完整运动与音频时间对照。
- 长段完成后先抽帧和检查段首/段尾，再做拼接。段落数量增加时优先把每段维持在所选模型允许的长单段，而不是增加碎片数量；最终卡点和音乐统一在后期时间轴完成。
- 当最终 BGM 已确定且段内动作需要跟随节奏时，应先按视频段落切出对应的等长音乐片段（优先从检测出的拍点或小节边界开始），再把对应片段通过所选通道脚本的 `-a`（GRS [scripts/grs_h3_call.mjs](../../../skills/video-gen-agent/scripts/grs_h3_call.mjs) / 12AI [scripts/ai12_video_call.mjs](../../../skills/video-gen-agent/scripts/ai12_video_call.mjs) 都支持）传给该段请求；不要把整首长音乐重复作为每段参考。这样模型能获得该段的真实起势、重音和收束。音频参考不等于逐帧锁拍，最终成片仍应使用按同样顺序拼回的原始 BGM，模型自带音轨默认静音。
- 多角色连续性：双主角 PV 优先固定参考图顺序（例如 `<Picture 1>` 主角色、`<Picture 2>` 对手/关系角色），每段重复完整身份锚点；不要在下一段交换图片顺序。音频参考与图片参考一起使用时，仍以画面关系和身份稳定为验收优先级。


## 快速调用（本机 ComfyUI，兜底通道）

> 云端两条通道都不通、要自定义工作流/放大、或要省计费成本时用这里。云端调用见下文"云端 GRS 通道 / 云端 12AI 通道"。

```powershell
node "$env:USERPROFILE\.agents\skills\video-gen-agent\scripts\h3_call.mjs" --status
node "$env:USERPROFILE\.agents\skills\video-gen-agent\scripts\h3_call.mjs" -i "图片.png" --prompt-file "提示词.txt" -W 480 -H 608 -L 124 -s 20 --seed 123 --prefix video/出片
node "$env:USERPROFILE\.agents\skills\video-gen-agent\scripts\h3_call.mjs" -i "图片.png" -p "提示词" --mem-chunks 4   # 长/大序列降显存（默认关）
```

- 长提示词写进 UTF-8 txt 用 `--prompt-file`；图片传绝对路径会自动复制进 input 目录。
- 默认配置：416×544 / 90 帧 / 20 步 / res_multistep / simple / INT8 主模型 + int8_convrot VAE（本机实测基线）。
- `--mem-chunks N`：只在 N>1 时在模型后插入 sol-attn 的 `MiniMaxH3ChunkFeedForward`（无 Triton 依赖），对长/大序列（如 768p·362帧）降低 DiT 阶段峰值显存来减轻 offload；代价是采样略慢（实测 ~4.8s/步 vs 3.5s/步），小分辨率默认关。
- 输出：完成后自动复制视频到本机视频归档目录（`~/.agents/config/local.json` 的 `outputs.video`；可用 `--out-dir` 改），终端打印最终路径；`--json` 输出结构化结果；`-f 工作流.json` 可提交完全自定义工作流（FL2VA/R2V）。
- 服务未启动时先跑 ComfyUI 启动脚本（`~/.agents/config/local.json` 的 `tools.comfyui.launcher`，默认参数即可）。
- 手动 WebUI（可选）：H3 Studio 已装在本机应用目录（与 ComfyUI 同级）的 `minimax-h3-webui`（venv 在 `.venv`，gradio 4.44.1）。先启动 ComfyUI，再跑同目录的 `start_h3studio.bat`（会把同目录 `ffmpeg\bin` 加进 PATH），界面前往 `http://127.0.0.1:7860`；支持文生/图生/参考生视频、任务队列、末帧链式续接与拼接、JSON 整段导入。ffmpeg 已装（gyan 7.1，concat/拼接可用）。
- **参考生视频（R2V）需 ref2va 权重**：跑本机应用目录（与 ComfyUI 同级）的 `download_ref2va_idm.cmd` 让 IDM 下载约 20GB 的 `minimax_h3_ref2va_pruned_int8_convrot.safetensors` 到本机权重目录的 `diffusion_models`（点开始下载后，完成后在 H3 Studio 的 Advanced→Model files 选它即可）。

## 云端 GRS 通道（第一顺位）

> 平台网页入口（官网、控制台、文档在哪）见 [12AI 与 GRS 平台入口](12AI与GRS平台入口.md)；下面给的是脚本发请求用的 API 基址，两者不要混用。

平台接口：`POST {GRS_BASE_URL}/v1/api/generate`（`replyType: async`）→ `GET /v1/api/result?id=<taskId>`。文档：[生成接口](https://qmy27nhsd9.apifox.cn/514679297e0)、[结果查询](https://qmy27nhsd9.apifox.cn/452409577e0)。密钥复用 `GRS_API_KEY`（环境变量优先，其次平台 `config/runtime.env`），与 image-agent 同一套凭据，脚本不落地密钥。

```powershell
node "$env:USERPROFILE\.agents\skills\video-gen-agent\scripts\grs_h3_call.mjs" -L 5 -z 480p -r portrait -p "一只猫打了个哈欠"
node "$env:USERPROFILE\.agents\skills\video-gen-agent\scripts\grs_h3_call.mjs" -L 10 -z 768p -f "提示词.txt" -i "首帧.png" --json
node "$env:USERPROFILE\.agents\skills\video-gen-agent\scripts\grs_h3_call.mjs" --query <taskId>   # 续查（本地中断后用）
```

- 参数：`-r portrait|landscape`、`-z 480p|768p|1080p`、`-L 1~15`（1080p ≤10）、`-s` 种子、`-i` 参考图（≤9）、`-a` 参考音频（≤3）；本地图片/音频自动转 base64，URL 原样透传。768p landscape 实际尺寸 1344×768（与本机 H3 的 768p 同规格），480p portrait 为 480×864。
- **prompt 硬限制 10000 字符（文档没写，实测 2026-09-27）**：≥10000 直接 `failed: prompt must be less than 10000 characters`。六段式 Ref2VA 提示词（含双角色设定描述）很容易顶到 10K，提交前先数长度，留 ≥5% 余量；去重手法：`retention_analysis` 里重复列过的角色细节改为引用 subject_definitions、风格锚定只在一处写全、删格式元数据（10146→9393 字符无约束损失）。
- **实测速度（2026-09，国内节点 `grsai.dakka.com.cn`，480p portrait，T2VA 纯文生）**：1 秒任务端到端 41.9s（成片 39 帧 / 1.625s）；5 秒任务 102.6s（成片 124 帧 / 5.167s）。拟合约 **27s 固定开销 + 15s/请求秒**，短任务几乎全是固定开销。**768p·15s·双参考图 Ref2VA 实测 18.9 分钟**（1136s，75.6s/视频秒）——重档位比拟合值慢得多，批量前先按 20 分钟/段排期。
- **时长向上吸附到 17k+5 帧网格**（与本机同一网格）：1s→39 帧、5s→124 帧、15s→362 帧（实测确认）。两条数据拟合 `帧 = 17⌈(24d−5)/17⌉ + 5` 都吻合，但样本仅两条、属待验证口径。所以云端"最短片"就是 39 帧 ≈1.625s，不存在真正的 1 秒片。
- **进度条不可信**：平台 `progress` 前段是定时器式推进（两次不同时长任务的 10%→15% 时间点完全一致），且**末段会长时间卡住再跳 100%**（768p·15s 实测在 78% 卡了 12 分钟才完成）。用耗时拟合估时，不要拿 progress 算 ETA。
- 成片规格：H.264 + AAC（32kHz 立体声，自带音轨），480p portrait 为 480×864 约 2.2-2.5 Mbps；768p landscape 1344×768 约 10.5 Mbps。
- **`images` 语义实测 = 全能参考（Ref2VA）**：传两张三视图人设 + 六段式提示词，出片是"单角色在图形场中"，没有复刻设定稿版式、没有首尾帧插值；`<Picture 1>`/`<Picture 2>` 标签与 images 顺序对应。文字渲染超预期：短英文词（"PULSE"/"LINK"/"SIGNAL"）能渲染正确，但会出现叠字伪字；长句/中文仍不要上。

## 云端 12AI 通道（第二顺位）

同一平台也提供生图（见 image-agent 的 `nano-banana-pro-stable`）与外部子代理（见 subagent-caller），三者共用 `AI12_API_KEY`。

平台接口（**统一异步任务格式**，与 GRS 的两段式不同）：`POST {AI12_BASE_URL}/v1/task/submit`（body `{ model, input: {...} }`）→ `GET /v1/task/{id}` → 从 `outputs` 取视频 URL。文档：[异步视频任务](https://doc.12ai.org/docs/api/async-video)。默认 Base URL `https://cdn.12ai.org`，CDN 不稳时脚本 `--direct` 切直连 `https://api.12ai.org`。密钥复用 `AI12_API_KEY`（环境变量优先，其次平台 `config/runtime.env`），脚本不落地密钥。

```powershell
node "$env:USERPROFILE\.agents\skills\video-gen-agent\scripts\ai12_video_call.mjs" --list-models
node "$env:USERPROFILE\.agents\skills\video-gen-agent\scripts\ai12_video_call.mjs" -m MiniMax-H3 -L 5 -z 768P -r 16:9 -p "一只猫打了个哈欠"
node "$env:USERPROFILE\.agents\skills\video-gen-agent\scripts\ai12_video_call.mjs" -m MiniMax-H3 -L 10 -z 2K -f "提示词.txt" -i "首帧.png" -a "bgm.mp3" --json
node "$env:USERPROFILE\.agents\skills\video-gen-agent\scripts\ai12_video_call.mjs" -m MiniMax-H3 -L 10 -i "首帧.png" -p "..." --dry-run   # 只回显 payload，不消耗额度
node "$env:USERPROFILE\.agents\skills\video-gen-agent\scripts\ai12_video_call.mjs" --query <taskId>   # 续查（本地中断后用）
```

- **型号能力不在此维护**：型号原生能力与规格查[视频模型能力目录](视频模型能力目录.md)；当期在售型号与价格查 `upstream-model-pricing`；**账号组接口探测**上 12AI 跑脚本 `--status`（联网反映 `/v1/models` 收录情况），GRS 脚本没有 `--status`，其 `--list-models` 仅回显静态配置、不作为开通依据（**文档列出 ≠ 账号组开通**）。
- 12AI 的 `--list-models` 与 `--status` 口径不同：前者只回显脚本内置表，后者才联网核实当期收录；`--status` 会联网，授权范围允许时批量前跑一次。
- 脚本会在提交前按内置表做本地拦截：缺首帧、时长不在该模型允许的取值、参数越界等直接本地报错，不必等平台返回 503。内置表可能滞后于平台，遇到本地拦截与实时目录冲突时以 `--status` 结果为准。
- **同型号跨通道同底座**：同一型号在 12AI 与 GRS 上的输出尺寸与帧网格一致，差别在各自暴露的档位与参考素材形态（12AI 收参考视频，GRS 只收 images/audios）。要参考视频或要更高分辨率档时，先确认 12AI 侧该型号当期开通。
- **prompt 硬上限 5000 字符**（文档写明，与 GRS 的 10000 不同，别混用）：脚本在提交前本地拦截超限。参考素材支持公网 URL、data URI、纯 base64，**不支持本地路径**；脚本会把本地文件自动转 data URI，但长片/多参考时 base64 体积大，优先用 URL 更稳。
- 状态口径：`queued` → `processing`/`in_progress` → `completed`/`failed`，**业务判断只看 `status`**（`phase` 只是阶段展示：`materializing_references`/`uploading_references`/`submitting_generation`/`generating`）。官方建议 5 秒轮询；脚本默认 5s 起、1.4× 退避。**status 不保证单调**：实测出现过 `in_progress` 后又回到 `queued`（疑似上游重排队），不要把它当失败；只有 `failed` 才是失败。
- **实测耗时（2026-10-16，国内节点 `cdn.12ai.org`，T2VA 纯文生，`MiniMax-H3` 768P 16:9 4s）**：提交到完成 **1189s ≈ 19.8 分钟**（`created_at`→`completed_at` 精确差值，约 **297s/视频秒**），其中**含大量排队**——本地轮询到 353.6s 时任务仍是 `queued`。对照 GRS 同档（4s ≈ 87s），12AI 明显更慢。**不要照搬 GRS 的耗时拟合**；批量前先跑一条短片计时，并留意排队时长随时段波动。
- 成片规格实测（同上）：**1376×768、107 帧、24fps、4.458s、H.264 + AAC 32kHz 立体声、约 2.5 Mbps**。107 = 17×6+5，**与 GRS/本机同一套 17k+5 帧网格**，进一步印证三者同底座。
- 画质主观印象（**仅 1 条样本，不构成质量基线**）：推镜有效、主体稳定、光影自然；首帧右上有一处细线状伪影（疑似窗框/窗帘结构误判）。
- **实测口径**：接口连通性、密钥有效性、路由与字段校验，以及一条 4s/768P 端到端出片，均已于 2026-10-15/16 验证；**参考素材（图/视频/音频）、首尾帧、2K、长片等档位仍未实测**。
- 排障：任务被本地中断不影响服务端——`taskId` 拿到后随时 `--query <taskId>` 续查（本轮就是本地轮询被杀、续查发现已完成），**不要重新提交**（会重复计费）。`--query` 不需要提示词与模型参数，也不做模型表校验。

## 可选远程加速节点（第三顺位）

- 地址与连接信息不写进共享文档：由本机配置键 `endpoints.compute2.url` 与 `peers.compute2.*` 提供（取值见本机 `~/.agents/config/local.json`，git 外）。只用文档写明的已知端点，不做扫段、端口扫描或多主机登录。
- 该节点不是默认出片通道：它的定位是前两条云端通道都不通时的补充算力，动用前先向用户确认授权范围与这台机器上可用的工作流。
- 视频转深度/法线/灯光等预处理默认本机完成；需要更快或本机不够时再按授权使用该节点，可用性以现场实测与小样为准。
- 不要因为「内网免费」就默认优先它：每次动用都受内网访问纪律约束，且 GPU 与模型服务可能互斥排队。

## 动作迁移与长片拼接（2026-10-17 实战，24.6 秒舞蹈迁移）

需求：把一段 24.6 秒真人口播/舞蹈视频的角色换成设定图人物，保留原舞动作与原音轨。

### 关键实测结论

| 事项 | 结论 |
|---|---|
| 段长 vs 动作精度 | 15 秒段动作明显走样（退化为泛化舞蹈、错拍）；7 秒段改善；**6 秒段可与原片逐秒对应**。段长是精度旋钮。 |
| 参考视频音轨 | **必须剥掉**。带音轨会占用平台“参考视频+音频总时长 ≤15 秒”额度（两条 15 秒参考直接报错），并诱发模型自生成配乐。原曲后期接回。 |
| 双参考（RGB+深度） | 各 7 秒、合计 14 秒可行；单条 15 秒也可。两条都要时总长必须 ≤15 秒。 |
| 身份属性泄漏 | 源素材是长发舞者，生成结果**首帧变成及肩长发/马尾**。必须显式写“丢弃参考的发型、保持齐下巴短发、发尾不过颌、禁马尾”，并补一张发型锚点图。 |
| 深度视频作用 | 只约束身体结构与朝向，不保证表情与服装；不能替代 RGB 动作参考。 |
| 图参考尺寸 | 12AI 要求宽高均在 256~5760、宽高比 0.4~2.5；窄长全身立绘（如 0.35）会被拒，需补边而非拉伸。 |

### 生成参数（12AI MiniMax-H3 实测）

- `-m MiniMax-H3 -z 768P -r 9:16`，输出 768×1376；单段 6 秒约 5–6 分钟（含排队），15 秒约 7 分钟。
- 每段 6 秒实际出 158 帧（24fps ≈ 6.58s），相邻段留 1 秒重叠用于选切点。
- 云端 Seedance 2.0 曾返回平台 `Database error`，属服务端问题，不是参数错误。

### 拼接：动作匹配点 + 短溶解

固定时间点硬切会因两段动作相位/速度不一致产生跳帧感。正确做法：

1. 在重叠区内逐帧提取两段画面，用边缘 chamfer 距离 + 低频色彩差打分，选姿态最接近的一帧。
2. 在该点做 3–4 帧 `xfade` 交叉溶解，消除硬跳。
3. 全部用于最终素材，不插帧、不补帧，除非用户明确要求。

实测最佳切点姿态差 1.4–3.3 像素，溶解后动作连续。

### 交付前必查（本次教训）

- 动作时序是否与原片逐秒对应（连续播放 + 同一时间点并排抽帧）。
- 身份是否稳定：**发型长度、服装、配饰逐帧检查**，不只看中段。
- 表情是否自然：无夸张笑、撅嘴、口型、挤眼。
- 拼接处连续：抽切口前后各 8 帧确认无跳变。
- 时长是否覆盖用户要求的完整内容，不以单段上限作为成片上限。
- 本机不计次、参数完全可控，但会占满 12GB 卡（批量时约 1 小时），影响并行任务。

### 与 512×896 项目批次（本机 I2VA）对照

本机数据来自 2026-09-25 批次（本机视频归档目录（`outputs.video`，见 `~/.agents/config/local.json`）连续产物时间戳反推，见项目 `tools/_archive/one-off-tools/_gen_m3_videos_batch.mjs`：512×896@24fps、`-s 20`、I2VA 首帧）：

| 档位 | 本机 512×896 | 云端 480×864 |
|---|---|---|
| 73 帧 / 3.04s | 124-130s（10 条样本） | 未实测（拟合约 73s） |
| 124 帧 / 5.17s | 245-251s（3 条样本） | 102.6s（1 条） |
| 折算同像素后 | 248s | 113.5s |

结论口径：**同帧数同像素下云端约 2.2× 快**，但有两个水分要挤掉——① 本机是 I2VA（带首帧条件），云端测的是 T2VA，同型对比差距应更小；② 云端步数/采样器不可见，画质是否与本机 20 步 res_multistep 等价未实测。云端真正的优势是**免占用本机 GPU 与 20GB 常驻内存、耗时稳定**；本机优势是**可控（步数/shift/seed/自定义工作流/放大）且不计次**，且小档（416×544·90 帧 60-71s）比同档云端拟合值更快。

本地耗时规律：对像素数近乎线性（480×608·124 帧 158s → 512×896·124 帧 248s，像素比与耗时比同为 1.57），但对帧数轻微超线性（73→124 帧，帧数 ×1.70、耗时 ×1.95），长序列受权重 offload 压力拖累。

## 提示词核心（I2VA 图生视频）

首行对齐指令 + 三核心字段，顺序固定：

```text
For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.

integrated_multimodal_description: [Shot 1] Live-action, cinematic, the young woman shown in <Picture 1> remains beside the rain-covered train window... The camera trucks right with small amplitude at slow speed as she lifts her gaze...

overall_soundscape: The train wheels produce a steady metallic rhythm beneath a low ventilation hum...

non_diegetic_music: Sustained cello notes at a slow tempo with widely spaced piano tones, gradually decreasing in volume.
```

规则要点：`[Shot 1]` 不加时间戳，第二镜头起写 `[Shot 2] At 00:03.500, the camera cuts to...`；镜头运动 = 类型 + 幅度 + 速度；说话人编号 `(S1)`、对白原文放 `<d>[Language] ...</d>`；画面文字用英文双引号。完整规则与 FL2VA/Ref2VA 模板见 [视频提示词模板.md](视频提示词模板.md)。

## 采样与加速要点（仅本机通道）

> 以下全部只对本机 ComfyUI 有效；云端 GRS / 12AI 不暴露步数、shift、scheduler、LoRA 等采样细节。

- 基线：`res_multistep` + `simple` + 20 步，`sigma_points` 填 **21**（21 点 = 20 次 DiT，比 euler 50 点快 2.46 倍，画质无可见差异）；shift 12/3 一般不动（需要时再调）。
- turbo：4-8 步，6-8 步画质明显更好，strength 1.0，scheduler 一般用 `simple`，LoRA 推荐 v4-600。
- 提速顺序（按本机实测）：**cu130（torch 2.9.1+cu130，6-8×，决定性）> res_multistep 21 点 > linjian 缓存节点**。SageAttention / sol-attn 本机未真正启用（Triton 未安装），≤12GB 显存卡上 Sage 反而偏慢（更吃显存 → 加重 21GB 权重 offload 搬运），不要依赖它们提速。
- 两段式（推荐）：先用 **Turbo 4 步 + 低分辨率（0.2-0.4MP）** 快速抽多版构图，锁定满意的 seed 后，再用 **20-32 步全速** 在目标分辨率跑成片；需要干净音质的成片关 Turbo。同 seed 同参数才会被 ComfyUI 结果缓存命中（秒回），换分辨率/步数/参数即重新生成。
- 启动参数：默认参数 + `--disable-mmap`（Windows 读 >20GB safetensors 更稳），不要加 `--disable-async-offload`（会慢约 100 倍）。
- 解码瓶颈：int8_convrot VAE 约 1.5×，压缩视频 VAE（3.17GB）省内存且画质差异小。
- 内存：32GB 是当前实测下限，出片时尽量少开吃内存的大程序；建议 NVMe pagefile。

全部参数表、量化质量对照与避坑清单见 [视频生成参数.md](视频生成参数.md)。

## 与其他技能协同

- image-agent：先产出参考图/首帧，再交给本技能做动态。云端出图与云端出片共用同一批平台凭据（GRS / 12AI），密钥解析口径见这两个技能。
- keyshot-pipeline：游戏关键镜头 CG 的构图与精修在生图侧完成，本技能把定稿图做成动态演出。
- 会话原生子代理：出片质检识图、提示词评审的第二视角；12AI 平台的密钥与端点口径见 [12AI与GRS平台入口](12AI与GRS平台入口.md)（本技能 12AI 通道复用同一 `AI12_API_KEY`）。
- voice-direction：角色配音与台词，与模型原生音轨二选一或混用。
- 本地抠像：出片后抠像/透明素材（见抠像与后处理领域地图）。
- continuous-production：把新实测（如 12AI 端到端耗时、可选加速节点视频能力验证结果）回写本技能与资料库，避免口径漂移。

## 本机部署速查

> 本机现在是**兜底通道**，但仍要保持可用：云端不通、要放大、要自定义工作流时全靠它。下面的部署与性能口径仍然有效。

- **可用部署（2026-08-12 实测通过）**：ComfyUI-0311 在 `~/.agents/config/local.json` 的 `tools.comfyui.root`（master 2026-08-11，版本号 0.32.0，含 0.31.1 全部修复），venv 在同目录 `venv`（torch 2.9.1+cu130，comfy-kitchen CUDA 硬件内核已激活）；启动脚本 `~/.agents/config/local.json` 的 `tools.comfyui.launcher`（默认参数即可，已含 `--disable-mmap`）。
- 权重：**必须放固态**（本机权重目录，NVMe）：pruned int8 主模型 19.5GB、NVFP4 编码器 14.6GB、int8_convrot 视频 VAE 2.95GB、音频 VAE 0.56GB、w4a8 备用 11.7GB；经 ComfyUI `extra_model_paths.yaml` 的 `base_path` 映射；turbo LoRA 放 `~/.agents/config/local.json` 的 `tools.comfyui.root` 下的 `models\loras`。
- **性能实测**：416×544·90 帧 20 步 ≈ 60-71s（3.5s/步）；480×608·124 帧 20 步 ≈ 2min38s（7.3s/步）；512×896 项目批次 73 帧 124-130s / 124 帧 245-251s（2026-09-25，I2VA）；模型加载约 13s。权重在机械盘 F: 上时每步 352s（20 倍减速），这是本机最大教训。
- 下载：torch wheel 走上海交大镜像 `mirror.sjtu.edu.cn/pytorch-wheels`；ComfyUI 源码走 GitCode 镜像 `gitcode.com/gh_mirrors/co/ComfyUI`；权重走 hf-mirror；IDM 用 `~/.agents/config/local.json` 的 `tools.idm.exe`，新任务需用户手动点开始。
- 启动前确认无残留 ComfyUI python 进程（双实例会打爆内存）。
