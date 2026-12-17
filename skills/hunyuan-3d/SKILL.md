---
name: hunyuan-3d
description: >
  腾讯云混元 3D（TokenHub Hy3D 3.6 等）异步生成技能子代理——用于单图或多视角图生 3D、文生 3D、白模与 PBR 纹理资产生成、任务续查及模型包（GLB/OBJ/FBX/STL/USDZ）下载。用户点名混元 3D / Hy3D / TokenHub 图生 3D，或需要生产级可调面数（最高 200 万面）与高分辨率贴图（2k/4k/8k）的独立 3D 模型生成时使用；Blender 视口内直接交互建模、材质编辑或场景摆放走 blender-mcp，普通 2D 出图走 image-agent。
scope: work
---

# 混元 3D 生成技能子代理（TokenHub Hy3D 3.6）

通过腾讯云大模型服务平台 TokenHub 调用混元 `hy-3d-3.6` 等**异步 3D 任务接口**（`POST /v1/api/3d/submit` 提交 → `POST /v1/api/3d/query` 轮询 → 下载模型与预览图），**不是** OpenAI `chat/completions` 对话模型，不走 `sub_call.mjs`。

官方协议基准：`https://cloud.tencent.com/document/product/1823/141364/`（Hy3D 3.6 调用指南，2026-12-11 更新版）。

接口字段、站点与错误码、国际站域名差异及本机脚本已知偏差，登记在 [TokenHub Hy3D 接口登记](references/tokenhub-api.md)（2026-12-14 只读核对，附官方链接与页面日期）。

## 决策点与参数取舍

1. **先确认外发与计费范围**：TokenHub Hy3D 按成功任务扣减积分（后付费日结；2026-12-08 起分档：`Geometry` 25～30、`Normal` 45～65 积分/次，1 积分 = ¥0.12，折合约 ¥3～¥7.8；实际以控制台账单为准），并发额度默认 3。提交本地图片会把图片编码上传至腾讯云服务端——动手发真实请求前，先用 `--dry-run` 核对参数与凭据来源，并确认该素材允许外发及当次计费范围。
2. **输入模式三选一（服务端硬互斥）**：
   - **单图本地直传**（`-i <本地图>`）：脚本自动按纯 base64 填入 `image_base64`（jpg/jpeg/png/webp，单边分辨率 128～5000；官方「大小≤6m（base64 编码后会大 30% 左右）」的 6MB 归属有歧义，原图接近 4.5MB 时优先改用下方的 `--image-url` 模式）。
   - **单图或多视角 URL**（`--image-url <正视图URL>`，可选配多个 `--view <视角>=<URL>`）：远端图片 ＜10MB；多视角模式下 `--image-url` 固定充当正视图，`--view` 至少再给 1 个其他视角（`back` / `left` / `right` / `top` / `bottom` / `left_front` / `right_front`，每视角限 1 张 jpg/png）。官方 `multi_view_images` 只接收 URL，本地多视图需先放到可达对象存储（如 COS）再传 URL；免费临时寄存、正背映射、失败不重提与链接隐私的实测登记见 [临时寄存登记](references/temporary-hosting.md)。
   - **纯文本生成**（`-p` / `-f` / `--stdin`）：中文正向提示词 ≤1024 字符，不可与图片同时传入。`--style`（`qinghuaci` / `china_style` / `sculpture` / `cartoon` / `cyberpunk`）仅在纯文本模式下可用，图生 3D 传入会被服务端拒绝。
   - 输入参考图越干净（主体完整、无杂乱背景遮挡、T-pose/A-pose 或标准三视图对齐、光照均匀无死黑投影），几何背面补全与贴图固有色越稳；背景复杂时可先用 `matting-quick-call` 去背景。
3. **几何与贴图档位选择**：
   - `--generate-type Normal`（默认，带纹理）vs `Geometry`（纯白模）：只要后续自己拓扑重绘或只做 Blender 白模卡位（Layout），选 `Geometry` 更省积分且更快；`Geometry` 模式下所有贴图开关均不生效。
   - 面数 `--face-count`（范围 `1000`～`2000000`，服务端默认 `2000000`）：影视高模或 3D 打印保留高面数；进游戏引擎或 Blender 实时视口建议显式压低面数（如 `30000`～`300000`），确需严格卡面数时加 `--face-strict`。
   - 贴图与光照（仅 `Normal`）：进 DCC/引擎打光渲染时优先开 `--pbr` 并**保持默认不烘焙光影**（去除原图光影出固有色贴图）；若只做免打光静态展示、希望外观尽量贴近原图光影才开 `--bake-lighting`。`--tex-res` 支持 `2k` / `4k`（默认）/ `8k`；`--ao-strength`（`0`～`1`）仅在「多视角 + Normal」下合法，单图传入会被拒绝。
   - 导出格式 `--result-format`：不传时 `Normal` 默认同时返回 `obj`（zip 包）与 `glb`，`Geometry` 默认返回 `glb`；传 `fbx` / `stl` / `usdz` 时服务端只返回该单一格式（3D 打印选 `stl`，绑骨进引擎常选 `fbx` 或直接用默认 `glb`）。

