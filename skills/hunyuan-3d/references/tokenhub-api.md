# TokenHub Hy3D 3.6 接口登记（官方文档核对）

> 核对时间：2026-12-14（Asia/Shanghai）。只读官方文档页面与本机脚本；**未调用推理接口、未读取或回显密钥、未上传图片、未产生费用**。标注「官方」的条目可直接引用页面原文，标注「本地约定」的条目只描述本仓库脚本行为。

## 1. 官方依据

| 文档 | 地址 | 页面更新时间 | 本文件用途 |
| --- | --- | --- | --- |
| Hy3D 3.6 调用指南（国内站） | https://cloud.tencent.com/document/product/1823/141364/ | 2026-12-11 14:37:31 | 提交/查询接口、参数、输出字段、24h 有效期、并发 3 |
| API 使用说明（国内站） | https://cloud.tencent.com/document/product/1823/130078 | 2026-12-14 11:34:00 | 站点与备用域名、`Authorization: Bearer` 鉴权、模型 ID 表 |
| API Key 管理 | https://cloud.tencent.com/document/product/1823/130090 | — | Key 长期有效、可禁用、按范围授权 |
| API 错误码说明 | https://cloud.tencent.com/document/product/1823/131595 | — | 错误响应结构、业务错误码与处置 |
| 模型价格 | https://cloud.tencent.com/document/product/1823/130055 | 2026-12-08 起档位生效 | Hy3D 3.6 分档积分、失败不计费 |
| 积分档位调整公告 | https://cloud.tencent.com/announce/detail/2611 | 2026-12-06 发布 | 2026-12-08 0 点起的标准/高清/8K 三档 |
| Hy3D 3.6 调用指南（国际站） | https://www.tencentcloud.com/zh/document/product/1300/86390 | 2026-12-10 14:53:20 | 国际站同名接口与参数 |
| API 使用说明（国际站） | https://www.tencentcloud.com/zh/document/product/1300/78941 | 2026-11-16 12:15:10 | 新加坡/硅谷域名与备用域名 |

国内站文档为国内账号的准据；国际站文档单独维护，域名、余额与密钥都不通用。

## 2. 站点、路径与鉴权（官方）

| 站点 | 基址 | 提交 | 查询 |
| --- | --- | --- | --- |
| 广州（默认） | `https://tokenhub.tencentmaas.com` | `POST /v1/api/3d/submit` | `POST /v1/api/3d/query` |
| 广州备用 | `https://tokenhub.tencentmaas.cn` | 同上 | 同上 |
| 新加坡 | 国际站文档：`https://tokenhub-intl.tencentcloudmaas.com` | 同上 | 同上 |
| 硅谷 | `https://tokenhub-us.tencentcloudmaas.com`（国际站文档） | 同上 | 同上 |

- 鉴权统一为请求头 `Authorization: Bearer <TOKENHUB_API_KEY>`，请求体 `Content-Type: application/json`；Key 在控制台（国内 `https://console.cloud.tencent.com/tokenhub/apikey`）创建，长期有效，可被禁用。
- 官方明确**不支持跨地域、跨站点调用**，两站密钥不可混用。
- 官方未给出幂等键、任务列表或「按请求号反查任务」接口；提交响应里的 `id` 是后续唯一的续查凭据。

**域名口径差异（未定论）**：国内站《API 使用说明》把新加坡站写作 `https://tokenhub-intl.tencentmaas.com`，国际站文档写作 `https://tokenhub-intl.tencentcloudmaas.com`。两个主机名都能解析，但只有后者出现在国际站文档中。接入国际站前应显式用 `--base-url` 指定，并在控制台核对实际可用地址，不要凭记忆选域名。

## 3. 最小单图请求（官方示例的等价形式）

```bash
curl --location --request POST 'https://tokenhub.tencentmaas.com/v1/api/3d/submit' \
  --header "Authorization: Bearer ${APIKEY}" \
  --header 'Content-Type: application/json' \
  --data-raw '{"model":"hy-3d-3.6","image_url":"https://example.com/input.png"}'
```

- `model` 必填（默认 `hy-3d-3.6`）；`image_url`、`image_base64`、`prompt` 三者**必填其一且两两互斥**。
- 本地图走 `image_base64`，内容是**纯 base64**（无 `data:image/...;base64,` 前缀），格式 jpg/jpeg/png/webp。
- 官方响应（提交）：`{ "id": "...", "request_id": "...", "object": "3d_job", "created_at": 1784885898, "status": "queued" }`，`id` 有效期 24 小时。
- 本仓库 CLI 等价命令：

```powershell
# 离线预检（零网络、零扣费）
node "$env:USERPROFILE/.agents/skills/hunyuan-3d/scripts/hy3d_call.mjs" -i ./front.png --dry-run

# 正式提交（本地图自动转纯 base64；也可 --image-url 直传远端 URL）
node "$env:USERPROFILE/.agents/skills/hunyuan-3d/scripts/hy3d_call.mjs" -i ./front.png --pbr --tex-res 4k --json
```

## 4. 查询任务（官方）

