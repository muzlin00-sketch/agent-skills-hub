# DSH 模型 provider 与线协议（12ai 中转实测）

> 权威等级：implementation——跟本机安装的 DSH 与 12ai 中转行为走，任一方升级后按实测重新核对。
> 记录位置：`~/.dsh/profiles/desktop/cordis.patch.yml` 的 `llm-pi-ai.providers`。

## `api` 只能按 provider 设，不能按模型设

`dsh-llm-pi-ai` 的 schema（`lib/index.js` 里的 `modelFields` / `profile`）规定：

- provider 级 `api`：可选 `openai-completions`、`openai-responses`、`anthropic-messages`（即 `supportedProtocols()`）。
- 模型级只有 `id / name / contextWindow / maxTokens / input / reasoningEfforts / compat`，**没有 `api` 字段**。

所以「同一个中转站里，A 模型只能走 /chat/completions、B 模型必须走 /responses」这种混合情况，
**只能把一个 provider 按协议拆成两个**（同一把 key 可以复用在两个 provider 上）。给模型条目硬塞
`api:` 不会被识别，DSH 仍按 provider 的协议发请求。

## 12ai 中转（cdn.12ai.org）的协议差异

2026-11-09 实测（同一把 key，`https://cdn.12ai.org/v1`，`max_tokens / max_output_tokens = 16`）：

| 模型 | `POST /responses` | `POST /chat/completions` |
|---|---|---|
| `gemini-4-argon` | **500** `convert_request_failed` | 200（含 `stream:true`、tools、system） |
| `gemini-3.8-flash` | **500** `convert_request_failed` | 200 |
| `gpt-5.6-terra` | 200 | 200 |
| `gpt-6.1-sol` | 200 | 200 |
| `gpt-6-astra` | 200 | 200 |
| `glm-5.3-flash` | 200 | 200 |
| `deepseek-v4-flash` | 200 | 200 |
| `deepseek-v4.1-flash` | 200 | 200 |

结论：**Gemini 系在该中转的 Responses 端点无法转换给上游**，报错形如

```
ai12 API error (500): {"message":"not implemented ...",
 "type":"new_api_error","param":"","code":"convert_request_failed"}
```

`not implemented` 是误导性文案——同一模型换 `/chat/completions` 立刻 200，说明既不是模型不存在、
也不是 key 失效，纯粹是该端点的转换能力缺口。

## 本机的拆分结果

```
ai12            api: openai-responses   → gpt-5.6-terra / gpt-6.1-sol / deepseek-v4-flash
ai12-gemini     api: openai-completions → gemini-4-argon / gemini-3.8-flash
ai12mini        api: openai-responses   → gpt-6-astra / gpt-6.1-sol
ai12mini-gemini api: openai-completions → gemini-4-argon
api12           api: openai-responses   → deepseek-v4-flash / deepseek-v4.1-flash / glm-5.3-flash
```

改动前备份：`cordis.patch.yml.bak-gemini-split-20261109-1510`。
拆分后 UI 里旧选项（`ai12/gemini-4-argon`）消失，需要重新选 `ai12-gemini/gemini-4-argon`。

## 排障顺序

1. **先分辨是协议缺口还是模型/额度问题**：同一把 key、同一个模型，两个端点各打一发裸请求
   （`input:"hi"` 不走 tools、不 streaming）。两端都失败才怀疑模型名或额度；一端 200 就是协议问题。
2. 打开 `~/.dsh/profiles/<profile>/cordis.patch.yml`，看该模型所在 provider 的 `api` 是哪一档。
3. 需要换协议时**新开一个 provider**，不要试图在模型条目里写 `api`。
4. `desktop` profile 由 Electron 独占，`dsh --profile desktop --dump-config` 会被拒绝；
   校验 patch 语法可用 asar 内自带的 `js-yaml` 解析后打印 `llm-pi-ai.providers` 的 `api` 与模型清单。
5. 改完需要**重启 DSH** 才生效（配置在启动时读取，运行中的会话不会换协议）。

## 别踩的坑

- 不要用「加 `reasoningEfforts`／改 `contextWindow`」去修 `convert_request_failed`：这两个字段只影响
  请求体里的可选参数，改不动协议本身。
- 不要把 Gemini 塞进 `anthropic-messages`：该中转是 OpenAI 兼容层，没有 Anthropic 入口。
- 缓存目录 `~/.agents/knowledge` 与 profile `node_modules` 都不是配置真源；改 provider 只改
  `cordis.patch.yml`，`profiles/<name>/cordis.yml` 是 DSH 生成的产物，改它不生效。
