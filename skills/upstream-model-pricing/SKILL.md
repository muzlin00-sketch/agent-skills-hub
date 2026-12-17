---
name: upstream-model-pricing
description: >
  当需要查询、拉取、核对或对比 12AI / GRS 等上游 AI 中转平台的实时在售模型型号、本账号分组开通情况、
  真实人民币价格（含 billing_expr 阶梯表达式、分组倍率、按次计费与 GRS credits 折算），或做上架前真调探活时使用。
  也用于把上游价换算成下游业务报价前的成本核对。不适用于具体业务项目后台的私有积分定价写入，
  也不适用于本地 GPU 模型的部署与推理成本核算。
scope: universal
---

# 上游中转平台模型与人民币计价

一条命令把上游「真实在售型号 + 本账号能否调用 + 人民币成本价」拉齐，供选型、比价与上架前核验；价格是会变的外部事实，每次都从实时目录取，不背型号表、不背价格表。

## 什么时候用

- 要选型或比价：同一模型在 12AI 与 GRS 的当前人民币价、按 token / 按次 / 按秒的计费形态、缓存读写价。
- 要核对账号能力：目录里列出的模型，本账号分组到底开通没有；换 key、换套餐后重新确认。
- 要上架或接新通道：先跑真调探活，排除「目录在架但实际 404 / 超时 / 维护中」的假在架。
- 要把上游成本折成下游报价：先拿到真实人民币成本，再按业务加成规则另算，不把两件事混在一个数字里。

不适用：业务项目后台自己的积分/套餐定价写入（那是产品定价，不是上游成本）；本地 GPU 模型的显存与折旧核算；只需要某个模型参数说明、不涉及价格与账号状态时。

## 为什么只看 `/v1/models` 或只看 `model_ratio` 一定算错

1. **`/v1/models` 只回答「能调什么」，不回答「多少钱」**：12AI 的价格在 `/api/pricing`，GRS 的 `/v1/models` 连价格都没有；只拉名单会把「不知道多少钱」当成「便宜」。反过来只看价格目录又会把未定价、未挂渠道的模型当成能调（见第 6 条），两边都要取。
2. **12AI 的价格有三种形态**：`billing_mode=tiered_expr` 的模型用表达式给美元绝对单价（`p`/`c`/`cr`/`cc` 的系数就是 USD/百万 token），`quota_type=1` 按次计费用 `model_price`，其余才是老式 `model_ratio` 倍率。只读 `model_ratio` 会把阶梯模型算高十几倍（例如某旗舰 `model_ratio=37.5`，真实阶梯系数却是输入 5、输出 30）。
3. **目录价不是你的价**：还要乘分组综合倍率。模型级 `group_ratio[group]` 已是最终倍率（内含 `group_model_ratio` 与促销），**不能再乘顶层倍率或促销**；没有模型级倍率时才用「顶层 `group_ratio[group]` × 一次折扣」，且 `model_discounts['*']` 与 `promotion.discount` 是同一促销的镜像字段，只能乘一次。
4. **币种口径固定**：`¥ = USD × usd_exchange_rate`，以 `/api/status` 实测值为准。12AI 当前 `usd_exchange_rate = 1`、`price = 1`，即**充 ¥1 得 $1 额度**（1 元人民币兑 1 美元站内额度）：模型详情页右上角 `USD | CNY | 充值价` 三档分别乘 `1` / `usd_exchange_rate` / `price`，所以三档显示同一数值是**正常**，不是漏乘 7.3 的 bug。绝不能凭「美元定价」自行乘 7.3。
5. **GRS 公开页是另一种口径**：官方换算恒等式是 `¥ = credits / 20000`（文本 ¥/百万 token、图像 ¥/次、视频 ¥/秒），页面还有维护中标记；价格页拉不到时只能标「价格未取到」，不能拿 12AI 的价替它编一个。
6. **分组交集非空也不能证明能调**：`/api/pricing` 的 `enable_groups` 与 `auto_groups` 有交集只说明「这个组开了」；管理员未定价或未挂渠道的模型**不会出现在带 API 密钥的 `/v1/models`** 里，调用直接回 400 `model_price_error`（`has not been priced by the administrator yet`）。只有 `/v1/models` 才代表令牌真实可调用集合。

## 默认分组、auto 路由与 1:1 币种

这三条是「密钥明明选的是默认分组，界面却显示 OpenAI 混合、且 USD 与 CNY 同数值」的完整答案，开工前先对齐，否则每个数字都会读错：

