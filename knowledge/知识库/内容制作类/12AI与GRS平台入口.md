# 12AI 与 GRS 平台入口（官网 / 控制台 / API 基址 / 文档）

> 领域：image、video、shared　权威等级：canonical（本页是**入口登记与真源指向**，不复制价格表与模型清单）
> 相关技能：`image-agent`（生图）、`video-gen-agent`（视频）、`subagent-caller`（外部模型子代理）、`keyshot-pipeline`（关键镜头三阶段，含 GRS/12AI 分工）、`upstream-model-pricing`（实时目录与人民币计价）
> 核实时间：2026-12-07（各网页入口当日实测 HTTP 可达）。地址会变，**以实时目录与当期页面为准**：本页给的是「该去哪」，具体价格、额度、模型开通状态每次按下面第 4 节的真源现查。

## 1. 一句话分清四类地址

同一家平台有四种不同用途的地址，混用是最常见的错误来源：

| 类别 | 谁在用 | 在本库的真源 | 典型误用 |
|---|---|---|---|
| **网页入口**（官网） | 人：了解平台、找文档、找登录入口 | 本页 | 拿官网地址当 API 基址发请求 |
| **控制台** | 人：登录、建/看 API Key、查额度与定价、看开通状态 | 本页 | 把控制台地址写进脚本的 `baseUrl` |
| **API 基址** | 脚本：真正发 HTTP 请求的地址 | 配置键 `endpoints.*.base-url`（见 `config/registry.json`）+ 代码入口 `tools/lib/platform.mjs` 的 `PLATFORMS` | 把 API 基址当网页地址贴给用户，打开是 404 或一段 JSON |
| **文档站** | 人与脚本：核对字段、上限、开通口径 | 各平台官方文档（下文逐条给入口） | 把文档页当成 API 能直接请求的端点 |

判据只有一条：**要脚本发请求就用 API 基址，要人点开就用网页入口/控制台**。API 基址的主机通常不能当网页打开（GRS 两个 API 主机访问根路径返回 404 就是例子）。

## 2. 12AI（AI 中转网关：OpenAI / Anthropic / Gemini 兼容，后端是 New API）

**是什么**：AI 模型中转平台，对外提供 OpenAI / Anthropic / Gemini 兼容的网关，以及统一异步任务接口。生图、视频与外部子代理三条能力共用同一把 `AI12_API_KEY`；同一把 key 也用于 DSH 的模型 provider。

| 用途 | 地址 | 备注 |
|---|---|---|
| 官网 / 总入口 | https://new.12ai.org/ | 人访问；配置键 `endpoints.ai12.web-url`（环境变量 `AI12_WEB_URL`） |
| 控制台 | https://api.12ai.org/console | New API 控制台：登录、API Key、额度、定价；根路径 https://api.12ai.org/ 打开也是控制台。配置键 `endpoints.ai12.console-url`（`AI12_CONSOLE_URL`） |
| API 基址（默认） | https://cdn.12ai.org | 脚本默认值；配置键 `endpoints.ai12.base-url`（`AI12_BASE_URL`） |
| API 基址（直连） | https://api.12ai.org | CDN 不稳时用（视频脚本 `--direct`）；配置键 `endpoints.ai12.direct-base-url`（`AI12_DIRECT_BASE_URL`） |
| API 文档 | https://doc.12ai.org/docs/… | 按页面分篇，如 `…/docs/api/async-video`、`…/docs/api/minimax-h3`、`…/docs/api/chat-completions` |

**平台特征（与选路相关）**：直连主机 `api.12ai.org` 同时是控制台所在主机，但**根路径 `/` 与 `/console` 是人看的页面，脚本请求一律带 `/v1/...` 等具体路径**，不要把根路径当接口。中转站的价格、模型开通状态与上游 key 的额度会随时段与账号组变化，重复的问题是「文档列出 ≠ 本账号组开通」。

**控制台里两个容易误读的显示**：

- **「默认分组」不是 `default` 组**。建 Key 时不选分组，服务端绑定的是 `auto`（自动路由）；现行计费池全部按厂商划分（`openai-mix` / `google-mix` / `anthropic-mix` / `deepseek-official-discount` …），已无独立 `default` 池。所以模型卡片显示「OpenAI 混合」是 auto 命中 `openai-mix` 的结果，不是选错组（轮询表里没有 `openai-official-discount`，不会落到官方优惠组）。若 Key 绑死单一分组（如 `ClaudeCode-CC`），该组不在轮询表里属正常，价格按该组折算。
- **USD / CNY / 充值价 三档同数值不是 bug**。站内是 1 元人民币充值兑换 1 美元额度（`usd_exchange_rate = 1`、`price = 1`），「充值价」按钮上有官方明文提示「充 ¥1 得 $1 额度」。口径与判据见[上游中转平台模型与人民币计价规范](../通用类/上游中转平台模型与人民币计价规范.md) §2.4 / §2.5。

## 3. GRS（Grsai，图片 / 视频 / 对话模型 API 聚合平台）

**是什么**：图片、视频与对话模型的 API 聚合平台，国内节点与全球节点各一套 API 基址，按次计费。

