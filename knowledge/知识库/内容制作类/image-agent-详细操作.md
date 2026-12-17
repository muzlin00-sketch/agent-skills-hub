# image-agent 详细资料

> 环境归属：private（自有平台，与任职无关）
> 迁移自原技能正文；实现与历史记录按版本核实，当前流程以技能入口为准。脚本资源仍位于对应技能目录。



# 绘图子代理（Image Agent）

> **相关资料库（所有 agent 共用）**
> - 选型、提示词与执行现已统一为 `image-agent` 技能；领域地图（含关键镜头 CG、抠像、接入路由）：
>   [`../../knowledge/知识库/内容制作类/图片生成领域地图.md`](图片生成领域地图.md)
> - 资料总索引：[`../../knowledge/index.json`](../../index.json)

通过 `scripts/image_call.mjs` 调用 Grsai API 生成图片并下载到本地。接口为异步任务：
`POST {GRS_BASE_URL}/v1/api/generate` → 轮询 `GET {GRS_BASE_URL}/v1/api/result?id=`。
参数逻辑移植自平台生产实现（已验证）。

## 调用命令

```powershell
node "$env:USERPROFILE\.agents\skills\image-agent\scripts\image_call.mjs" -p "提示词" [选项]
```

### PowerShell 注意事项

- 提示词来源 `-p` / `-f` / `--stdin` 三选一；长提示词用管道或文件。
- 含 `$` 的提示词用单引号包裹，避免 PowerShell 变量展开。
- 中文提示词直接写，无需转码。

## 参数速查

| 参数 | 说明 | 典型值 |
|------|------|--------|
| `-p` | 提示词（内联） | 短提示词 |
| `-f` / `--stdin` | 文件/管道读提示词 | 长提示词用这个 |
| `-m` | 模型 | 见模型选择；默认 12AI `gemini-3-pro-image`（以实时 `--list-models` 为准） |
| `-r` | 宽高比 | `1:1` / `16:9` / `9:16` / `4:3` / `3:4` / `21:9` / `2:3` / `3:2`；gpt-image-2 也可传像素 `1024x1024`；`auto` 为自动比例（GRS 原样透传；12AI Gemini 省略字段由上游默认，GPT 系按默认尺寸） |
| `-b` | 背景 | `auto`（默认，不传字段）/ `transparent`（12AI 异步接口实测支持，直出 RGBA 透明 PNG） |
| `-z` | 档位（仅支持档位的模型） | 按型号能力 `512` / `1K` / `2K` / `4K` / `8K` |
| `-o` | 下载目录 | 默认 `./artifacts/images` |
| `--no-download` | 只返回 URL | 不需要本地文件时 |
| `--json` | 结构化输出 | 含 taskId/本地路径/耗时/密钥来源 |
| `-t` | 总轮询超时（秒） | 默认 600 |
| `-q` | 静默 | stdout 只留路径/JSON |
| `--list-models` | 列出可用模型 | 查看白名单与档位字段 |

## 模型选择（历史快照，按当期目录读）