- **默认分组 = `auto`，不是 `default` 池**。控制台建 API Key 时不选特定分组，服务端绑定的是 `auto`（自动路由）。现行 14 个计费池（`usable_group`）全部按厂商划分，例如 `openai-mix`（OpenAI 混合 ×0.6）、`openai-official-discount`（OpenAI 官方优惠 ×2.5）、`google-mix`（Google 混合 ×1）、`anthropic-mix`（Anthropic 混合 ×1）、`deepseek-official-discount`（DeepSeek 官方优惠 ×0.7），**已不存在名为 `default` 的独立计费池**。倍率是查证时快照，每次以实时接口为准。
- **auto 只会在 `auto_groups` 轮询表里挑**。GPT 模型通常同时挂 `openai-mix` 与 `openai-official-discount`，但轮询表里**只有 `openai-mix`、没有 `openai-official-discount`**，所以落在 ×0.6 的混合组，命不中 ×2.5 的官方组——界面显示「OpenAI 混合」正是这个机制的结果，不是选错了分组。
- **单分组密钥要单独判**。绑死单一分组（如 `ClaudeCode-CC`）的密钥，它的组可能不在 `auto_groups` 里；这时不能按「交集为空 = 未开通」处理——带密钥的 `/v1/models` 若确认能调，就按该分组（`enable_groups[0]`）折算参考价，并在备注注明「不在 auto_groups，按单分组 X 折算」。
- **`auto_groups` 看不出令牌身份**。`/api/pricing` 的 `auto_groups` 是站点全局的 auto 轮询顺序列表，匿名请求与带 API 密钥请求返回**完全相同**；接口本身不区分单分组令牌与 auto 令牌。
- **令牌真实可调用集合只认带 key 的 `/v1/models`**。带 `Authorization: Bearer <API 密钥>` 的 `GET {base}/v1/models` 返回该令牌真能调用的模型（单分组令牌只回该组模型；`auto` 令牌回 `auto_groups` 并集，且已剔除管理员未定价的模型）。
- **充 ¥1 得 $1 额度**。站内 `$6.00 / 1M` 切到 `CNY` 与「充值价」都显示 `¥6.00 / 1M`，因为平台是 1 元人民币充值兑换 1 美元站内额度（1:1 的真实人民币成本），官方在「充值价」按钮上有明文提示。这不是汇率漏乘。

## 四步标准流程

### ① 实时双源拉取与账号分组交集过滤

先同时拉 12AI（`/api/pricing` + `/api/status` + 带 key 的 `/v1/models`）与 GRS（`/v1/models` + 官网公开价格页），再按任务过滤用途（chat / image / video / audio / embedding）与家族。

12AI 侧要做**两道**判定，缺一道都会漏：

1. **分组交集**：`enable_groups` 是模型开通的厂商池，`auto_groups` 是全局 auto 轮询顺序。交集为空就是**本账号未开通**，调用会回 `No available channel`——这既不是模型下架，也不是密钥坏了。交集有多个时按 `auto_groups` 顺序命中第一个，价格也按该组算，其余可选组只作备注。
2. **`/v1/models` 交叉过滤**：交集非空仍可能调不通。管理员未定价或未挂渠道时，模型在 `/api/pricing` 里照样有目录和倍率，但 `/v1/models` 不返回它，调用回 400 `model_price_error`。所以 `/v1/models` 成功返回且模型不在其中时，一律标 **`未就绪(不在/v1/models)`**，不给「开通」结论。反过来，`/v1/models` 拉不到、返回空数组或 `{"data": null}` 时只能标「开通(未验API)」——接口异常不能当成「整站都没模型」。
3. **优先级**：接口说「能调」压过分组推断。单分组密钥的模型可能不在 `auto_groups` 里，此时按 `enable_groups[0]` 折算并注明来源，不要报「未开通」。

### ② 人民币真价还原

按计费形态分别折算，再乘分组倍率与 `usd_exchange_rate`：

- `tiered_expr`：解析 `tier("base", …)` 与可选的长上下文档；`p/c/cr/cc` 系数即 USD/百万 token，不要 ×2。
- `quota_type=1`：`model_price × 分组倍率 × 汇率`，单位 ¥/次。
- 普通倍率：`model_ratio × (1000000 / quota_per_unit)` 才是 USD/百万 token，再乘分组倍率与汇率；输出价 = 输入价 × `completion_ratio`，缓存读写按 `cache_ratio` / `create_cache_ratio` 派生。

GRS 侧以价格页的 credits 除以 20000 为准；页面直接标的 ¥ 用来交叉校验。拿不到价就标「价格未取到」，不要回退到同名模型的 12AI 价冒充 GRS 价。

### ③ 按需最小请求真调探活