| 用途 | 地址 | 备注 |
|---|---|---|
| 官网（中文） | https://grsai.com/zh | 人访问；配置键 `endpoints.grs.web-url`（`GRS_WEB_URL`） |
| 官网（英文） | https://grsai.com/ | 同一站点的英文入口 |
| 镜像域名 | https://grsai.ai/ | 同一产品的另一域名，内容一致；配置键 `endpoints.grs.mirror-web-url`（`GRS_MIRROR_WEB_URL`），价格页回退也用它 |
| 控制台 / dashboard | https://grsai.com/zh/dashboard | 登录、API Key、额度、定价。配置键 `endpoints.grs.console-url`（`GRS_CONSOLE_URL`） |
| API 文档 | 控制台内 `/documents/…` | 如 https://grsai.ai/dashboard/documents/gpt-image ；站内链接会以 `grsai.ai/dashboard/...` 形式出现 |
| API 基址（国内节点，默认） | https://grsai.dakka.com.cn | 配置键 `endpoints.grs.base-url`（`GRS_BASE_URL`） |
| API 基址（全球节点备用） | https://grsaiapi.com | 国内节点失败时换；配置键 `endpoints.grs.alt-base-url`（`GRS_ALT_BASE_URL`） |

**两条容易踩的事实**：

- **API 主机不是网页地址**：`grsai.dakka.com.cn` 与 `grsaiapi.com` 访问根路径返回 404，不要把它们贴给用户「去这里看」——看控制台请走 `grsai.com/zh/dashboard`。
- **访问条件不同**：`grsai.com` 需要代理才能访问，`grsai.ai` 不需要。给用户/同事发链接时，**访问受限的一方优先给 `grsai.ai`**（它内部会跳回 `/dashboard/...`，同一套控制台）。本机排障时不要为了「验证能不能开」去发起阻塞性代理探测。

## 4. 真源在哪：本页只登记入口，不复制易变数据

本页是「入口登记」，**不保存价格表、模型清单、额度与开通状态**——这些每期都在变，写进知识库就等于制造第二份必然过期的口径。要它们时按用途现查：

| 要知道什么 | 去哪查（唯一真源） |
|---|---|
| 某模型现在能不能用、单价多少、有什么档位 | `upstream-model-pricing` 的一键拉取（12AI `/api/pricing` + `/api/status`、GRS `/v1/models` + 官网价格页）与 `model_catalog` 实时目录（各脚本的 `--list-models`）；算价口径见[上游中转平台模型与人民币计价规范](../通用类/上游中转平台模型与人民币计价规范.md) |
| 本账号组开通了哪些模型、哪些只是「目录有价」 | 脚本的 `--status` / `--list-models`（如 `ai12_video_call.mjs --status`、`image_call.mjs --list-models`）；要区分「未开通分组」与「管理员未定价的未就绪」用 `upstream-model-pricing` 的状态列（它拿带 key 的 `/v1/models` 做二次交叉过滤） |
| 这把推理令牌累计花了多少钱 | `upstream-model-pricing --token-info`：`GET /api/usage/token/`（`total_used / 500000` = 元）与 `GET /v1/dashboard/billing/usage`（`total_usage / 100` = 元，精度到 ¥0.000001）双源交叉校验。推理令牌访问 `/api/user/self` 会 401，属正常 |
| 某次调用的真实扣费 | 调前后各读一次 `/v1/dashboard/billing/usage` 的 `total_usage`，差值 ÷ 100；台账口径见规范 §4.2「账单差值验真法」 |
| 登录、API Key、余额、充值、定价页 | 两家的控制台（上表） |
| 接口字段、参数上限、错误码 | 各家官方文档（上表） |
| 网页入口本身的地址 | 配置键 `endpoints.<平台>.web-url` / `endpoints.<平台>.console-url`，代码读 `tools/lib/platform.mjs` 的 `PLATFORMS.<平台>.webUrl()` / `.consoleUrl()` |

地址要改时**只改 `config/registry.json`**（`endpoints.*` 键），`config/local.example.json` 与 `config/env.example` 由 `node tools/gen-config-templates.mjs` 重新生成；`PLATFORMS` 的默认值与之保持一致。不要在技能正文、脚本或知识条目里另抄一份网址清单。

## 5. 通道选择与网页入口的关系

- 通道顺位、模型分工、失败兜底（例如生图升维走 12AI、降维走 GRS，banana 系抽风时切 12AI）属于各技能的运行口径，见[image-agent 详细资料](image-agent-详细操作.md)、[video-gen-agent 详细操作](video-gen-agent-详细操作.md)与[图片生成领域地图](图片生成领域地图.md)。
- 本页只解决「找得到人该去的地方」和「分得清 API 基址与网页地址」。遇到**额度不足、key 失效、模型未开通**这三类问题，正确动作是引导人到控制台或按上述真源复核，而不是让脚本反复重试。

## 6. 待核实与边界

- 本页地址于 2026-12-07 实测可达；「默认分组 = auto」与「充 ¥1 得 $1 额度」两条平台行为于 2026-12-09 实测确认。平台改版、换域名后以当期页面为准，届时先改 `config/registry.json` 再回填本页。
- 12AI 文档站按页面分篇，本页只保留已在本库被引用的既有写法，**未逐一核实 `doc.12ai.org` 下每个路径**是否存在。
- GRS 文档位于控制台内 `/documents/…`，本页只登记站内位置与一个示例页，**未整理完整文档目录**。
- 两家平台的账号、密钥、额度数值属个人信息，不进本库；密钥只从环境变量或 git 外的 runtime 配置读取。