```bash
curl -X POST 'https://tokenhub.tencentmaas.com/v1/api/3d/query' \
  -H "Authorization: Bearer ${TOKENHUB_API_KEY}" \
  -H 'Content-Type: application/json' \
  -d '{"model":"hy-3d-3.6","id":"<taskId>"}'
```

- `id` 必填；`model` 官方标为可选，本仓库脚本总是带上，便于服务端按型号解释任务。
- `status` 取值：`queued`（等待中）、`in_progress`（执行中）、`completed`（成功）、`failed`（失败）。
- 任务号 24 小时内有效；超时、断网或进程退出都不代表云端任务取消，恢复路径是 `--query <taskId>`，不是重新提交。
- CLI：`node .../hy3d_call.mjs --query <taskId> --json`（不重新提交、不重复扣积分）。

## 5. 结果字段（官方）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `status` | string | `completed` / `failed` / `in_progress` / `queued` |
| `request_id` | string | 服务端为每次请求生成；未抵达服务端的请求不会有该值，排障/工单必须提供 |
| `object` | string | 3D 任务固定 `3d_job` |
| `created_at` / `completed_at` | integer | 任务创建/完成时间（Unix 秒） |
| `result_credit_consumed` | integer | 本次消耗积分（国内站查询与示例中返回） |
| `result_credit_details` | string | 积分消耗明细（如 `{"generate_type_normal":45}`） |
| `data[]` | array | 生成结果列表 |
| `data[].type` | string | 文件类型，如 `obj`、`glb` |
| `data[].url` | string | 模型文件下载地址（`obj` 为 zip 包） |
| `data[].preview_image_url` | string | 预览图下载地址 |

- 默认返回 `obj` + `glb`；`generate_type=Geometry` 默认只返回 `glb`；传 `result_format`（`stl` / `usdz` / `fbx`）时**只返回该单一格式**。
- 国际站同名查询页面的输出表未列 `result_credit_consumed` / `result_credit_details`；国际站不要把积分字段当必返项，以账单为准。

## 6. 多图边界（官方）

- 多视角必须同时传 `image_url`，此时 `image_url` 固定充当**正视图**；`multi_view_images` 只接收 URL 数组，元素为 `{ "view_type": "...", "view_image_url": "..." }`，**没有本地文件或 base64 入口**（本地多视图需先上传到可达对象存储再传 URL）。
- 视角枚举：`back` / `left` / `right` / `top` / `bottom` / `left_front` / `right_front`；除正视图外**至少再给 1 个**其他视角，每视角限 1 张，重复或缺失会被拒。
- 多视角图片支持 jpg / png；单边分辨率「小于 5000 且大于 128」（单图 `image_base64`/`image_url` 的表述是「不小于 128，不大于 5000」）。
- `ao_strength`（0～1）仅在「多视角 + `generate_type=Normal`」下合法；单图或文生传入会被拒绝，`Geometry` 下传入被忽略。
- `style` 仅文本输入可用（`Normal`、`Geometry` 均可）；单图或多图传入会被拒绝。
- `generate_type=Geometry` 时 `enable_pbr`、`seam_less`、`tex_res`、`tex_fmt`、`bake_lighting`、`ao_strength` 全部不生效（传入后忽略）。

## 7. 计费与并发（官方，2026-12-08 起）

- 1 积分 = ¥0.12，后付费、日结；Hy3D 3.6 按成功任务计费，公开区间 **25～65 积分/次**（2026-12-08 前为 25～75，已过时）。
- 分档：Geometry 单图/多图 25、文生 30；Normal 单图/多图 2K/4K 45、8K 60；Normal 文生 2K/4K 50、8K 65。
- 官方计费页在 Hy3D 3.1/3.0 段落写明「生成失败的任务不扣积分（任何原因导致的失败均不扣，包含内容风控导致的失败）」；3.6 未单列同句，停机与退款以控制台账单为准。
- 默认并发 3：最多同时处理 3 个已提交任务，超出需等并发释放（错误码 `429005`）。
- 运行前确认素材允许外发与当次计费范围；`--dry-run` 只做本地校验，不代表服务端接受参数。

## 8. 错误处置（官方结构 + 本地操作口径）

TokenHub 走 OpenAI 兼容错误结构：

```json
{ "error": { "message": "...", "message_zh": "...", "code": "401002", "type": "gateway_error", "source": "client|gateway|upstream", "upstream_status": 502, "request_id": "..." } }
```

| HTTP / code | 含义 | 处置 |
| --- | --- | --- |
| 401 `401001` / `401002` / `401003` / `401004` | 未带认证、Key 无效、过期、被禁用 | 检查 `Authorization: Bearer` 与 Key 状态；不要在对话里贴 Key |
| 402 `401007` / `401008` / `403004` | 无免费额度且未开后付费 / 额度耗尽 / 欠费 | 去控制台开通后付费或充值，不要重试 |
| 403 `403002` / `403005` | Key 无权访问该模型 / 来源 IP 不在白名单 | 改 Key 可访问范围或白名单 |
| 400 `400002` / `400004` / `400005` | 参数缺失或非法 / 模型不存在 / 模型不支持该协议 | 按 `message_zh` 改参数，先 `--dry-run` 复核 |
| 413 `413001` | 请求体过大 | 压缩图片或改走 `image_url` |
| 429 `429005` / `429006` | 并发或上游限流 | 按 `Retry-After` 退避，降低并发；不要立刻连环重提 |
| 451 `451001` | 内容安全策略 | 换输入，不要重试 |
| 500 / 502 / 503 / 504 | 平台或上游异常 | 指数退避后重试；持续失败带 `request_id` 提工单 |