目录在架不等于通道可用。要上架、要跑批量或刚换过 key 时，用 `--probe` 对筛选出的对话模型发一次最小 `POST /v1/chat/completions`，看真实 HTTP 状态码与延迟：

- 探活请求带 `max_tokens: 16`——部分 GPT 系模型要求输出上限不小于 16，低于会被网关判 400，误判成通道坏。
- 404 / `model_not_found` 是无可用渠道，403/401 是权限或密钥，5xx 与超时是上游抖动；三者处置不同，不要把 404 记成「密钥失效」。
- 维护中（GRS 公开页标记）与慢通道即使探活成功也不适合当默认主通道；以延迟与稳定性决定主备，不以单次成功决定。

日常查价不要带 `--probe`：默认零推理开销，只拉目录与价格。

### ③½ 令牌账单与差值验真（`--token-info`）

算价公式可能读错字段，扣费差值是平台自己算出来的结果——两者冲突时以账单为准。推理密钥访问 `/api/user/self` 会 401，但有两个专门对 API 密钥开放的**零成本只读**端点：

| 端点 | 给什么 | 换算 |
|---|---|---|
| `GET {base}/api/usage/token/` | 令牌名称 `name`、`unlimited_quota`、`total_used`、`total_available`、`expires_at` | `total_used / 500000`（`quota_per_unit`）= 累计消耗人民币元 |
| `GET {base}/v1/dashboard/billing/usage` | `total_usage` | `total_usage / 100` = 累计消耗元，精度到小数点后 4 位美分（`¥0.000001` 级） |

**账单差值验真法**：读一次 `before = total_usage` → 发一次已知 token 数的请求 → 再读 `after = total_usage`，`(after - before) / 100` 就是本次调用的真实扣费，精确到 `1e-6` 元。怀疑某模型的分组折扣或缓存计费公式时，用这个方法直接对账，比反推公式可靠。

`--token-info` 只打印脱敏后的令牌名称（首字保留、其余遮蔽）、无限额度状态与累计已用金额，**绝不打印任何密钥字符或敏感标识**；两个端点的结果会自动交叉校验，不一致时提示以 `/v1/dashboard/billing/usage` 为准。

### ④ 同代相对定档与双渠道比价决策

价格只回答「多少钱」，选型还要回答「值不值」：

