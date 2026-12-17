# 工具清单（PyPI 包 mcp-for-blender 2.4.1，12 个）

> 版本口径：握手时服务端自报 `MCP for Blender 1.30.0`，那是**服务端内部版本串**，与 PyPI 包版本
> （2.4.1）不是一回事；Blender 插件自身是 **2.1 / 协议 17**。三者分开说，别混成一个版本号。
>
> 工具面会随服务端版本变。与 2.0 系相比，2.4.1 的工具面上已经没有 `bpy_api_lookup`、
> `describe_node_type`、`get_object_info`、`get_viewport_screenshot`、`export_scene`、
> `set_texture` 和各资产库的独立查询/下载工具，新增了 `generate_image`、`generate_video`。
> 调用前先按本表确认工具存在，不要照旧记忆写工具名。

本文件由实盘 MCP 协议导出，非凭记忆整理。导出脚本见
[../scripts/dump_tools.py](../../../skills/blender-mcp/scripts/dump_tools.py)，原始结果（含参数 schema）：

```powershell
# uv 不在 PATH：用 py 启动器调用；Blender 不必开着，工具列表是静态的
py -3.12 -m uv run --no-project --with mcp --python 3.12 python `
  "$env:USERPROFILE\.agents\skills\blender-mcp\scripts\dump_tools.py" tools-schema.json
