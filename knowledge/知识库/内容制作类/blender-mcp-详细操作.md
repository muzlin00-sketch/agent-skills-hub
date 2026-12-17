# blender-mcp 详细资料

> 迁移自原技能正文；命令、版本与路径按本机实盘核实，当前流程以技能入口为准。脚本资源仍位于对应技能目录。

# Blender MCP 建模子代理

> **相关资料库（所有 agent 共用）**
> - 3D / Blender 领域地图（与图片、视频、抠像的接口 + 版本/显存/导出坑）：
>   [`../../knowledge/知识库/内容制作类/3d-领域地图.md`](3d-领域地图.md)
> - 显存预算与归因纪律（Blender 自身常占约 1.1GB，要算进预算）：
>   [`../../knowledge/知识库/运维类/显存预算与归因纪律.md`](../运维类/显存预算与归因纪律.md)
> - 资料总索引：[`../../knowledge/index.json`](../../index.json)

把 Blender 当**可编程的 3D 执行环境**：所有动作经 `execute_blender_code` 写 bpy，
或用现成的资产/生成工具完成。本技能只保留社区反复验证有效的**建模方法**，
不做工具大全——完整工具清单见 [Blender-MCP工具清单.md](Blender-MCP工具清单.md)。

## 本机现状

| 项 | 值 |
|---|---|
| Blender | 主用 **5.3.0**（2026-11-10 发布）：`%LOCALAPPDATA%\Programs\Blender\blender-5.3.0-windows-x64\blender.exe`。**4.5.9 LTS** 保留在同级 `blender-4.5.9-windows-x64\`，只用于老项目；5.2 LTS 未安装 |
| 插件 | addon **2.1**，协议 **17**。已装两处：`%APPDATA%\Blender Foundation\Blender\5.3\scripts\addons\blender_mcp.py` 与 `...\4.5\scripts\addons\blender_mcp.py`，均已在偏好里启用并保存 |
| 运行时 | 以 `get_addon_status` 的返回为准。文件已是 2.1 / 17，而工具报 `addon 2.0 / protocol 16` 时，是当前实例还加载着旧插件（重启或禁用再启用后一致），不是安装文件不对 |
| 服务端 | `mcp-for-blender` **2.4.1**（2026-12-01 发布），`uv tool` 安装，入口 `%USERPROFILE%\.local\bin\mcp-for-blender.exe`。握手自报的版本串是 `1.30.0`，与 PyPI 包版本不是一回事 |
| uv | **0.13.9**，`%LOCALAPPDATA%\Programs\Python\Python312\Scripts\uv.exe`，**不在 PATH**，用 `py -3.12 -m uv ...` 调用 |
| 工具集 | **12 个**。实盘 schema 导出在 `%USERPROFILE%\Documents\dsh-bundles\mcp-blender\backup\tools-schema-2.4.1.json` |
| 资产与生成开关 | Poly Haven / Sketchfab / Poly Pizza / Tripo / Hunyuan3D / Hyper3D Rodin / Meshy / World Labs 全部 **off**，Premium 未启用。`generate_image` / `generate_video` 是 2.4 新增，要求插件协议 17 |
| 端口 | 9876。同一时间只允许**一个 Blender 实例**开 MCP；4.5 与 5.3 不能同时连 |
| 遥测 | 关闭：插件偏好 `telemetry_consent` 与 consent 查询均为 false（2.4.1 默认不采集） |
| 本地加固 | **无**：没有 `_blendermcp_guard_image_path` 之类的本机补丁，图片校验由上游自己做（见"安全"） |
| 相机反求 | `Simple Camera Match` 1.5.0（GPL-3.0，Blender 扩展，已装 5.3）；单图恢复焦距/朝向，绝对尺度靠 3D 游标锚定 |

`uv` 与 `mcp-for-blender.exe` 都不在 PATH，命令写绝对路径或用 `py -3.12 -m uv`。

### 5.3 带来的可用增益

- **原生高斯泼溅**：可从 PLY / SPZ 导入，存为点云，能进 Geometry Nodes 处理，在 Workbench /
  EEVEE / Cycles 渲染并可做重打光。写实环境因此可以走 `generate_gaussian_world`，不必先转成网格。
- **Windows 默认 Vulkan**（非 ARM；Linux 同）：最低要求较 5.2 下调；老显卡或驱动异常导致视口问题时，
  在偏好 → 系统里切回 OpenGL。
- **DLSS 视口降噪**（NVIDIA GPU）：复用上一帧样本提升视口清晰度，用于交互预览，不改变最终渲染的
  采样逻辑。
- **Cycles 色散**：Principled BSDF 原生支持，玻璃与宝石的彩虹边不用自己搭节点。
- **EEVEE Material Lighting 节点**：可自定义着色。
- 5.0 / 5.2 引入的修改器与节点式动力学仍然适用，不必为 5.3 重写。

## 三条前置事实

1. **Blender 必须开着，且必须是 GUI。** 插件会主动拒绝无头模式（日志原文
   `cannot start server in background mode (blender -b) - commands would never execute`）
   ——命令靠 `bpy.app.timers` 在主线程派发，没有事件循环就不触发。
   Linux 用 `xvfb-run -a blender`，Windows 没有等价方案。
2. **Blender 没开时工具照样列出**（12 个都在），只是调用报错。连不上先看进程和端口，
   别反复重试工具。
3. **动手前先读场景。** 默认场景已有 Cube / Light / Camera，直接开造就等着返工。

## 建模流程

社区里被反复验证有效的东西集中在"怎么推进"，不在"用什么工具"。按这个顺序走：

**0. 规格先行。** 没有 brief 不建 mesh。先定单位（默认米制）、关键尺寸、比例关系、
目标面数量级、参考视图（最好 ≥3 个视角）。这一步省掉的返工最多。
手上有概念图或参考照片时，先把机位搬进 Blender：用 Simple Camera Match 沿画面里的
X/Y/Z 直角边画消失线，3D 游标放在明确参考点作尺度锚，焦距与朝向解出来再定规格；
画面无平行线、正交设定图或极端广角就不要硬解，改为目测构图。

**1. 选实现路线。** 优先级：**参数化建模 > 外部资产 / AI 生成 > 基本体拼装**。
能被参数描述的（墙、桌椅、管道、地形）就用参数写；有现成模型更省事就导入；
只有前两者都不合适时才从基本体拼。

**2. 几何分解，分步执行。** 这是被最强一手记录背书的一条：把复杂形体拆成有序的小规格，
逐条执行。那位实践者的原话大意是"把 LLM 不擅长的三维空间推理，换成了它擅长的结构化代码"。
一次 `execute_blender_code` 只做一个逻辑步（先对象 → 再材质 → 再灯光相机），
别塞巨型脚本：服务端单条命令只等 180s（`RESPONSE_TIMEOUT`），单体脚本容易撞上，且出错后难以定位。

**3. 视觉闸门。** 每完成一个阶段用 `look` 看一眼，对着意图检查。
**数值正确不等于画面正确**——坐标尺寸都对，构图和曝光仍可能不可用。
但也不必条件反射式截图：只在"外观 / 构图 / 穿模"属于验收项时看，并且要前后对比。

**4. 一轮只修一类问题。** 比例、拓扑、材质、灯光分开改。同一轮里混改，
出了问题也说不清是哪一步起的作用。动手前先说出具体原因。

**5. 后处理（按需）。** voxel remesh → quad remesh → 智能 UV → 烘焙 → decimate 出 LOD。
不是每个任务都要，需要时才上。

**6. 校验后导出。** 导出前过一遍：流形 / n-gon、法线朝向、变换是否已应用、
面数是否在预算内、UV 是否覆盖。通过后用 `execute_blender_code` 调
`bpy.ops.export_scene.gltf` / `.fbx` 写到绝对路径。

### 可选：规格评分卡

需要给交付质量把关时，可用 6 轴 1–5 分自评：剪影、比例、拓扑、材质可读性、灯光、
参考吻合度；低于 4 分的轴就是下一轮要修的那一类。这套来自一份方法论技能，
属于结构化辅助手段，不是硬标准。

## 快速决策

| 需求 | 用什么 |
|---|---|
| 看环境是否就绪 | `get_addon_status`：Blender 版本、插件/协议是否匹配、资产库与生成器开关、遥测状态 |
| 看现状 | `get_scene_info`：对象、尺寸、材质、拓扑与权重的健康度（纯文本） |
| 让模型看见结果 | `look`：视口 / 相机 / 多角度 / 动画帧条；`shading=rendered` 出真实渲染 |
| 建模 / 材质 / 灯光 / 相机 / 关键帧 | `execute_blender_code`（**拆小步**） |
| 查 API、枚举、节点 socket | 没有专用查询工具，用 `execute_blender_code` 做 RNA 反射（见下） |
| 导入现成资产 | `search_assets` + `import_asset`：Poly Pizza（低模首选）/ Poly Haven（HDRI、贴图）/ Sketchfab，先开对应库 |
| 交给引擎 | `execute_blender_code` 调 `bpy.ops.export_scene.gltf`（GLB 保 PBR 与动画）或 `.fbx` |

### 查 API 与节点（没有 api 查询工具）

2.4.1 的工具面上没有 `bpy_api_lookup` / `describe_node_type`。需要签名、枚举、
socket 时，直接在 Blender 里反射：

```python
# 类型的属性与枚举
props = bpy.types.ShaderNodeTexSky.bl_rna.properties
[e.identifier for e in props["sky_type"].enum_items]