- **同代横向比**：同一家族同一世代内比位置（旗舰 / 次旗舰 / 中端 / 最低端），跨代不拿档位当等级；新代常比旧代便宜，「贵 = 强」「新 = 贵」两条直觉都会翻车。
- **计费形态先对齐**：按 token 与按次/按秒不可直接比单价；先按真实用量估一次总成本（输入、输出、缓存命中、单次/秒数），再比。
- **双渠道同模型比价**：12AI 与 GRS 有同名模型但价格、分组与兼容协议不同；先确认协议与参数能对上，再比人民币成本，最后按稳定性定主备。比价结论按当期实测，不写进技能当固定路由。
- **Google 图片模型的世代与渠道要单独对账**：产品端叫 Nano Banana 系列、API 端混用 `gemini-*-image` 与 `gemini-nano-banana-*`，产品世代与 API ID 版本号错位（`gemini-3.1-flash-image` 是 Nano Banana 2，`gemini-nano-banana-3` 才是 Nano Banana 3），不要按 ID 数字判新旧。同一渠道的 `-preview` 与正式版是两条独立计费、独立上游池的模型 ID，价格分开读、不合并；官方关停 preview 不等于稳定版下架。映射与各代状态见[生图模型选型](../../knowledge/知识库/内容制作类/生图模型选型.md#google-图片模型产品世代--api-模型-id权威映射)。

## 命令行

入口：[fetch_upstream_pricing.mjs](scripts/fetch_upstream_pricing.mjs)。默认只拉目录与价格，零推理请求：

```bash
# 全平台对话模型人民币总表（默认 kind=chat）
node skills/upstream-model-pricing/scripts/fetch_upstream_pricing.mjs --kind chat

# 只看某一家族 / 显式指定 12AI 计费分组
node skills/upstream-model-pricing/scripts/fetch_upstream_pricing.mjs --family deepseek
node skills/upstream-model-pricing/scripts/fetch_upstream_pricing.mjs --provider ai12 --group openai-mix

# 图片按次、视频按秒；--markup 多算一列含加成参考价
node skills/upstream-model-pricing/scripts/fetch_upstream_pricing.mjs --kind image --markup 1.2
node skills/upstream-model-pricing/scripts/fetch_upstream_pricing.mjs --kind video

# 上架前真调探活（会产生少量调用费用）；结构化输出给下游脚本
node skills/upstream-model-pricing/scripts/fetch_upstream_pricing.mjs --kind chat --probe
node skills/upstream-model-pricing/scripts/fetch_upstream_pricing.mjs --json > pricing.json

# 零推理查看当前 API 密钥（推理令牌）：脱敏名称 / 无限额度 / 累计已用人民币
node skills/upstream-model-pricing/scripts/fetch_upstream_pricing.mjs --kind chat --token-info
```

- 地址与密钥读本仓 `tools/lib/config.mjs` / `tools/lib/platform.mjs` / `tools/lib/provider_keys.mjs`，不在命令里贴域名或 key。
- 12AI 主地址失败会回退配置键 `endpoints.ai12.direct-base-url`；GRS 价格页失败会回退镜像域 `endpoints.grs.mirror-web-url`。
- `--fixture-dir` 只给离线测试用：提供 `ai12-pricing.json` / `ai12-status.json` / `ai12-models.json` / `ai12-token-usage.json` / `ai12-billing-usage.json` / `grs-models.json` / `grs-models.html` 即可零网络验证全部算价与交叉过滤分支；缺哪个就跳过对应校验，不把「没验证」当成「未就绪」。
- `--probe` 默认最多探活 20 个模型（`--probe-limit <N>` 可调），避免无意中把上百个模型全刷一遍；12AI 探活遇到主基址网络错误会回退直连端点。
- `--json` 时结果走 stdout、日志与探活进度走 stderr，便于管道处理。
- `--token-info` 可与任意 `--kind` 组合；它只查令牌账单，不筛模型、不发推理请求。

## 输出怎么读

- 表头先给 `usd_exchange_rate` / `price` / `pricing_version` 与 `auto_groups`，并直接写明「默认分组 = auto」「充 ¥1 得 $1 额度」：价格口径不先对齐，后面每个数字都不可信。
- 状态列 `开通` / `未开通` / `开通(未验API)` / `未就绪(不在/v1/models)` / `未知`：`未开通` 是分组没覆盖；`未就绪` 是目录有价但管理员未定价或未挂渠道（**看着开通、其实调不通**，最容易被漏掉）；`开通(未验API)` 是没拿到 `/v1/models` 清单（含拉取失败、空数组、`{"data": null}` 等接口异常），只能按分组推断；`未知` 是没读到密钥，此时价格只是公开目录参考价。
- 单分组密钥的条目会带备注「不在 auto_groups，按单分组 X 折算」：这是接口确认能调、而它的组不在自动轮询表里的正常情况，不是异常。
- `¥输入/M`、`¥输出/M`、`¥缓存读/M` 是 ¥/百万 token；按次模型显示 `¥x/次`，视频显示 `¥x/秒` 并在备注列分辨率档位。
- 备注列的长上下文阶梯价、缓存写价、其他可选分组、GRS 维护中与「不在 /v1/models」都是决策信息，不要只看首列数字。
- `--token-info` 段落给令牌脱敏名称、额度状态与两路累计金额；两路不一致时会提示以美分口径为准。

## 边界与降级

- 上游目录、分组、促销与价格随时会变；本文与脚本只固定算法，不固定数值。数字与页面冲突时以当期实时接口为准，并回写知识库的口径说明。
- 12AI 只有 `/api/status` 给出汇率与配额基准；拿不到时脚本按 New-API 默认值折算并在输出里标「未取到」，不把默认值伪装成实测值。
- GRS 价格页是 Next.js SSR 页面，结构改版会让解析落空：此时保留 `/v1/models` 在架状态、价格标「价格未取到」，不崩溃、不编造；需要时更新解析器并补离线 fixture。
- 探活成功只证明「这一次打通」，不代表配额充足或长期稳定；生产主备按多次观测与业务容忍度决定。
- 账号、key、额度属个人信息，只从环境变量或 git 外的 runtime 配置读取，不进技能正文、日志与仓库；`--token-info` 只输出脱敏名称（首字符 + 固定掩码）与金额，不显示令牌字数或其它可识别信息。

## 资料

- [上游中转平台模型与人民币计价规范](../../knowledge/知识库/通用类/上游中转平台模型与人民币计价规范.md)：完整算价公式、字段含义、探活判据与排障清单。
- [12AI 与 GRS 平台入口](../../knowledge/知识库/内容制作类/12AI与GRS平台入口.md)：官网、控制台、API 基址与文档入口的登记与边界。
- 下游调用：生图与视频通道见 [image-agent](../image-agent/SKILL.md) 与 [video-gen-agent](../video-gen-agent/SKILL.md)。