> 型号、价格与默认都以实时 `image_call.mjs --list-models` 为准；当期默认出图是 12AI 的 `gemini-3-pro-image`（见 [技能正文](../../../skills/image-agent/SKILL.md)）。下表是早期实测快照，只用来理解各型号的定位；新增型号按 `-m <id>` 直调，白名单外型号会回查目录推断平台。
>
> **产品世代与 API ID 错位**：Google 产品端的 Nano Banana 系列与 API ID 不是一一对应（`gemini-3.1-flash-image` 是 Nano Banana 2，`gemini-nano-banana-3` 才是 Nano Banana 3）。映射、各代档位与参考图上限、`-preview` 独立渠道口径见 [生图模型选型](生图模型选型.md#google-图片模型产品世代--api-模型-id权威映射)，不要按 ID 数字猜产品名。

| 模型 | 档位 | 定位 |
|------|------|------|
| `gpt-image-2-vip` | `-z` → imageSize（比例按档位查像素表） | 质量最高档，适合成品与转画风 |
| `gpt-image-2` | 无 | 最便宜，批量/成本敏感 |
| `nano-banana-2` | `-z` → imageSize | 快速迭代、批量变体 |
| `nano-banana-pro` | `-z` → imageSize | 照片级人像/风景、复杂版式 |
| `gemini-3.1-flash-image`（12AI，Nano Banana 2） | `-z` → imageSize，支持 `512`/1K/2K/4K | 稳定版仍在架；快速迭代、批量变体 |
| `gemini-3.1-flash-lite-image`（12AI，Nano Banana 2 Lite） | 1K | 轻量低价档 |
| `gemini-nano-banana-2.1`（12AI，Nano Banana 2.1） | `-z` → imageSize，1K/2K/4K | 新一代默认档，多参考图 |
| `gemini-nano-banana-3`（12AI，Nano Banana 3） | `-z` → imageSize，1K/2K/4K/8K | 最新一代；8K 与透明背景（`-b transparent`）已在 12AI 异步接口实测通过 |
| `nano-banana-pro-stable`（12AI 别名） | `-z` → imageSize，1K/2K/4K | 走 GA 稳定版 `gemini-3-pro-image`；`-preview` 是另一条独立渠道 |

`nano-banana` / `nano-banana-fast` 平台侧提交后失败，未列入白名单。
完整模型与价格以平台控制台与实时目录为准。

## 密钥与 Base URL

解析顺序：

- 当前 provider 的密钥环境变量优先：GRS 用 `GRS_API_KEY`，12AI 用 `AI12_API_KEY`。
- 未设置该变量时依次读取 `GRS_ENV_FILE`、`APP_RUNTIME_ENV` 指向的项目 runtime 配置；`runtime.env` 回退只在显式设置 `APP_RUNTIME_ENV` 时生效，代码不再内置默认路径，未设置时不做回退并给出提示；逐文件查找当前 provider 对应键，文件不可读或缺键时继续。
- `GRS_ENV_FILE` 只提供凭据文件回退，不加载文件中的 base URL 等环境设置；`GRS_BASE_URL` 默认 `https://grsai.dakka.com.cn`，12AI 用 `AI12_BASE_URL`，默认 `https://cdn.12ai.org`。文件与环境变量都不应把密钥输出到日志。

> 平台网页入口（官网、控制台、文档在哪）见 [12AI 与 GRS 平台入口](12AI与GRS平台入口.md)；上面这些是脚本发请求用的 API 基址，两者不要混用。

如需独立计费账户，设置 `GRS_API_KEY` 环境变量即可覆盖。

## 调用模式

### 文生图（默认模型）

```powershell
node "$env:USERPROFILE\.agents\skills\image-agent\scripts\image_call.mjs" -p "一只戴画家帽的柴犬，水彩风格"
```

### 指定模型/比例/档位

```powershell
node "$env:USERPROFILE\.agents\skills\image-agent\scripts\image_call.mjs" -m gpt-image-2-vip -p "产品主图，简约高级" -r 16:9 -z 4K --json
```

### 管道输入长提示词

```powershell
Get-Content -Raw prompt.txt | node "$env:USERPROFILE\.agents\skills\image-agent\scripts\image_call.mjs" --stdin -m nano-banana-pro
```

## 结果处理

- 默认下载到 `./artifacts/images/<requestId>/`，stdout 输出本地路径；`--json` 输出 `{ok, requestId, taskId, model, images[], timing, credentialSource}`。
- **扩展名按响应 content-type 决定**：12AI 侧 Nano Banana 系常回 JPEG（`.jpg`），不要写死 `.png`；下游批量脚本按返回的实际文件名取图，用前核一次尺寸与文件头。
- 远程 URL 可能短期失效，优先使用本地文件；下载失败不影响生成结果（返回 URL 并警告）。
- `TASK_TIMEOUT` 时保留 `taskId`，可用同一 taskId 续查。

## Nano Banana 比例与背景控制

- GRS `/v1/api/generate` 的 `nano-banana-pro` 在 `-z 2K` 档固定输出 1536×2752（约 9:16），`-r 3:4` 等非 9:16 比例不生效（官方文档示例仅展示 1:1 + 1K）。
- 需要 3:4/4:3 等非 9:16 比例时，用 12AI 的 `nano-banana-pro-stable` 或 `gemini-3-pro-image`（走 `aspect_ratio` 字段），实测 2K 档 3:4 → 1792×2400。
- 9:16 场景继续用 GRS `nano-banana-pro` 即可。
- **自动比例按通道处理**：GRS `/v1/api/generate` 原生接受 `aspectRatio: "auto"`，封装层原样透传；12AI Gemini 异步接口没有 `aspect_ratio: "auto"` 枚举（会静默剥掉退回 1:1），所以封装层在 12AI Gemini 分支省略该字段（跟随参考图比例，文生图默认 1:1）；12AI GPT 系按默认尺寸处理。完整判据见 [生图模型选型](生图模型选型.md#google-图片模型产品世代--api-模型-id权威映射)。
- **透明背景**：`-b transparent` 时 12AI 请求 `input.background = "transparent"`。2026-12-09 对 12AI `/v1/task/submit` 真调实测：`gemini-nano-banana-3` 与 12AI GPT Image 系返回真实 RGBA 透明 PNG（背景像素 alpha=0，`details` 原样回显 `background: "transparent"`）；12AI 文档站暂未收录该参数，以实测为准。GRS 通道未验证 background，传入会告警忽略。
- **8K 档**：`gemini-nano-banana-3` 传 `image_size: "8K"` 实测返回 8192×8192 大图（`details` 原样回显 `"8K"`）；12AI 文档站暂未收录该型号的 8K 档，以实测为准，接入前用真实请求复核。

## 常见问题

- 超时：默认 600s（`GRS_TIMEOUT_SEC` 或 `-t` 可调）；超时返回 `TASK_TIMEOUT`，任务可能仍在生成，不要盲目重提交。
- 生成失败：任务状态 `failed` 时平台仅返回 "generate failed"，无更多细节；切换模型重试。
- 分辨率：普通 `gpt-image-2` 无档位；VIP 的 `-z` 发送 `imageSize`，比例字符串按脚本 `VIP_PIXELS` 表转换成像素（如 2K + 16:9 → 2048x1152），像素输入原样透传。返回尺寸仍应核验；12AI 使用 `image_size` / `aspect_ratio` 字段。
- 图片质量：gpt-image-2-vip 质量最高，其次 nano-banana-pro；批量/成本敏感用 gpt-image-2。
- 图生图：`-i` 参考图已支持本地文件（自动转 base64 data URL，与平台生产实现一致），
  也接受 data URL / http URL；可多次传多张参考图。

### 生成图角落角标/水印清理（2026-08-10 实测）

- gpt 系生图偶发在画面角落（右下/右上边缘）带半透明 AI 角标/水印；用图生图发"清除角标"类指令
  经常修不掉（模型重画又把角标带回来，实测连试两轮失败）。
- 可行方案：OpenCV inpaint 定点清除——先让识图模型定位角标像素范围（如右下角 x/y 区间），
  生成 mask，`cv2.inpaint(img, mask, 3-5, cv2.INPAINT_TELEA)` 一次清理成功（边缘接缝自然）。
- 中文路径下 `cv2.imread` 会失败，用 `cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)`
  读取、`cv2.imencode(".png", out)[1].tofile(path)` 写入。

### banana 平台抽风切换 12AI（2026-08-10 实测）

- Grsai 平台的 `nano-banana-pro` 偶发被路由成文本模型（报"我只是一个语言模型/无法提供这方面的帮助"），
  连续重试仍失败时，改用 **12AI 平台的 `nano-banana-pro-stable`**：
  `-m nano-banana-pro-stable`（apiName 对齐 GA 稳定版 `gemini-3-pro-image`，密钥走 `AI12_API_KEY`，脚本自动切换平台；12AI 上 `-preview` 与稳定版是两个独立渠道，`-preview` 已于 2026-06-25 官方关停）。
- 12AI 任务偶发下载失败（仅返回 URL）：用
  `Invoke-WebRequest -Uri <url> -OutFile <path>` 手动下载即可，不影响生成结果。
- 平台选择顺序建议（2026-11-30 定）：升维（构图稿/降维稿 → 高质感 CG）用 12AI `gemini-3-pro-image`，通道异常兜底 `nano-banana-pro-stable`；降维/转目标画风用 GRS `gpt-image-2-vip`。banana 系不再作升维默认；型号以实时 `--list-models` 为准，流程见 keyshot-pipeline。
- 评审/分析副本：避免压到 <1MB 的糊图；原图 ≤5MB 直接用原图，仅 >5MB 时允许缩放
  （统一用 `~/.agents/skills/subagent-caller/scripts/prep_review_image.ps1`）。
- 归档卫生：生成图只保留确实使用的版本——定稿复制进 `public/` 即算使用；文档引用路径的
  迭代目录保留；废稿/中间迭代 img-xxx 目录不保留。项目内用
  `tools/cleanup_artifacts.ps1 -Root <artifacts> -DocsDir <docs> -PublicDir <public>`
  清理（先 dry-run 再 `-Apply`）；`$CODEX_HOME/tmp/` 用
  `subagent-caller/scripts/cleanup_tmp.ps1` 定期清理。

## 参数逻辑来源

模型参数映射移植自平台生产实现；接口细节
以 Grsai 官方 Apifox 文档为准（`POST /v1/api/generate`、`GET /v1/api/result`）。