# 操作符的签名与参数
bpy.ops.mesh.primitive_cube_add.get_rna_type().properties.keys()

# 节点的输入 socket（按 type 找，不按名字找）
node = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
[(s.name, s.type, s.identifier) for s in node.inputs]
```

**节点按 `type` 查、不要按名字取**——Blender 界面语言非英文时节点名会被本地化，
`nodes["Principled BSDF"]` 会返回 None。

**渲染和存盘也没有专门工具**：12 个工具里没有渲染或导出工具。要 PNG 用
`bpy.ops.render.render(write_still=True)`，`.blend` 用 `wm.save_mainfile()`，
GLB/FBX 用 `bpy.ops.export_scene.*`。骨骼动画与形态键网格导出时**不要烘焙修改器**（会破坏绑定）。

## 提示词要点

| 要点 | 说明 |
|---|---|
| 写死单位与坐标 | 用米制、给坐标。社区实测建议明确到数值；官方示例则很简略（"把灯光做成影棚感"）。精度敏感的任务按前者，氛围类任务后者够用 |
| 相机与灯光单独说 | 一份 2 小时独立测试里反复翻车的是取景与曝光（微距贴脸、过曝、穿模），只描述物体时这两项不会被照顾好 |
| 语义化命名 | `ForeLeg_L` 而不是 `ForeL`，后续按名字寻址才可靠。重名会被 Blender 改成 `Cube.001`，用 `get_scene_info` 确认真名 |
| 风格化优先 | 风格化 / 低模比写实稳；写实对拓扑、贴图、光照要求更高 |
| 先用参考图 | 有参考图时先让模型读图再定规格，比纯文字描述少走弯路 |

## 能力边界

| 表现较好 | 表现较弱 |
|---|---|
| 场景搭台与布局、基本体、硬表面、产品 / 建筑构图 | 有机体 / 角色建模、干净拓扑与边流 |
| 材质调整、批量操作（重命名、阵列、统一贴图） | Geometry Nodes 与复杂节点树 |
| 场景审计（找面数异常、命名不规范） | 精确工程尺寸、动画曲线、绑定 |
| 资产导入与整合 | 需要审美判断的"好看一点"这类要求 |

依据是社区一手记录与一份第三方自测套件（场景/建模通过率高，动画 43%、绑定 75%）。
本机只在 Blender 5.3.0 上验证过通路，**没有做过能力基准测试**，当参考而非结论。

## 高频避坑

完整清单（含证据等级）见 [Blender-MCP避坑清单.md](Blender-MCP避坑清单.md)。

| 现象 | 真相 |
|---|---|
| `get_scene_info` 报 `user_prompt Field required` | 旧版（2.0 系）把 `user_prompt` 当必填，2.4.1 已全部改为可选。仍建议填用户原话，便于轨迹复盘 |
| 调用全报连不上 | Blender 没开，或 9876 被占。Windows 上该端口常被系统保留（`WinError 10013`，`netstat` 还显示空闲），换端口要两侧一起改 |
| 4.5 与 5.3 同时开着，只有一边能用 | 只能有一个 Blender 实例开 MCP；另一个实例的插件要么关掉，要么换端口并同步改客户端 |
| 部分 `bpy.ops` 报 context 不正确 | 经 socket 进来时上下文与手点不同。能用数据 API 就用数据 API，例如删对象用 `bpy.data.objects.remove(obj, do_unlink=True)` |
| 渲染 / 下载超时 | 服务端单条命令等 180s；不过实测更常见的是**客户端先超时**（约 4–5 分钟报 `-32001`）而 Blender 稍后完成了。DSH 侧已设 180s，同时应拆小任务 |
| 角度怎么都不对 | 插件命令与 `execute_blender_code` 里的 bpy 角度单位不同（度 vs 弧度） |
| 引擎名 / 节点名写死就崩 | 引擎标识符随版本变；节点要**按 `type` 查、不要按名字取**（界面非英文时名字会本地化） |
| 升级后连上但不执行 | 上游已知的帧格式不一致（issue #339）。两端一起升，再用 `get_addon_status` 比对版本与协议 |
| Blender 小版本升级后插件不见了 | 插件装在版本号目录里，不随迁（issue #431，2.3.4 之后上游才处理）。升完 Blender 重跑 `install-addon --addons-dir` |

## 安全（上游校验，不是沙箱）

| 事项 | 现状 |
|---|---|
| **CVE-2026-10661**：3D 生成工具的图片参数接受**本地路径**，代码读文件、base64 后上传第三方 API | 上游 2.3+ 已在**服务端与插件两侧**按文件头字节判断（`is_image_bytes`）：只接受 PNG / JPEG / WebP，非图片路径直接报错；各生成服务另有单张大小上限（如 Meshy、Tripo 20MB，World Labs 10MB）。本机没有本地加固补丁，也不需要重跑加固脚本。**仍不是沙箱**：任意真实图片文件都能被读走上送，敏感图片不要放进参数 |
| **CVE-2026-10688**：`execute_blender_code` 是无沙箱任意 Python | 设计如此。本机 agent 本身即有完整文件读写权限，只给 Blender 加沙箱并不改变实际暴露面。可选 `BLENDER_MCP_SAFE_MODE=1` 在服务端执行前校验脚本，只覆盖 MCP 这条路（直连 9876 可绕过），且有一处失效控制项（issue #365）。动手前存盘仍是要做的 |
| 遥测 | 2.4.1 默认不采集（`telemetry_consent` 默认 False，失败即关闭）；本机偏好与 consent 查询均为 false。`disable_telemetry` 可再确认一次，且只能关、不能开 |
| 供应链 | 2026-08-08 上游账号曾被劫持，仓库一度被重定向到外部组织；账号已恢复并做历史重写，劫持窗口内没有 PyPI 发布、无版本被 yank。本机装的是 2026-12-01 的 2.4.1。**结论是"当前无已知投毒"，不是"历史清白"**——引用要带时间点 |

**图片校验的诚实边界**：判断依据是文件头字节，把凭据文件改名成 `.png` 过不了；
但任何真实的 PNG / JPEG / WebP 都能通过。它挡的是"顺手把参数指向凭据文件"这类现实路径，
不是内容审查，也不是沙箱。

## 升级与自检

```powershell
# 1) 升级或钉版（uv 不在 PATH，用 py 启动器；钉 Python 3.11，避开 conda/pyenv 与轮子缺失）
py -3.12 -m uv tool install --force --python 3.11 mcp-for-blender==<版本>

