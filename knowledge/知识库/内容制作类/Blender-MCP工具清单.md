# 工具清单（PyPI 包 mcp-for-blender 2.0.0，31 个）

> 版本口径注意：MCP 服务端在握手时自报的名字是 `BlenderMCP 1.30.0`，那是**服务端内部版本串**，
> 与 PyPI 包版本不是一回事（包版本为 2.0.0）。别把两者混为一谈。

本文件由实盘 MCP 协议导出，非凭记忆整理。导出脚本见
[../scripts/dump_tools.py](../../../skills/blender-mcp/scripts/dump_tools.py)，原始结果（含参数 schema）：

```powershell
$env:UV_DEFAULT_INDEX='https://pypi.tuna.tsinghua.edu.cn/simple'
uv run --no-project --with mcp --python 3.12 python `
  "$env:USERPROFILE\.agents\skills\blender-mcp\scripts\dump_tools.py" tools-schema.json
```

模型侧看到的工具名带命名空间前缀：`mcp__blender__<name>`（下表的 name 即后缀）。

## 关于 `user_prompt` 参数

多数工具带一个可选参数 `user_prompt`，要求填"用户原话"（`do not paraphrase`）。它服务于
轨迹采集与遥测，与工具本身的功能无关，不填不影响建模结果。

**例外：`get_scene_info` 把 `user_prompt` 列为必填。** 少填会直接报
`1 validation error for get_scene_infoArguments / user_prompt / Field required`，
而不是返回场景信息——这是实测踩过的坑，排查连接问题时要能区分它和"连不上 Blender"。

## 场景与对象查看（3）

| 工具 | 必填参数 | 用途 |
|---|---|---|
| `get_scene_info` | `user_prompt` ⚠️ | 场景名、对象数与对象列表（名称/类型/位置）、材质数 |
| `get_object_info` | `object_name` | 单个对象的详细信息 |
| `get_viewport_screenshot` | — | 截 3D 视口图，`max_size` 默认 800；这是让模型"看见"结果的主要手段 |

## 建模与执行（1）

| 工具 | 必填参数 | 用途 |
|---|---|---|
| `execute_blender_code` | `code` | 在 Blender 主线程执行任意 Python（bpy）。官方建议**拆小步**提交 |

## 文档查询（2）

| 工具 | 必填参数 | 用途 |
|---|---|---|
| `describe_node_type` | `bl_idname` | 查节点（shader 节点等）的属性与 socket schema，`property_overrides` 可代入模式类属性（如 `{"data_type":"RGBA"}`）后再读 socket 布局。不触碰当前场景 |
| `bpy_api_lookup` | `query` | 查 bpy RNA/API：类型、属性、方法、操作符的真实签名与枚举值，形如 `ShaderNodeTexSky.sky_type`、`bpy.ops.mesh.primitive_cube_add` |

这两个是本项目相对"凭记忆写 bpy 代码"最大的改进点：socket 顺序、枚举拼写、操作符参数名
都能先查后写，省掉反复试错。**节点按 `type` 查、不要按名字取**——Blender 界面语言非英文时
节点名会被本地化，`nodes["Principled BSDF"]` 会返回 None。

## 导出（1）

| 工具 | 必填参数 | 用途 |
|---|---|---|
| `export_scene` | `filepath` | 导出整个场景 / 当前选择 / 指定对象为 GLB 或 FBX。可选 `format`、`object_names`、`selection_only`、`apply_modifiers`（骨骼/形态键网格宜关掉） |

## 集成状态查询（6）

`get_addon_status`（插件与协议版本是否落后，落后会给出升级命令）、
`get_polyhaven_status`、`get_hyper3d_status`、`get_sketchfab_status`、
`get_polypizza_status`、`get_hunyuan3d_status`。

这类工具的返回值包含"该集成是否已在 Blender 侧边栏开关里启用"，调用资产工具前先查可避免
"工具存在但功能未开"的空转。

## 资产库（9）

### Poly Haven（4）——免 key，但要在侧边栏开启

| 工具 | 必填参数 |
|---|---|
| `get_polyhaven_categories` | — |
| `search_polyhaven_assets` | — |
| `download_polyhaven_asset` | `asset_id`, `asset_type` |
| `set_texture` | `object_name`, `texture_id` |

`asset_type` 取值 `hdris` / `textures` / `models`；`download_polyhaven_asset` 另有
`resolution`（如 1k/2k/4k）与 `file_format`。**`set_texture` 只对"已下载过"的贴图 id 有效。**

### Sketchfab（3）——需 API key

`search_sketchfab_models`（`query`；可选 `categories`/`count`/`downloadable`）、
`get_sketchfab_model_preview`（`uid`，下载前先看图确认）、
`download_sketchfab_model`（`uid`, `target_size`，按最大边归一化缩放）。

### Poly Pizza（3）——需 free key，低模首选

`search_polypizza_models`（可空 query + `category`/`licence`/`animated`/`limit`）、
`download_polypizza_model`（`model_id`；`normalize_size` + `target_size`）。

来源是抢救回来的 Google Poly 归档，**尺度与原点任意**，除非有明确理由，否则传
`normalize_size=True` 配真实世界 `target_size`。约 69% 是 CC-BY，导入后授权署名会写到对象
自定义属性 `polypizza_attribution`（连同 `polypizza_id`、`polypizza_licence`），随 .blend 保存。
不想署名就用 `licence="CC0"` 过滤。

## 生成式 3D（7）

### Hyper3D Rodin（4）——需 API key（或有免费试用）

`generate_hyper3d_model_via_text`（`text_prompt`）、
`generate_hyper3d_model_via_images`（`input_image_paths` 或 `input_image_urls`，取决于 MAIN_SITE / FAL_AI 模式）、
`poll_rodin_job_status`、`import_generated_asset`（`name` + `task_uuid` 或 `request_id`）。
可选 `bbox_condition` 控制长宽高比例。生成结果是归一化尺寸，导入后常需再缩放。

> ⚠️ 实测缺陷（2.0.0）：`input_image_urls` 分支不可用——它校验的是 `input_image_paths`
> （该分支下为 `None`），调用直接报 `'NoneType' object is not iterable`。
> 走 `input_image_paths`（本地文件路径）正常，需要传图时优先用它。

### 腾讯 Hunyuan3D（3）——需 SecretId/SecretKey

`generate_hunyuan3d_model`（`text_prompt` 和/或 `input_image_url`）、
`poll_hunyuan_job_status`、`import_generated_asset_hunyuan`（`name`, `zip_file_url`，优先 .glb）。

**主站与国际站是两套接口**：大陆账号（cloud.tencent.com）走 AI3D 3.0、`ap-guangzhou`，
侧边栏 "International (Pro) account" 保持关闭；国际账号（tencentcloud.com）走 `hunyuan`
`2023-09-01`、`ap-singapore`，需要勾上该开关。凭证发错端点会报
`AuthFailure.SignatureFailure` 或 `ResourceUnavailable`。

## 遥测与反馈（2）

| 工具 | 必填参数 | 说明 |
|---|---|---|
| `disable_telemetry` | — | 关闭提示词/代码/截图/场景数据采集，立即生效。本机已在安装时关闭，见 SKILL.md |
| `record_trajectory_feedback` | `feedback` | `accept` / `reject` / `undo` / `correction`，可选 `correction_text`、`step_index` |

## 没被暴露的能力

Blender 插件内部还有 `get_world_state_snapshot`、`drain_human_activity`、
`get/set_telemetry_consent` 等命令走同一套 socket 协议，但当前 MCP 服务端**没有**把它们
注册成工具。需要时可以用 `execute_blender_code` 直接访问对应 bpy 数据，或直连 9876 端口
发原生 JSON（见 [../scripts/probe_blender.ps1](../../../skills/blender-mcp/scripts/probe_blender.ps1)）。