## 调用、中断恢复与凭据隔离

入口：[hy3d_call.mjs](scripts/hy3d_call.mjs)（已登记入 `tools/registry.json` 与 `config/registry.json`）。

```powershell
# 1. 离线预检：校验参数互斥与图片体积、查看命中凭据来源（零网络请求、零扣费、不回显任何密钥字符）
node "$env:USERPROFILE/.agents/skills/hunyuan-3d/scripts/hy3d_call.mjs" -i ./front.png --pbr --tex-res 4k --face-count 200000 --dry-run

# 2. 检查本机凭据是否就绪（只报来源标签，不输出密钥或掩码）
node "$env:USERPROFILE/.agents/skills/hunyuan-3d/scripts/hy3d_call.mjs" --auth-where

# 3. 正式提交并轮询下载（产物默认落 outputs.model-3d 或 ./artifacts/hy3d/<taskId>/）
node "$env:USERPROFILE/.agents/skills/hunyuan-3d/scripts/hy3d_call.mjs" -i ./front.png --pbr --tex-res 4k --face-count 200000 --json

# 4. 超时或中断后续查已有任务（24 小时内有效，不重新提交、不重复扣积分）
node "$env:USERPROFILE/.agents/skills/hunyuan-3d/scripts/hy3d_call.mjs" --query <taskId> --json
```

- **凭据按需延迟解析（绝不入库、绝不回显）**：统一对应配置键 `secrets.tokenhub.api-key` 与基址键 `endpoints.tokenhub.base-url`（国内站默认 `https://tokenhub.tencentmaas.com`，两站密钥不可混用；国际站可加 `--intl`，但官方两份文档对国际站域名写法不一致，接入前用 `--base-url` 显式指定，见 [接口登记](references/tokenhub-api.md)）。解析顺序为：环境变量 `TOKENHUB_API_KEY`（兼容别名 `TENCENT_TOKENHUB_API_KEY` / `HY3D_API_KEY`）→ 本机 DPAPI 凭据库 `tokenhub/api-key` → `~/.codex/tokenhub.key` → 配置键 `runtime.env-file`（`APP_RUNTIME_ENV`）显式指向的外部环境文件。`--help`、`--list-models` 与参数校验阶段不读取凭据。
- **用户本地无回显录入**：不要让用户在对话中发送 API Key。引导用户在本机终端自行运行 `node ~/.agents/skills/hunyuan-3d/scripts/hy3d_call.mjs --auth-store vault`（Windows DPAPI 加密落盘，输入过程无回显），或设置当前用户环境变量 `TOKENHUB_API_KEY`。子账号若无法创建密钥，需主账号授予 `QcloudTokenhubFullAccess` 策略。
- **防重复扣费**：一旦 `/v1/api/3d/submit` 返回 `id`，脚本立即写入 `<localReqId>.pending.json`（含 `taskId` 与 `resume` 命令）。本地超时、断网或进程中断不代表云端任务取消，恢复时一律用 `--query <taskId>` 续查，确认 `status=failed` 前不要重复提交。若提交根本**没拿到 `id`**（网络层 `fetch failed`、无 `request_id`），官方没有幂等键、任务列表或按请求号反查接口，盲重试可能重复建任务并重复计费：先排除本机网络/代理/DNS/证书，再核对控制台用量与账单，确认没建任务后才提交一次。

## 验收与下游衔接

- **最低可接受线**：下载文件非空、预览图主体比例与输入参考一致、无严重断肢/悬浮碎块或背面坍塌；带贴图资产在无环境光烘焙下无明显死黑阴影块。
- **理想线**：导入 Blender（可配合 [`blender-mcp`](../blender-mcp/SKILL.md) 导入 `.glb` / `.fbx` 并用 `get_scene_info`、`look` 核对多角度）确认世界尺寸、朝向、贴地原点、法线朝向与 PBR 通道连接正常。用户明确要求特定面数、拓扑或快速草模时，以当次要求为准。
