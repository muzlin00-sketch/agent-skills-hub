# Codex 配置与模型目录

> 权威等级：implementation——跟本机安装的 Codex 版本走，升级后按客户端 schema 重新核对。
> 本文只记录在本机（当前这台机器，用 host-detect 判定）实测过的字段与命令，不代替官方文档。

## 模型目录在哪

- 配置目录按 `CODEX_HOME` 定位，未设置时是 `~/.codex`。
- 模型目录由 `model_catalog_json` 指向（本机实测即 `~/.codex/models.json`），结构是 `{ "models": [ … ] }`。
- 本机现状（2026-11-04 核）：4 条——`deepseek-v4-flash`、`deepseek-v4.1-flash`、`deepseek-v4-flash-vision-exp`、`glm-5.3-flash`。

**`slug` 必须与 provider 实际模型名逐字一致**，否则路由到错的模型或直接 404；显示名走 `display_name`，不要让显示名参与路由。

## 能力声明看这些字段

本机条目实际出现的字段（节选，顺序即排查顺序）：

| 字段 | 影响 |
|---|---|
| `tool_mode` / `shell_type` | 工具调用与 shell 行为；工具协议不被识别时 GUI 会出现 XML 样式的调用文本 |
| `input_modalities` | 是否声明收图；声明了而上游不收图，带图请求容易 502 |
| `web_search_tool_type` / `supports_search_tool` | 搜索工具是否作为工具暴露 |
| `context_window` / `max_context_window` / `effective_context_window_percent` | 上下文与自动压缩边界 |
| `supported_reasoning_levels` / `default_reasoning_level` | 推理档位 |
| `support_verbosity` / `default_verbosity`、`apply_patch_tool_type`、`truncation_policy` | 输出与补丁行为 |

- **字段留空表示走客户端默认**，不要为「看起来齐全」照抄别的模型条目。
- 同一段配置里 provider 段与模型段落点不同：先按字段对位，再动 provider。

## 最小验收（两条独立请求）

```powershell
codex exec --skip-git-repo-check "只回复：连接成功"
codex exec --skip-git-repo-check "执行 pwd 并原样返回输出"
```

第一条验文本通路，第二条验工具链路。其它版本按 `codex exec --help` 的等价参数换写法；**GUI 的笼统提示不能顶替这两条 CLI 证据**。任务允许联网诊断时再做，离线审计不为了验收自动调 API。

## 症状 → 先查哪个字段

| 症状 | 先查 |
|---|---|
| GUI 里出现 XML 样式的工具调用文本 | `tool_mode` / `shell_type` 声明与客户端版本是否支持该协议 |
| 带图请求 502 / 视觉能力不生效 | `input_modalities` 是否与提供方实测一致 |
| CLI 能调工具、GUI 不能 | 配置来源、版本、环境变量继承（不先改模型目录） |
| 模型名报 404 | `slug` 与 provider 模型名是否逐字一致 |

以上是排查优先顺序，不是定论；改完重复同一最小请求与只读工具测试，再在目标 GUI 核验。

## 状态码口径

401/403 常涉及认证或权限、402 可能是额度、404 可能是模型或路由、502 可能是网关或上游。先查证据，不凭状态码直接替换配置。凭据按服务分流：GitHub 见 [github-auth](../../../skills/github-auth/SKILL.md)，图片/视频通道见 [image-agent](../../../skills/image-agent/SKILL.md)、[video-gen-agent](../../../skills/video-gen-agent/SKILL.md)；不外打印完整配置与密钥。