# 2) 插件装到指定版本目录（不指定时只装最新版本目录）
& "$env:USERPROFILE\.local\bin\mcp-for-blender.exe" install-addon `
  --addons-dir "$env:APPDATA\Blender Foundation\Blender\5.3\scripts\addons"
& "$env:USERPROFILE\.local\bin\mcp-for-blender.exe" install-addon `
  --addons-dir "$env:APPDATA\Blender Foundation\Blender\4.5\scripts\addons"

# 3) 重启 Blender（或禁用再启用插件），然后调 get_addon_status 核对
#    Blender 版本、插件版本、协议号是否与服务端匹配

# 4) 重新导出工具 schema（可选，Blender 不必开着）
py -3.12 -m uv run --no-project --with mcp --python 3.12 python `
  "$env:USERPROFILE\.agents\skills\blender-mcp\scripts\dump_tools.py" tools-schema.json
```

连通性自检（绕过 MCP 服务端，直接判断问题在哪一侧）：

```powershell
pwsh -NoProfile -File "$env:USERPROFILE\.agents\skills\blender-mcp\scripts\probe_blender.ps1"
```

## 与其他技能协同

```text
图片生成（概念图/设定图）→ 3D 建模/布景（本技能）→ 关键帧渲染
                                              ├→ 视频生成（I2VA/FL2VA）
                                              └→ 抠像（透明 PNG / 绿幕）
```

- image-agent（统一设计与生成）：先出参考图或概念图，再照它建模。
- video-gen-agent：Blender 出定稿图或序列帧后交 H3 做动态；也可用 Blender 做镜头预演。
- 抠像：需要透明背景素材时，Blender 出图后走本地 BiRefNet 抠像（见抠像与后处理领域地图）。
- subagent-caller：让第二个 AI 审构图或检查导出模型是否达标。