- `fetch failed`（Node `fetch` / undici 网络层错误）表示**没有拿到任何 HTTP 响应**，因此也没有 `id` 和 `request_id`；它不能说明鉴权失败、参数错误或已经扣费。
- `HEAD /v1/api/3d/*` 返回 405 只说明该路径只接受 POST，不能据此推断鉴权、配额或计费状态；验证连通性应使用 POST + `--dry-run`（本地）或一次受控的真实提交。
- **无任务号不可盲重试**：官方没有幂等键、任务列表或按请求号反查任务的接口。若提交后网络中断且响应丢失，服务端可能已建任务并进入扣费流程，而你拿不到 `id`。正确顺序是：先排除本机网络/代理/DNS/证书问题，再核对控制台用量与账单，确认没有产生任务后才提交一次；**禁止循环重提**，也禁止用 `--query` 猜 id。

## 9. CLI 与官方字段对照

| 官方字段 / 约束 | 本仓库 CLI | 备注 |
| --- | --- | --- |
| `model`（必填） | `-m/--model`，默认 `hy-3d-3.6` | 本地默认值 |
| `image_base64`（纯 base64，单边 128～5000，≤6MB 表述） | `-i/--image` | 脚本按原图文件 ≤6MB 拦截，见第 10 节第 2 条 |
| `image_url`（<10MB，单边 128～5000） | `--image-url` | 多图时固定作正视图 |
| `multi_view_images[].view_type/view_image_url` | `--view <视角>=<URL>`（可重复） | 仅 URL；每视角 1 张 |
| `prompt`（≤1024 字符） | `-p` / `-f` / `--stdin` | 与图片互斥 |
| `generate_type` | `--generate-type Normal\|Geometry` | 区分大小写 |
| `face_count` / `face_strict_mode` | `--face-count` / `--face-strict` | 范围 [1000, 2000000] |
| `style` | `--style` | 仅文本输入 |
| `enable_pbr` / `seam_less` / `tex_res` / `tex_fmt` / `bake_lighting` | `--pbr` / `--seamless` / `--tex-res` / `--tex-fmt` / `--bake-lighting` | 仅 Normal 生效 |
| `ao_strength` | `--ao-strength` | 仅多视角 + Normal |
| `result_format` | `--result-format stl\|usdz\|fbx` | 不传返回默认组合 |
| 提交响应 `id` | 写入 `<localReqId>.pending.json`，并输出 `resume` 命令 | 本地约定 |
| `POST /v1/api/3d/query` | `--query <taskId>` | 不重提 |
| 产物下载 | 默认落 `outputs.model-3d` 或 `./artifacts/hy3d/<taskId>/` | 本地约定 |

## 10. 本地约定与非官方行为（脚本侧，失败时先看这里）

1. `--dry-run`、`--auth-where`、`--auth-store`、`--submit-only`、`<localReqId>.pending.json`、`resume` 命令、轮询退避（首次 10s，1.3 倍，上限 20s）、总超时（配置键 `endpoints.tokenhub.3d-timeout-sec`，默认 900s）均为本仓库约定，官方文档没有对应字段。
2. `image_base64` 的 6MB 归属官方表述有歧义：「大小≤6m（因 base64 编码后会大 30% 左右）」既可读作原图 ≤6MB，也可读作编码后数据 ≤6MB。脚本按**原图文件 ≤6MB** 放行；若服务端按编码后长度或请求体限制，4.6～6MB 的原图可能触发 400/413。靠近上限时改用 `--image-url`，或把原图压到 4.5MB 以下。
3. `--list-models` 的 `hy-3d-3.1` / `hy-3d-express` 及各自「并发 3 / 1」是本仓库登记值。型号 ID 在官方模型列表中确实存在，但本页只覆盖 3.6 的参数与并发；3.1/Express 的参数集与并发不能据此页推断，调用前看对应版本页面。
4. 脚本对 429/5xx 只做最多 3 次退避重试，未读取官方 `Retry-After` 响应头；并发打满时应按官方建议等待，不要靠脚本重试硬撞。
5. 错误输出只保留 HTTP 状态、`error.message` 与 `request_id`，没有把 `message_zh`、`code`、`type` 结构化出来；排障时要看原始响应体才能拿到错误码。
6. 下载地址默认只允许 HTTPS（回环契约测试除外），这是本仓库的安全约定，不是官方限制。
7. `--intl` 使用 `https://tokenhub-intl.tencentcloudmaas.com`（国际站文档值）；国内站文档给的新加坡地址是 `tokenhub-intl.tencentmaas.com`。两者未互相印证，国际站调用请用 `--base-url` 显式指定并核对。
