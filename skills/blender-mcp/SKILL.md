---
name: blender-mcp
description: 通过 MCP 工具连接并操作 Blender（执行 bpy 代码、查询场景、视口与相机取图、导入库资产、调用生成工具、管理遥测与轨迹反馈）。需要通过 MCP 驱动 Blender 读写场景、导入导出或排障连通性时使用；纯本地离线脚本或与 Blender MCP 工具调用无关的美术设计讨论不适用。
scope: work
---

# Blender MCP 工具速查

连接 GUI 模式运行的 Blender 实例；各工具详细参数与当前版本能力以运行时 MCP 工具定义为准。

## 12 个工具用途与限制

- `get_addon_status`：查 Blender 版本、插件匹配状态、资产库/生成器开关与遥测状态；会话起步先调一次。
- `get_scene_info`：输出场景结构化文本快照（对象、空间变换、层级、拓扑与场景设置），不出图。
- `look`：截取或渲染视口、相机、多角度或动画抽帧为单张图像，取图后自动还原临时设置。
- `execute_blender_code`：在 Blender 主线程执行 Python（`bpy`/`bmesh`/`mathutils`），仅回传 `print()` 输出；无沙箱，渲染出图、存盘与导出均经此调用。
- `search_assets`：检索 Poly Haven、Sketchfab、Poly Pizza 资产库（对应库需已在插件面板开启）。
- `import_asset`：按 `search_assets` 的 `id` 下载导入模型、HDRI 或贴图；导入后按返回包围盒调整尺寸与贴地，留意许可证要求。
- `generate_3d`：文生或图生单个带贴图 3D 模型并导入（需对应生成器开启）；未完成时传返回 `job` 续等不重复计费。
- `generate_gaussian_world`：生成高斯泼溅整片环境与碰撞体（仅用户明确要求生成环境或高斯泼溅时调用，需受支持的 Blender 版本）。
- `generate_image`：生成 PNG 图片文件（支持截取相机画面作参考），不改动场景；仅用户明确要求出图时调用。
- `generate_video`：将场景相机动画重绘为写实 MP4，不改动场景；**禁止直接调用**，须按工具定义依次完成布局帧条、风格参考图、关键帧图及分辨率/费用确认，每步获用户批准后再执行。
- `disable_telemetry`：单向关闭数据采集（重开需用户在 Blender 插件偏好中手勾）。
- `record_trajectory_feedback`：仅在用户明确对结果表态（接受/拒绝/撤回/纠偏）时记录反馈。

## 计费、上传与配套脚本

- **计费与文件外发**：四类 `generate_*` 工具可能产生 API 费用或消耗额度，重复对象优先复制而非重生成；传入本地图片路径会读取并上传第三方服务，切勿传入敏感或私密图片。
- **本目录 `scripts/`**：【Windows】直连探测插件 socket 须加 `-NoMutate` 只读运行（`pwsh -NoProfile -File ~/.agents/skills/blender-mcp/scripts/probe_blender.ps1 -NoMutate`，不加会在场景新建测试立方体）；`dump_tools.py` 用于静态导出服务端工具 schema；`harden_blender_mcp.py` / `verify_hardening.py` 为旧版历史加固脚本，常规无需运行。