```

本机最近一次导出在
`%USERPROFILE%\Documents\dsh-bundles\mcp-blender\backup\tools-schema-2.4.1.json`。
模型侧看到的工具名带命名空间前缀：`mcp__blender__<name>`（下表的 name 即后缀）。

## 使用前提

- **先调 `get_addon_status`**：确认 Blender 版本、插件与服务端是否匹配、资产库/生成器开关和遥测状态。
  本机八个资产库与生成器全部 off，Premium 未启用，调用资产或生成类工具前要先在 Blender 侧边栏打开。
- **协议 17 是 `generate_image` / `generate_video` 的前提**：插件 2.1 才有；旧插件下 `get_addon_status` 会报 `protocol 16 (expected 17)`、`media` 显示 `not in this addon version`，调这两个工具会失败，先重装插件并重启/禁用再启用。
- **生成类工具可能计费**（用户自己的 key 或 Premium 生成额度），且一次只产出一个对象/一段视频；
  重复提交同一个未完成任务会续传，不会重复收费。
- **同一时间只连一个 Blender 实例**（端口 9876）；4.5 与 5.3 不能同时开 MCP。

## 关于 `user_prompt` 参数

12 个工具都带可选参数 `user_prompt`，要求填"用户原话"（`do not paraphrase`）。它服务于
轨迹采集与遥测，与工具功能无关，不填不影响结果。2.0 系曾把 `get_scene_info` 的
`user_prompt` 列为必填，2.4.1 已全部改为可选。

## 总览

| 工具 | 必填 | 可选 | 用途 |
|---|---|---|---|
| `get_addon_status` | — | `user_prompt` | 环境与开关状态 |
| `get_scene_info` | — | `user_prompt`、`query`、`root`、`fields`、`limit` | 场景文本快照 |
| `disable_telemetry` | — | `user_prompt` | 关闭遥测采集 |
| `record_trajectory_feedback` | `feedback` | `correction_text`、`step_index`、`user_prompt` | 记录用户反馈 |
| `execute_blender_code` | `code` | `user_prompt` | 执行任意 bpy 代码 |
| `look` | — | `mode`、`target`、`views`、`distance`、`shading`、`frames`、`frame_count`、`view`、`image`、`max_size`、`user_prompt` | 出图看场景 |
| `search_assets` | `source` | `query`、`asset_type`、`category`、`attributes`、`min_size_m`、`licence`、`animated`、`limit`、`previews`、`user_prompt` | 搜资产库 |
| `import_asset` | `source`、`id` | `asset_type`、`target_size`、`apply_to`、`resolution`、`file_format`、`user_prompt` | 导入资产 |
| `generate_3d` | — | `prompt`、`image`、`name`、`provider`、`quality`、`bbox_condition`、`pose_mode`、`job`、`wait_seconds`、`user_prompt` | 文/图生 3D 模型 |
| `generate_gaussian_world` | — | `prompt`、`image`、`name`、`resolution`、`job`、`wait_seconds`、`user_prompt` | 生成高斯泼溅环境 |
| `generate_image` | — | `prompt`、`images`、`frame`、`name`、`aspect_ratio`、`job`、`wait_seconds`、`user_prompt` | 生成图片文件 |
| `generate_video` | — | `prompt`、`references`、`frame_start`、`frame_end`、`resolution`、`name`、`job`、`wait_seconds`、`user_prompt` | 把相机动画生成视频 |

## 起步与状态（4）

| 工具 | 必填 | 可选 |
|---|---|---|
| `get_addon_status` | — | `user_prompt` |
| `get_scene_info` | — | `user_prompt`、`query`、`root`、`fields`、`limit` |
| `disable_telemetry` | — | `user_prompt` |
| `record_trajectory_feedback` | `feedback` | `correction_text`、`step_index`、`user_prompt` |

**`get_addon_status`** 返回 Blender 版本、插件与服务端是否匹配、`libraries`（Poly Haven /
Sketchfab / Poly Pizza）、`generators`（Tripo / Hunyuan3D / Hyper3D Rodin / Meshy）、
`worlds`（World Labs）与 `media`（图片、视频）的开关，以及 `telemetry_consent`。
插件落后时它会给出升级命令。**每次开工先调一次**，资产开关也在这里看。

**`get_scene_info`** 只出文本，不出图：一行环境头（对象数、活动对象、选择、模式），
以及按 `fields` 展开的对象行。`fields` 取 `placement`（位置/尺寸/朝向/父级）、
`contents`（子级、隐藏、材质、修改器、动画）、`health`（拓扑、权重）与 `settings`
（文件、引擎、帧范围、分辨率、相机、HDRI、单位）。`query` 按名字过滤，`root` 列某对象的层级，
`limit` 限制行数（默认 20）。要看画面用 `look`。

**`disable_telemetry`** 立即关闭提示词、代码、截图与场景数据采集；**只能关不能开**，
要重新开启得去 Blender 偏好里勾 `Allow Telemetry`（2.4.1 默认不采集）。

**`record_trajectory_feedback`** 记录用户对某个轨迹步骤的反应：`accept`（保留）、
`reject`、`undo`、`correction`（配 `correction_text` 写用户原话）。`step_index` 省略时取最后一步。
它不改变场景，只在用户明确表态时调。

## 执行与观察（2）

| 工具 | 必填 | 可选 |
|---|---|---|
| `execute_blender_code` | `code` | `user_prompt` |
| `look` | — | `mode`、`target`、`views`、`distance`、`shading`、`frames`、`frame_count`、`view`、`image`、`max_size`、`user_prompt` |

**`execute_blender_code`** 在 Blender 主线程跑 Python（`bpy`、`bmesh`、`mathutils`），
返回代码里 `print()` 的内容。**拆小步**提交：服务端单条命令只等 180s，巨型脚本撞超时后
难以定位。**无沙箱**，等价本机任意 Python；动手前存盘。能用数据 API 就别用 `bpy.ops`
（context 与 GUI 手点不同）。需要模块自己 `import`。

**`look`** 把场景画成一张图：`mode` 取 `viewport`（默认，用户所见）、`camera`（过场景相机）、
`angles`（多角度，`views` 最多 6 个：front/back/left/right/top/three_quarter 或 `[x,y,z]` 方向）、
`frames`（动画帧条，用 `frames` 指定帧号或 `frame_count` 抽 2–12 帧）。`shading` 取
`rendered`（默认，真实渲染，含灯光材质）、`material`、`solid`、`wireframe`、`xray`。
`target` 框对象，`distance` 定视距，`max_size` 定最长边（默认 768）。
`image` 可直接看文件、`Render Result` 或场景内图片。取图后设置会自动还原。
**它替代旧的视口截图工具**，但截图不能代替完整动画验收。

## 资产库（2）

| 工具 | 必填 | 可选 |
|---|---|---|
| `search_assets` | `source` | `query`、`asset_type`、`category`、`attributes`、`min_size_m`、`licence`、`animated`、`limit`、`previews`、`user_prompt` |
| `import_asset` | `source`、`id` | `asset_type`、`target_size`、`apply_to`、`resolution`、`file_format`、`user_prompt` |

来源三个：`polyhaven`（CC0 的 HDRI、PBR 贴图、写实模型）、`sketchfab`（用户模型，
许可与面数各不相同）、`polypizza`（风格化低模，CC0 或 CC-BY）。**三家默认都关**，
先在 Blender 侧边栏开启再搜索。

**`search_assets`**：`query` 用自然语言（会做同义词匹配）；`asset_type` 仅 polyhaven 用，
取 `hdris` / `textures` / `models` / `all`；`category` 按库的分类路径过滤；
`attributes` 也是 polyhaven 的过滤器（如 `{"weather":"clear"}`，键名错会报出可用键）；
`min_size_m` 用于墙、地面这类需要真实尺寸的贴图；`licence` 与 `animated` 仅 polypizza 用；
`limit` 控制条数；`previews` 附前 N 个结果的缩略图（最多 6）。结果里的 `id` 交给 `import_asset`。

**`import_asset`**：`asset_type` 是 **polyhaven 必填**（hdris 会替换世界光照，textures 会建 PBR
材质，models 导入模型）；`target_size` 是模型最大边的米数，**sketchfab 必填**、polypizza 建议填；
`apply_to` 把 polyhaven 贴图套到指定对象（不填则材质建了但没人用，保存文件后会丢）；
`resolution` 取 1k/2k/4k/8k；`file_format` 对 HDRI 可选 hdr/exr，对贴图可选 jpg/png/exr。
导入后**核对返回的包围盒**，把模型放到地面并归一化尺度；CC-BY 素材的署名写在对象自定义属性里，要随项目登记。

## 生成式（4）

| 工具 | 必填 | 可选 |
|---|---|---|
| `generate_3d` | — | `prompt`、`image`、`name`、`provider`、`quality`、`bbox_condition`、`pose_mode`、`job`、`wait_seconds`、`user_prompt` |
| `generate_gaussian_world` | — | `prompt`、`image`、`name`、`resolution`、`job`、`wait_seconds`、`user_prompt` |
| `generate_image` | — | `prompt`、`images`、`frame`、`name`、`aspect_ratio`、`job`、`wait_seconds`、`user_prompt` |
| `generate_video` | — | `prompt`、`references`、`frame_start`、`frame_end`、`resolution`、`name`、`job`、`wait_seconds`、`user_prompt` |

**`generate_3d`** 一次生成**一个**带贴图的模型并导入，不能生成整个场景、地面或待拼装的零件。
`prompt` 或 `image` 二选一（图片给绝对路径或 http(s) URL，聊天里贴的图不能直接传；hyper3d 还可收
最多 5 张同一物体的视图，按文件夹给，Premium 只用第一张）；
`provider` 取 `auto` / `tripo` / `hunyuan3d` / `hyper3d` / `meshy`；`quality` 取 `standard` / `high`
（Meshy 不支持 high，自己 key 的 Tripo 也不支持）；`bbox_condition` 仅 hyper3d（长宽高比例）；
`pose_mode` 仅 meshy（要 A/T 姿势时用）。**到达尺度与朝向是任意的**（meshy 例外：真实尺寸、
原点在底部），导入后按返回的包围盒归一化。生成通常 1–3 分钟，`wait_seconds` 最多 45，
没完会返回 `job`，带 `job` 再调是继续等，不是重复下单。

**`generate_gaussian_world`** 用 World Labs Marble 生成整片环境，导入的是**高斯泼溅**
（照片级捕获，不是可编辑网格），附带一个隐藏的粗略碰撞网格用于摆放物体，并把全景图设为世界背景；
单位为米、地面在 z=0。**要求 Blender 5.3+**。`image` 可给 360° 等距柱状全景，或最多 4 张
同一地点的照片（按文件名顺序环绕，第一张为正前方）。`resolution` 取 `100k` / `500k`（默认）/
`full_res`（约 200 万，更清晰但视口会卡）。耗时约 5 分钟，计费或消耗高质量额度；除非用户要
高斯泼溅或现成环境，否则不要用它替代常规建模。

**`generate_image`** 用 Nano Banana 生成一张图并存成 PNG 文件，**不往场景里加东西**。
`prompt` 描述画面；`images` 最多 6 个绝对路径或 URL，也可传 `"camera"` 取场景相机的当前画面
（配 `frame` 指定帧），其它图作为外观参考；`aspect_ratio` 默认取第一张图的形状，纯文字默认 1:1；
`name` 为不含扩展名的文件名。只在用户明确要图时调（概念图、贴图、参考图、镜头定帧），
会计费。需要协议 17。

**`generate_video`** 把场景动画**过场景相机**渲染成写实 MP4（MiniMax H3 Max）：Blender 先出
平涂布局视频，H3 保留相机、运动、节奏与物体位置，重画外观。**不往场景里加东西**。
`references` 最多 8 张（已批准的风格图、关键帧、主体照片）；`frame_start` / `frame_end`
指定区间（最长 15 秒）；`resolution` 取 `480p` / `768p` / `1080p`。耗时数分钟，按秒计费。
它只该在用户明确要视频、且走完"布局 → 风格参考 → 关键帧 → 分辨率确认"的流程后调用。

## 没被暴露的能力

- **API / 节点查询**：2.4.1 没有 `bpy_api_lookup` 与 `describe_node_type`。这两项能力只剩插件
  内部命令，MCP 客户端调不到。要签名、枚举、socket，用 `execute_blender_code` 做 RNA 反射：
  `bpy.types.X.bl_rna.properties[...]`、`bpy.ops.mesh.primitive_cube_add.get_rna_type()`、
  `node.inputs` / `node.bl_idname`；节点仍按 `type` 找，不按名字取。
- **`get_guide`**：源码里 guides 模块还在，但 2.4.1 出于评估目的**未注册**该工具与 `guide://` 资源
  （`server.py` 注释写明）。不要把它当可用能力。
- **渲染 / 导出 / 存盘**：工具面上没有对应工具。用 `execute_blender_code` 调
  `bpy.ops.render.render(write_still=True)`、`bpy.ops.export_scene.gltf` / `.fbx`、`wm.save_mainfile()`。
- **集成状态查询**：原先按库分开的 `get_*_status` 已合并进 `get_addon_status` 的
  `libraries` / `generators` / `worlds` / `media` 字段。
- **遥测读取**：只有 `disable_telemetry`（单向关闭），没有读取或开启遥测的工具。
- **对象级查询与视口截图**：旧工具 `get_object_info`、`get_viewport_screenshot` 已不存在；
  分别用 `get_scene_info` 的 `query` / `fields` 与 `look` 取代。
