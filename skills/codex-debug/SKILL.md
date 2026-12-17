---
name: codex-debug
description: 诊断 Codex 桌面版或 CLI 的配置、模型能力、第三方 API 与工具调用问题；适用于连接失败、模型不生效、配置解析错误或 GUI 与 CLI 行为不同。
scope: universal
---

# Codex 配置与工具排障

1. 记录客户端和 CLI 版本、启动方式、实际配置来源与错误原文；先确认目标是 Codex。DSH 配置故障按 DSH 实际 profile 处理，不能套用 Codex 配置字段。
2. 使用 [本机识别](../host-detect/SKILL.md) 核对环境。配置目录按 `CODEX_HOME` 或用户目录下 `.codex` 定位；检查前做脱敏，不在回复或日志输出完整配置与密钥。
3. 用该版本 CLI 的 `--help` 确认诊断参数，先做本地语法与来源检查；任务允许联网诊断时再做最小文本请求，并在已授权工作目录要求一次只读路径命令，区分模型回复、工具调用事件和实际工具输出。离线审计不为了验收自动调用 API；避免照抄旧版自动批准参数。
4. 核对配置语法、model/provider 对应关系、base URL、认证来源、协议及模型目录；字段和默认值以安装版本 schema/官方文档为准。备份后只修改有证据的问题。
5. 若模型目录参与能力声明，逐项核对工具模式、输入模态、推理档位、上下文与提供方实际能力；先比较正确来源，不整份替换为别的模型模板。
6. 指定端点的模型清单只能证明列出模型；实际文本、视觉与工具能力分别验证。不同 key/协议可接入不同上游，不因模型名相同推断行为相同。
7. CLI 可用而 GUI 异常时对比配置来源、版本、环境变量继承与能力声明；需要重启时说明影响，不强杀会话或复制凭据到共享技能。
8. 改后重复同一最小请求与只读工具测试，再在目标 GUI 核验；记录版本、变化、回退和剩余限制。

## 模型目录与最小验收

- 模型目录以 `model_catalog_json` 指向的 `{ "models": [ … ] }` 为准：`slug` 必须与 provider 实际模型名逐字一致；能力按条目字段声明（`tool_mode`、`shell_type`、`input_modalities`、`web_search_tool_type`、`context_window`、`supported_reasoning_levels`）。字段留空表示走客户端默认，不要为「看起来齐全」照抄别的模型条目；本机 `~/.codex/models.json` 可作参照。
- 最小复现用两条独立请求：文本 `codex exec --skip-git-repo-check "只回复：连接成功"`，工具链路 `codex exec --skip-git-repo-check "执行 pwd 并原样返回输出"`。其它版本按 `codex exec --help` 的等价参数换写法；GUI 的笼统提示不能顶替这两条 CLI 证据。
- 先按字段对位，再动 provider 段：GUI 出现 XML 样式的工具调用文本，通常是工具协议没被识别（查 `tool_mode` / `shell_type` 与客户端版本支持）；声明视觉能力而上游不收图，带图请求容易 502（`input_modalities` 要与提供方实测一致）；CLI 能调工具而 GUI 不能，先比配置来源、版本与环境变量继承。以上是排查优先顺序，不是定论。

状态码按响应内容定位：401/403 常涉及认证或权限；402 可能是额度；404 可能是模型/路由；502 可能是网关或上游。先查证据，不凭状态码直接替换配置。
凭据按服务分流：GitHub 见 [github-auth](../github-auth/SKILL.md)，图片/视频通道见 [image-agent](../image-agent/SKILL.md)、[video-gen-agent](../video-gen-agent/SKILL.md)；密钥只在运行时读取，不外打印完整配置与密钥。需要独立第二视角复核时，用原生 `subagent` 从插件授权池按具体型号与任务证据选一个适合的可用模型（同型号或同家族可用，不强制跨家族；见 [subagent-dispatch](../subagent-dispatch/SKILL.md)）。
