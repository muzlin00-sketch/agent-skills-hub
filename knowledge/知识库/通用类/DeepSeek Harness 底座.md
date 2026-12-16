# DeepSeek Harness（DSH）底座

> 领域：meta　权威等级：canonical（DSH 官方文档为真源，本文是 2026-11-11 的快照 + 本机实现实证）
> 用途：让后续 agent 在改动本机智能体接线前，先准确知道 DSH 是什么、怎么跑、上下文怎么被压缩、工具/MCP/子代理/技能/沙箱各自由谁负责。
> **证据分档**（全文统一）：【官方】= 官方文档/README 原文；【本地】= 本机安装包或 `~/.dsh` 实证；【推断】= 由前两者推出的判断，未直接取证。

---

## 1. 是什么，以及与本机后端的关系

### 1.1 官方定位【官方】

DeepSeek Harness（`dsh`）是 DeepSeek AI 开源的 **agent harness**，MIT 许可。架构信条是 **everything is a plugin**，构建在 [Cordis](https://github.com/cordiverse/cordis) 之上（论文《A Programming Paradigm for Spatiotemporal Composability》，arXiv 2608.25512）。官方明确声明处于 **developer preview**，会有破坏性变更。

典型启动：`npx @deepseek-ai/dsh web`，默认在 `http://127.0.0.1:3080` 起 Web UI；`--no-open` 只起服务不开浏览器。

### 1.2 本机的 DSH 形态【本地】

| 项 | 值 | 取证 |
|---|---|---|
| 桌面壳 | `@deepseek-ai/dsh-desktop` **0.2.2-rc.1**（private，MIT） | `app.asar/package.json` |
| 内嵌运行时 | `@deepseek-ai/dsh-desktop-runtime` 0.2.2-rc.1 | `app.asar/dsh/package.json` |
| 构建 commit | `c59d10aff167ad7eefead4b3a9082fb57c8fbfe8` | `package.json.dshBuildCommit` |
| 更新通道 | `nightly` | `package.json.dshDesktopUpdateChannel` |
| 运行时包数 | **331 个 `@deepseek-ai/*`** | asar `dsh/node_modules/@deepseek-ai` 目录计数 |
| 用户配置根 | `~/.dsh`（`profiles/`、`maintenance/`、`sessions/`、`logs/` 等） | 目录列举 |
| 当前 Web GUI | `http://127.0.0.1:5788` | 运行时会话上下文（与默认 3080 不同，端口由 profile 配置覆盖） |

> 版本口径注意：`~/.dsh/dsh-update-state.json` 里写着「已是最新（next 通道 0.2.0-rc.2）」，但安装包实际是 0.2.2-rc.1 —— 该状态文件是旧记录，**以 asar 的 `package.json` 为准**。

### 1.3 与本机业务后端的关系【推断，有本地线索】

本机形态是「**内嵌 DSH 底座**」：业务后端（Express/Sequelize）不自己实现 agent 循环，而是把 DSH 当作一个独立的智能体运行时，通过 **OpenAI 兼容的 `/v1/chat/completions`** 侧接口调用；DSH 内部再把请求路由到它自己的 LLM adapter（本机为 OpenCode Zen Go 通道）。

判据：DSH 的 model adapter 是 `ctx.llm` 上的可替换 seam（见 §2），且 `llm-streaming` 定义的消息/流词汇与 OpenAI chat 语义同构；业务后端侧观察到的是标准 chat completions 调用而非 DSH 内部 IPC。**这一层接线属于项目私有实现，不是 DSH 官方定义的功能**，查证需读项目仓库 `server/` 而不是本文。

---

## 2. 智能体运行时

### 2.1 三个基本单位【官方】

- **step**：一次模型请求 + 它调用的工具。
- **turn**：零个或多个 step。turn 在第一条输入被认领前开启，在「没有任何欠账」时关闭。
- **session**：只追加的 `SessionEvent` 日志，是**模型所见上下文的唯一真源**（"Model-visible means logged"）。`deriveMessages()` 从日志投影出模型历史。

### 2.2 一个 turn 的实际流程【官方】

```text
turn/start
  claim next-step input + one queued message
  snapshot Session model selection; assemble prompt sections + step-admitted tool schemas
  -> agent/pre-step        (waterfall：accept | rewrite | reject)
     step/start
     agent/request -> prepareCall（绑定 adapter；此处取消不会提交任何内容）
     append entered messages as user/message
     derive and freeze model history from the log
     stream the bound call -> llm/stream -> agent/assistant-stream start/chunk*/end
     tool/call* -> tools/pre-execute -> tools/execute -> tools/post-execute -> tool/result*
     step/end
     （工具欠下一次请求，或又有新输入 → 再 claim 一个 step）
  -> agent/turn-stopping  (serial，无 next())
turn/end
```

关键性质：

- `agent/pre-step`、`agent/request`、`llm/stream` 与三个 `tools/*` 是 **waterfall**（监听者必须调 `next()` 才向下传递）；`agent/turn-stopping` 是串行、不可拦截。
- **系统提示词走历史**：以 `system/message` 事件存在，不是每请求临时拼的字符串；空文本清空、支持增量更新。
- **重试不重跑组装**：`agent/pre-step` 与提示词组装只做一次；重试只刷新运行时事实并复用冻结的请求。

### 2.3 会话持久化与格式【官方】

- 路径：`session.jsonl[.zstd]`（v0）、`session.vN.jsonl[.zstd]`（v1+）。
- 已提交的代次**永不改名/替换/删除**；迁移是 `vN -> vN+1` 逐级编码后**排他发布**新文件。
- `stat`/`list` 只读 header；`open` 读时在内存里迁移，写时才落新代次。
- fork / resume / transcript / telemetry / 持久化全部从这些「durable settlement」派生；进程硬崩在 settlement 之前，该次 attempt 不会留下可回放的流。

### 2.4 流式输出【官方】

`agent/assistant-stream` 是**进程内**事件：start → chunk* → end。它只服务 Web 的 live 跟随；持久化时，**完整的 compact timed stream 会作为一个 `assistant/message`** 整体提交（失败/重试/取消的尝试记为 `assistant/attempt`，不进入模型历史）。

---

## 3. 上下文与压缩（重点）

用户明确指出「DSH 底座有自己的压缩机制」。本节内容**全部有官方文档逐字依据**（`docs/subsystems/compaction`、`packages/compaction/compaction-basic/README`），另标注本机观察。

### 3.1 它是 seam，不在主干【官方】

压缩不是 agent loop 的内置行为，而是一个**可选能力 seam**，三个角色分开：

| 角色 | 包 | 作用 |
|---|---|---|
| Service Definition | `dsh-compaction`（`ctx.compaction`） | 定义 `CompactionEngine`：`compactIfNeeded` / `compactNow` / `compactRegion` |
| Service Provider | `dsh-compaction-basic` | 阈值、保留策略、摘要调用、失败处理**都在这里** |
| Consumer | `dsh-command-compact` | `/compact` 手动命令 |
| 可选配套 | `dsh-compaction-tool-result-pruner` | 压缩前先剪枝超大工具输出（不花模型调用） |
| 可选配套 | `dsh-compaction-image-offload` | 图片省略 |

`dsh` 的基础组合默认启用它；同一后端可服务不同上下文大小的模型（用 `modelPolicies` 按路由覆盖）。

### 3.2 触发条件（有确切公式）【官方】

设上下文窗口 `W`、生效请求输出上限 `O`、余量 `B = headroomTokens`（默认 65,536）：

```
触发阈值 = floor( min(W × thresholdRatio, W − O − B) )
逐字保留的近期预算 = (W − O) × retainRatio        # 默认 16%
```

**默认值 → 相当于在窗口 80% 或「留足 64K 余量」处较早触发**，不是等满了才压。

三个触发入口：

1. **压力**（常规）：串行 `agent/pre-step` 监听器在请求派生前检查最新已记录路由请求的压力。
2. **模型切换**：在目标模型的新 header 落日志前，按**目标模型**的容量/输出预留/压力策略测量，先压后发；失败报 `MODEL_SWITCH_COMPACTION_FAILED` 并保留原 header。
3. **溢出恢复**：`agent/request-error` 收到提供方确认的 `CONTEXT_WINDOW_EXCEEDED` 时，**绕过常规阈值与保留策略**，尝试一次「最大平衡头部缩减」，且**只有表面替换代次前进后才授权重试**。

### 3.3 全部可配置项【官方】

| 字段 | 默认 | 含义 |
|---|---|---|
| `thresholdRatio` | `0.8` | 阈值公式里的窗口比例 |
| `headroomTokens` | `65536` | 输出预留之外的额外压力余量（非负整数） |
| `retainRatio` | `0.16` | 逐字保留近期对话，按 `W − O` 的比例；与 `retainTokens` 互斥 |
| `retainTokens` | — | 绝对保留预算；必须低于解析出的阈值；与 `retainRatio` 互斥 |
| `summarizationProvider` / `summarizationModel` | `''` | 摘要用哪条路由；留空 = 最近一次已路由请求目标 → `AgentOptions` |
| `maxTokens` | `= headroomTokens` | 摘要输出上限（含提供方计入的推理 token） |
| `compactionRetries` | `1` | 压完仍超阈值时追加尝试次数 |
| `maxOverflowRetries` | `1` | 确认溢出后的最大重试；`0` 仅关恢复 |
| `modelPolicies` | `[]` | 按 `{provider, model}` 精确覆盖上述字段 |
| `auto` | `true` | `false` 则只剩手动 `/compact` |

**配置错误会加载即失败**：未知字段、重复的按模型覆盖、无效 token 数、两种保留形式并存、保留比例 ≥ 阈值比例、余量为 0 却没设正 `maxTokens`。小窗口部署必须显式调低余量或 `thresholdRatio`（默认 64K 余量放不进同样小的窗口）。

### 3.4 压缩时到底发生了什么【官方】

1. **选「最旧的平衡范围」**：范围从**第一个不是 `system/message` 的表面节点**开始 → **surface 节点 0 的系统提示词永不被遮蔽**；近期尾部逐字保留；对话从摘要继续。
2. **锁即事务**：先追加 `compaction/start`（数字 = 未结束的自动轮次，`null` = 独立手动尝试）→ 生成摘要 → 追加 `compaction/summary` + 替换用的 `user/message` → 最后**恰好一次** `compaction/end`。
   - 最后才释放锁，所以中途崩溃表现为**可检测的遗留锁**（有 start 无 end），而不是假装完成。
   - 活动未匹配 start 会阻塞所有入口；手动路径只重新校验「所选范围」，允许范围外追加注入。
3. **摘要调用**：直接 `ctx.llm.stream()`（不走 `agent/request`），`purpose: 'compaction'`；**回放 surface 节点 0 的派生系统提示词 + 被遮蔽区域消息 + 当时的有效工具声明**，使这次调用成为会话的真正前缀（缓存友好），再追加一条固定压缩指令。**只有返回文本入库**，推理与工具调用被排除；图片输出直接 `UNSUPPORTED_CONTENT` 失败。
4. **唯一 surface 变更**：摘要以 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的 `user/message` 落地，用 `<compacted-summary>` 标签框定；原始输出留在 `compaction/summary` 事件上（可审计、可重建）。
5. **必须缩小源内容**：拒绝「没有缩小」的摘要。

### 3.5 模型实际看到什么（这段就是本会话开头那段）【官方】

若发生摘要，下一个请求会收到：**检查点前导** + 空行 + `<compacted-summary>` + 摘要 + `</compacted-summary>`，然后是被保留的近期单元。

前导原文（英文，逐字）：

```text
This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.
```

压缩指令要求摘要模型输出固定八节：`Primary Request and Intent` / `Key Technical Concepts` / `Files and Code` / `Errors and Fixes` / `Pending Jobs` / `Current Work` / `Next Step` / `Critical Context`，并明确「不要提及本次摘要请求」「已有 `<compacted-summary>` 时合并而非照抄」。

> **本机实证**：本机 DSH 会话在上下文变长后确实注入过上述原文前导（本任务的历史里就出现过），说明该机制在本机生效，非纸面功能。

### 3.6 工具结果修剪（不花模型调用）【官方】

`dsh-compaction-tool-result-pruner` 在**压缩已触发之后**才对超大工具结果做 head/middle/tail 确定性剪枝：

- 文本按 **Unicode code point** 切（不会劈开代理对，但可能劈开字素簇）；
- 每次替换保留完整事件数据，只改 `content`，并引述被遮蔽节点以便回放恢复输入；
- 替换前紧邻一条 `compaction/prune` 影子定价事件（通过 `ctx.tokenMeter` 计价），纯消费方可直接相减；
- **修剪后已进阈值则完全跳过摘要**；低于压力阈值的对话绝不被触碰。

### 3.7 计量精度与已知边界【官方】

- `ctx.tokenMeter` 在提供方未给 usage 时用**「每 token 约 4 字符 + 结构开销」启发式**；文档明确承认**对 CJK 文本与 JSON Schema 定价偏低**（精确 tokenizer 仍是开放方向）。
- 图片只在 adapter 声明了请求图片定价的路由上才按视觉 token 精确计。
- 溢出分类由 adapter 维护：两个 DeepSeek adapter 把可识别的上下文超限失败规范化为 `CONTEXT_WINDOW_EXCEEDED`；**其他提供方侧上下文失败不参与分类**。
- **无法压缩的东西**：系统提示词、工具 schema、会话前缀；单个不可分单元（如一次超大工具调用）；不可剪枝的剩余部分仍超窗口的工具单元。仅「envelope 溢出」也可能恢复不了。
- `compactRegion` 要求存在**未结束的轮次**，在完全关闭的会话上手动调用会抛 `no open turn`。
- **KV cache 影响**：压缩是**替换而非追加**，会使「从第一个被替换历史 token 起」的前缀复用失效；之前未变的前缀仍可复用。
- 摘要失败：步前压力检查**记录警告并继续本轮**；模型切换检查**拒绝目标请求**；两种情况都保留已完成的剪枝与旧检查点。跨模型图片定价差异可能让「有效摘要」过不了缩减校验。

### 3.8 手动压缩【官方】

挂载 `dsh-command-compact` 后，聊天里发 `/compact` 立即压缩（即使未到阈值）；报告压缩了多少历史项、估算省下多少 token。agent 正在轮次中或已有压缩在跑时会报「暂不可用」，期间发送的提示词会被接受并在压缩结束后才开始。

---

## 4. 工具与 MCP

### 4.1 工具是一条受守卫的流水线【官方】

`ToolDefinition` = 面向模型的 `ToolSchema` + **必填的规范输出声明 `output`** + `execute` + 宿主机调度元数据 + 可选展示函数。

**关键：什么会泄漏给模型。** `schemas()` 只按 allowlist 产出 `name` / `description` / `parameters`；`output`、`execute`、`projectContent`、`finalizeContent`、`timeoutMs`、`isConcurrencySafe`、`presentCall`、`presentResult` **绝不进入模型请求**。

执行顺序：

```text
tools/pre-execute (waterfall) → ToolGuard (单调，只能拒绝) → tools/execute (around) → 工具函数体 → tools/post-execute (waterfall) → tools/result (只观察)
```

- `pre-execute` 决策：`allow` / `deny` / `cancel` / `ask`；**`ask` 只有在审批服务返回 `allowed-once` 时才继续**，否则变拒绝。
- `ToolGuard` 返回类型**故意不含 allow**，所以监听器顺序无法把拒绝翻回允许。
- `tools/execute` 包装层**只能替换 signal**，调用身份只读；注册表会在进函数体前重新融合调用方 signal，替换无法切断取消。
- **参数不可改写**（已落日志、已展示给用户，改写会破坏一致性）。
- `post-execute` 可替换内容**或**值（不能同时），或 `block` 成 `isError`；**内容替换是展示策略，不是保密策略** —— 真要藏值必须 block/替换值。
- 并发：`isConcurrencySafe` 只有返回 `true` 才加入并行组；`exclusive` 形成顺序屏障。

### 4.2 工具可见性：作用域限制【官方】

`ToolRestriction` 是**对继承来的工具**的实时过滤器，可 `allow` / `deny`，多个限制**取交集**，且**不影响该作用域自己注册的工具**（委派出去的子 agent 因此保留它回报所需的工具）。仅 deny 时，未列出的继承工具仍可见。

另有**按 step 的条件准入**（`when`）：每个拟议步骤解析一次准入集合，决定该步的声明、执行分区与子调用；未开始的调用不能借用已准入但随后被替换的注册。

### 4.3 MCP【官方 + 本地实证】

- 组织方式：**每台服务器一个 `@deepseek-ai/dsh-mcp-client` 插件**，它是工具注册表的消费者，**不发布共享 `ctx.mcp` 服务**；Web/Desktop profile 另挂一个 `ctx.mcpManager` 管理服务器生命周期（状态、重启、探测）。
- 工具命名：**公开工具名包含配置的 `serverName`**，所以不同服务器的同名工具仍可区分；`serverName` 在注册作用域内唯一。
- 资源：`mcp-resources` 提供共享资源工具，按调用方作用域选 provider；作用域内第一个 provider 出现时启用、最后一个移除时移除；继承的 provider 仍可见。
- 指令：非空的服务器 instructions 作为**带归属的作用域章节**进入系统提示词，受 `maxInstructionBytes` 限制；替换连接只在发现成功后才发布指令。
- 发现：**工具列表变化通过旧版 notification 或现代 subscription 触发重发现**；刷新失败**保留上一代工具**。
- **明确不支持**：MCP prompts 模板、人工输入征询（elicitation）、基于任务的执行、资源订阅。二进制资源保留为程序化数据，模型只看到文本描述。
- 权限：MCP 工具走**同一套**工具流水线（`pre-execute` 的 ask → 审批服务；文件效果交给沙箱），不因来自 MCP 而降检查。

**`initialize` → `tools/list` 握手归属【官方+本地】**：官方文档明说「**stdio 与 Streamable HTTP 都使用官方 SDK 的协商、发现、协议校验与取消机制**」，DSH 产品层没有强制协议修订版的设置。本地 asar 核验一致：`dsh-mcp-client/lib` 中 **`initialize` 字面量 0 命中**、`tools/list` 1 处 —— 握手不由 DSH 自己实现，交给 `@modelcontextprotocol/sdk`。

**`readOnly` 工具语义：不存在【本地实证】**。任务书里提到的「`readOnly` 工具语义」在本机 **没有对应实现**：`dsh-mcp-client` 全包扫描 **`readOnly` / `read_only` 命中 0 次**；官方文档也未定义该概念。取代它的是两套机制：**可见性**（`ToolRestriction` allow/deny + step 准入）与**准入决策**（`pre-execute` 的 allow/deny/ask + 只读沙箱模式）。若某处看到「只读工具」，应按这两种机制理解，不要假设存在 `readOnly` 字段。

---

## 5. 子代理与队友

> 派发选型、任务书模板、观测协议见技能 [`subagent-dispatch`](../../../skills/subagent-dispatch/SKILL.md)，本节只讲**机制**。

### 5.1 统一的 activation API【官方】

所有后端共用 `startActivation`：能力标记校验请求选项 → `prepareContinuable` 选本地 Agent 创建 → `start` 选外部执行。已注册 provider 包括 `spawn`、`fork`（本地），以及 ACP / Codex / Claude Code / DSH SDK（外部单次执行句柄）。

- 本地子代理**有持久 Session**，最多一个在线 activation，可冷恢复。
- 外部执行**不接受后续输入**，只有单次 result promise。
- 结果投递：`parent`（通知模型）/ `caller`（只回给调用方，抑制通知）。
- `SubagentResult.stopReason`：`completed` / `aborted` / `error` / `max-tokens` / `refusal`；**非 `completed` 时 output 可能是部分的**。

### 5.2 名字与可寻址性【官方 + 本地实测】

- 根的名字是 **`lead`**；后代是**从根开始的斜杠路径**（前提：根以下每一级都有名字），否则退回 Session id。
- `resolveName(caller, name)`：`lead` 或完整路径 → Session id；**其他文本原样当作 Session id 返回**；斜杠路径查不到成员则报 `AGENT_NAME_NOT_FOUND`。**解析本身不授予权限**，发消息/中断/指派各自再授权。
- `list_agents` 展示根和可达的可继续后代，状态只有 `running` / `inactive`；官方明说**这些值不描述任务完成情况，也不保证 `send_message` 会成功**。
- 官方对「历史名册」有明确边界：`TeamMemberSnapshot` 是**早期 Team 构建写下的历史值，仅供解码，不授予权限**；**当前成员关系由 subagent 发现 + Session 状态决定**。

> 与上一轮结论的对齐：`send_message`/`interrupt` 报 `active teammate "<name>" not found`，根因是**目标不是本机在线/可达的 activation**（一次性 `subagent`/`subagent_fork` 子代不进这个可达成员集合），而不是「工具没实现 steer」。历史 roster 记录既不是可寻址集合、也不授权——这两点不矛盾：前者是运行时树，后者是历史快照。

### 5.3 steer 与 interrupt【官方】

- `sendMessage`：要求**确切在线发送方 + 同一根树的目标 Session id**。运行中目标在**下一个 step** 收到；空闲目标**起一个 turn**；冷目标**在其运行时树下恢复**（不恢复创建祖先）。发送方身份在收件箱接纳时重校验；取消只停「接纳前」的工作，**不撤回已接纳消息**。
- `interrupt`：权威来源只有两种 —— **`{kind:'user'}` 受信宿主操作** 或 **`{kind:'ancestor', agent}` 确切存活祖先**；越权报 `UNAUTHORIZED`。**fire-and-return**：返回时只代表信号已发出，目标可能还在跑；**未认领的待处理收件箱工作、activation、已发布后代都保留**，已认领工作不重排队；目标空闲后一次唤醒 send 可恢复暂停的 FIFO。
- 树级等待：`waitForTreeWork(root)`（有 parked 输入的 idle 成员不会拖住宿主）、`drainDescendants(parents)`（关闭准入并等清理）。

### 5.4 Agent Teams（共享任务板）【官方】

- **per-root opt-in**：`agentTeam.enabled`，新 Session 默认 `false`，由 `team/mode` 事件记录；只有根能 `setEnabled`，后代共享该模式。
- 任务 DAG：每事件存完整快照；`revision` 是 **compare-and-set** 值，每次变更 +1；`blockedBy` 必须指向未删除任务且无环；**`writeScopes` 是提示性路径前缀，不是锁**（`writeScopeWarnings` 只提示重叠）。
- 状态：`pending`（未开始或已释放）/ `in_progress`（带负责人）/ `completed`（满足依赖）/ `deleted`（墓碑保留）。
- 边界：**任务变更不会结束收件箱等待、不添加收件箱消息、不启动空闲 agent** —— 要让 agent 处理任务更新，必须另发一条明确消息。模式变更也不结束收件箱等待。

---

## 6. 技能加载与发现

### 6.1 分层注册表【官方】

`ctx.skills` 是「宿主层 + 每 scope 层」的注册表（与工具注册表同形）：宿主行与仓库插件进全局层，agent preset 常驻组合挂载的进该 preset 层。读取时合并全局层与观察 scope 的链：**最近层的同名 skill 直接胜出**；`rank` 只在**单层内**裁决同名。

### 6.2 本地发现优先级（有 rank 表）【官方】

| rank | source | 根目录 |
|---|---|---|
| 100 | `project-dsh` | `<projectRoot>/.dsh/skills` |
| 200 | `project-agents` | `<projectRoot>/.agents/skills` |
| 300 | `custom` | `Config.customSkillDirs` |
| 400 | `user-dsh` | `<dshHome>/skills` |
| 500 | `user-agents` | `<agentsHome>/skills` |
| 600 | `bundled` | `Config.bundledSkillDir` |

- `projectRoot` = **最近的含 `.git` 的祖先**；找不到则用当前 cwd。`ctx.fs` 可用时用文件系统服务探测 `.git`，避免远程/沙箱工作区穿透到宿主。
- 用户 DSH 根**跳过 `.system` 子目录**；本地 provider **不合成内置系统 skill**。
- 失败的根不提供候选 → 恢复前，其他根里较低优先级的同名 skill 可能**同时**提供目录描述与加载正文（口径会漂，排障时注意）。

> **本机对应**：`~/.agents/skills` = rank **500**（user-agents，本机技能池的实际落点）；`~/.dsh/skills` = rank **400**（user-dsh）。

### 6.3 skill 身份与文件形态【官方】

- 名字 **kebab-case**：`^[a-z0-9]+(?:-[a-z0-9]+)*$`。
- 接受两种形态：目录包 `<name>/SKILL.md`、扁平文件 `<name>.md`；**不支持递归 `**/SKILL.md`**。
- frontmatter 调用控制：`disable-model-invocation`、`user-invocable`（省略默认 `true`），归一化成 `{modelInvocable, userInvocable}` 正向布尔。
- 本地 provider 用 Chokidar 监视根目录下直属 bundle 与平铺条目的增删，以及直属 skill 条目内的变更；**bundle 下的资源文件变更不算目录变更**。面向模型的 `write`/`edit` 命中相关路径也会同步失效目录。

### 6.4 目录注入与 `skill` 工具【官方】

- 会话里第一个观察到可用 skill（或发现不完整）的 `agent/pre-step` 会注入**一条持久 user-role `<system-reminder>` 目录消息**：只含**排序后的 `name` + XML 转义的 `description`**，**不含正文、路径、来源、provider、路由提示**；`catalogDescriptionMaxLength` 默认 **500**（最小 3）。
- 之后每一步都会与该会话日志里**最新一条仍可见的目录消息**比对；变化就发替换目录，删空则发显式空替换；发现不完整时发可用子集 + warning（带 `incomplete: true`）。**恢复后即使条目未变也会重发目录**。
- **压缩把所有历史目录消息遮蔽后，下一次观测会重建当前目录**（这是压缩与技能的交叉点）。
- 面向模型的 `skill({name})` 工具：校验 kebab-case → 在调用策略无关的目录里找摘要 → 加载前用 `isModelInvocable` 拒绝无权访问 → 按调用方 cwd 重读完整定义 → 返回前再查一次策略。返回体含 `<skill_content name=...>`、`<skill_resources>`、`<skill_instructions>`；`resourceBase` 只在显式引用脚本/资料/资产时按需解析，**加载不枚举技能目录**。

---

## 7. 权限与文件沙箱

### 7.1 沙箱只管文件效果【官方】

`SandboxMode` 只有三个值，且**只管控文件系统效果**（网络与进程可见性不在这个词汇里）：

| 模式 | 允许 |
|---|---|
| `read-only` | 只允许必需 sink（如 `/dev/null`）；Windows ACL runner 不授予任何显式可写根 |
| `workspace-write` | 工作区根 + 显式额外目录 + 后端承诺的临时区域 |
| `danger-full-access` | 绕过隔离；消费方直接 spawn 原始 argv，**不调用 `ctx.sandbox`** |

### 7.2 强制执行完整性 `full` / `partial`【官方】

`partial` 表示活跃后端或较旧内核 ABI **管不全该模式承诺的所有文件效果**，需要绝对保证的消费方必须拒绝或显式上报。已知 partial 情形：较旧的 Landlock ABI；**Windows ACL runner 的硬链接、读取不受限、AppContainer ACL 边界**。

### 7.3 逐调用策略与优先级【官方】

策略**按每次能力调用解析并携带**（不是固定在后端上），所以同一时刻两个消费方可以用不同边界（bash 只读，同时受限子 agent 需要写自己的状态目录）；提权重试就是「一次更宽策略的新调用」。

`ctx.sandboxPolicy.resolve()` 的优先级：**已批准的显式 mode > 会话最后一条 `sandbox/mode` 事件 > 部署默认**。`workspaceRoot` 取调用会话的**不可变 cwd**（无可写会话时用配置的 fallback 根）。

### 7.4 fail-closed 与失败归因【官方】

- `confine(argv, policy, signal)` 必须返回**会强制执行的 argv**，否则 fail closed：没有可用后端时以 `SandboxUnavailableError`（`SANDBOX_UNAVAILABLE`）拒绝。**受限策略下静默无隔离透传永远不合法。**
- 两种正交的 stderr 分类器，消费方要**先查后者**：
  - `denialSignatures`：沙箱正常工作时「命令被拦」的方言（bwrap 的 EROFS、Landlock 的 EACCES、Seatbelt 的 EPERM）；
  - `runnerFailureRules`：沙箱 runner **在跑命令之前**就失败（转成沙箱基础设施故障，而不是普通任务失败）。

> **本机当前状态【本地】**：本会话的 DSH 文件策略为 `danger-full-access`（运行时会话上下文明确声明「不限制文件修改」）。这意味着**沙箱不是本机当前的保护边界** —— 权限边界实际由审批/白名单/操作者约束承担，排障时不要假设写入会被沙箱拦住。

---

## 8. 配置与本地插件

### 8.1 profile / bundle / patch 三层组合【官方】

- 运行中的 `dsh` 是**启动时按有序层组合出来的插件树**。
- **profile**：存于 Harness home 的具名组合，列出叠加的 bundle、外挂插件，并保存用户自己的 `cordis.patch.yml`。随附 `web`、`headless`、`sdk`、`sdk-minimal`、`acp`。
- **bundle**：Cordis 配置行 + 其挂载代码的分发格式；在各自 `package.json` 的 `dsh` 字段里声明（`dsh.profile` / `dsh.bundle`）。
- 共享第一层是 `dsh-base`（model adapter、tools、persistence、sandbox 与 approval 策略、settings、credentials、telemetry）；`dsh-web-app` / `dsh-headless` / `dsh-sdk-app` / `dsh-acp-app` 各自加壳；`dsh-sdk-minimal` 是故意例外（自带完整 SDK 树，不套 `dsh-base`）。
- **层序**：profile 的有序 bundle → 该 profile 的 `cordis.patch.yml` → home patch → `--patch` 覆盖。
- **patch 语义**：按 **row id** 定位并**替换整行 config**，或 **insert** 新行；`preset` patch 把同样操作施加在该声明的 `config.plugins` 内，层优先级相同。
- 看本机实际树：`dsh --profile web --dump-config`，**它打印的每一行都可以被你自己的 patch 替换**。
- HMR：base 启用 config-only `dsh-hmr`；headless/sdk/acp 关闭；`sdk-minimal` 不含。profile patch 可覆盖这些默认。

### 8.2 本地插件怎么挂（有本机先例）【官方机制 + 本地实例】

官方给的是机制（`insert:` 新行 + 按 id 替换 config），本机已有一个可参照的落地样本：

- 插件目录：`~/.dsh/maintenance/subagent-model-gate/index-20261111.js`
- 加载方式：`~/.dsh/profiles/desktop/cordis.patch.yml:364-368` 用 `insert:` 挂进去
- 它做的事：**装饰 `ctx.subagents.startActivation`**（在子代理启动处做模型准入/改写），不改 DSH 主程序

> 要点：**扩展 DSH 不需要改安装包**。安装包在 `Program Files` 下、会被更新覆盖；正确姿势是「本地插件 + profile patch 的 insert 行」。这也是本机唯一可持续的定制路径。

---

## 9. 来源与版本

### 9.1 官方地址是怎么定下来的（取证链，不是猜）

1. **asar `package.json`**：`dshMandatoryUpdatePolicy.origin = https://harness.deepseek.com`，`allowedPageOrigins` 同域 → 官方 Web 域名。
2. **asar 内所有 `@deepseek-ai/*` 包的 `repository.url`**：统一指向 `git+https://github.com/deepseek-ai/deepseek-harness.git`，并带 `directory`（如 `packages/api/gateway`）→ 官方 monorepo。
3. **GitHub API `repos/deepseek-ai/deepseek-harness`**：HTTP 200，`private: false`，`default_branch: master`，`homepage: https://deepseek.com/harness`，`license: MIT`，`topics: ai-agents, cordis, dsh, dsh-plugin`。
4. **仓库 `README.md`**：明示「Documentation: **https://deepseek-harness.github.io/deepseek-harness/**」「Everything is a Plugin」「developer preview」。
5. **`website/docs.ts`**：站点的**唯一发布清单**（page → 仓库内 `.md` 源文件映射），由此定位到 `docs/subsystems/*.md` 与 `docs/architecture.md`。

### 9.2 实际抓到的页面（2026-11-11）

| 页面 | 状态 |
|---|---|
| `README.md`（master） | ✅ 全文 |
| `docs/architecture.md` | ✅ 全文 |
| `website/docs.ts`（发布清单） | ✅ 全文 |
| `docs/subsystems/compaction.zh.md` | ✅ 全文 |
| `docs/subsystems/subagent.zh.md` | ✅ 全文 |
| `docs/subsystems/skills.zh.md` | ✅ 全文 |
| `docs/subsystems/sandbox.zh.md` | ✅ 全文 |
| `docs/subsystems/tools.zh.md` | ✅ 全文 |
| `docs/subsystems/agent-team.zh.md` | ✅ 全文 |
| `docs/subsystems/mcp.zh.md` | ✅ 全文 |
| `packages/compaction/compaction-basic/README.zh.md` | ✅ 全文 |
| `https://harness.deepseek.com` 与 `/docs` | ❌ 抓取失败：`unsupported content type "unknown"`（疑 SPA/网关）；**未取到正文** |
| `https://deepseek.com/harness`（仓库 homepage） | ⏸ 未抓（已有足够来源，未再验证） |
| 文档站渲染页 `https://deepseek-harness.github.io/deepseek-harness/` | ⏸ 未抓（改抓仓库 Markdown 源，内容等同且更干净） |

**检索通道不可用**：`web_search` 本次返回 HTTP **402 Insufficient Balance**（与历史一致的余额问题），因此全部来源靠 **本地 asar 取证 + 直接 `web_fetch` 已知域名/raw 路径**，没有依赖搜索引擎。

### 9.3 未取证 / 未覆盖

以下内容本文**没有**断言，后续需要时再取：

- `docs/subsystems/approval.md`、`permission-presets.md` 未逐字阅读 —— §7 只写到沙箱与 `pre-execute ask` 的交互，审批预设的具体档位未记录。
- `llm-streaming` / `token-meter` / `system-prompt` / `persistence` 子系统页未读 —— 本文的流式与 token 描述只来自 `architecture.md` 与 compaction 文档的引用。
- MCP 协议修订版号、SDK 版本未记录。
- DSH 的 HTTP/Web 服务端接口（`web-server.md`、`api-gateway.md`）未读 —— 若要做「业务后端 ↔ DSH」的接口级对接，需另读这两页。
- 本文描述的是 **0.2.2-rc.1**；官方明示会有破坏性变更，**升级后须重新核对本文**（尤其 §3 的默认阈值与 §6 的 rank 表）。

---

## 10. 参考链接

- 仓库：<https://github.com/deepseek-ai/deepseek-harness>
- 文档站：<https://deepseek-harness.github.io/deepseek-harness/>
- 官方 Web 域名：<https://harness.deepseek.com>（本机更新策略 origin；本次抓取未成功）
- Cordis：<https://github.com/cordiverse/cordis>
- 相关技能：[`subagent-dispatch`](../../../skills/subagent-dispatch/SKILL.md)（派发选型与观测）、[`skill-authoring`](../../../skills/skill-authoring/SKILL.md)（技能编写规范）
