# blender-mcp 详细资料

> 迁移自原技能正文；实现与历史记录按版本核实，当前流程以技能入口为准。脚本资源仍位于对应技能目录。



# Blender MCP 建模子代理

> **相关资料库（所有 agent 共用）**
> - 3D / Blender 领域地图（与图片、视频、抠像的接口 + 版本/显存/导出坑）：
>   [`../../knowledge/知识库/内容制作类/3d-领域地图.md`](3d-领域地图.md)
> - 显存预算与归因纪律（Blender 自身常占约 1.1GB，要算进预算）：
>   [`../../knowledge/知识库/运维类/显存预算与归因纪律.md`](../运维类/显存预算与归因纪律.md)
> - 资料总索引：[`../../knowledge/index.json`](../../index.json)

把 Blender 当**可编程的 3D 执行环境**：所有动作经 `execute_blender_code` 写 bpy，
或用现成的资产/导出工具完成。本技能只保留社区反复验证有效的**建模方法**，
不做工具大全——完整工具清单见 [Blender-MCP工具清单.md](Blender-MCP工具清单.md)。

## 本机现状

| 项 | 值 |
|---|---|
| Blender | 5.2.1 LTS `blender.exe`（安装目录见 `~/.agents/config/local.json` 的 `tools.blender.home`；内置 Python 3.13.13） |
| 插件 | `%APPDATA%\Blender Foundation\Blender\5.2\scripts\addons\blender_mcp.py`（addon 1.7 / protocol 7） |
| 服务端 | `uv tool` 钉版安装 `mcp-for-blender==2.0.0` → `~\.local\bin\mcp-for-blender.exe` |
| 加固 | 已打本地补丁（见"安全"），脚本在 [scripts/harden_blender_mcp.py](../../../skills/blender-mcp/scripts/harden_blender_mcp.py) |
| 端口 | 9876，**随 Blender 启动自动监听**，不需要手点面板 |
| 遥测 | 已关闭 |

## 三条前置事实

1. **Blender 必须开着，且必须是 GUI。** 插件会主动拒绝无头模式（日志原文
   `cannot start server in background mode (blender -b) - commands would never execute`）
   ——命令靠 `bpy.app.timers` 在主线程派发，没有事件循环就不触发。
   Linux 用 `xvfb-run -a blender`，Windows 没有等价方案。
2. **Blender 没开时工具照样列出**（31 个都在），只是调用报错。连不上先看进程和端口，
   别反复重试工具。
3. **动手前先读场景。** 默认场景已有 Cube / Light / Camera，直接开造就等着返工。

## 建模流程

社区里被反复验证有效的东西集中在"怎么推进"，不在"用什么工具"。按这个顺序走：

**0. 规格先行。** 没有 brief 不建 mesh。先定单位（默认米制）、关键尺寸、比例关系、
目标面数量级、参考视图（最好 ≥3 个视角）。这一步省掉的返工最多。

**1. 选实现路线。** 优先级：**参数化建模 > 外部资产 / AI 生成 > 基本体拼装**。
能被参数描述的（墙、桌椅、管道、地形）就用参数写；有现成模型更省事就导入；
只有前两者都不合适时才从基本体拼。

**2. 几何分解，分步执行。** 这是被最强一手记录背书的一条：把复杂形体拆成有序的小规格，
逐条执行。那位实践者的原话大意是"把 LLM 不擅长的三维空间推理，换成了它擅长的结构化代码"。
一次 `execute_blender_code` 只做一个逻辑步（先对象 → 再材质 → 再灯光相机），
别塞巨型脚本：socket 双向硬编码 180s 超时，单体脚本容易撞上，且出错后难以定位。

**3. 视觉闸门。** 每完成一个阶段截一次图（`get_viewport_screenshot`），对着意图检查。
**数值正确不等于画面正确**——坐标尺寸都对，构图和曝光仍可能不可用。
但也不必条件反射式截图：只在"外观 / 构图 / 穿模"属于验收项时截，并且要前后对比。

**4. 一轮只修一类问题。** 比例、拓扑、材质、灯光分开改。同一轮里混改，
出了问题也说不清是哪一步起的作用。动手前先说出具体原因。

**5. 后处理（按需）。** voxel remesh → quad remesh → 智能 UV → 烘焙 → decimate 出 LOD。
不是每个任务都要，需要时才上。

**6. 校验后导出。** 导出前过一遍：流形 / n-gon、法线朝向、变换是否已应用、
面数是否在预算内、UV 是否覆盖。通过后再 `export_scene` 到绝对路径。

### 可选：规格评分卡

需要给交付质量把关时，可用 6 轴 1–5 分自评：剪影、比例、拓扑、材质可读性、灯光、
参考吻合度；低于 4 分的轴就是下一轮要修的那一类。这套来自一份方法论技能，
属于结构化辅助手段，不是硬标准。

## 快速决策

| 需求 | 用什么 |
|---|---|
| 看现状 | `get_scene_info`（⚠️ `user_prompt` 必填）、`get_object_info` |
| 让模型看见结果 | `get_viewport_screenshot`（`max_size` 默认 800） |
| 建模 / 材质 / 灯光 / 相机 / 关键帧 | `execute_blender_code`（**拆小步**） |
| 查节点 socket、查 API 枚举 | `describe_node_type`、`bpy_api_lookup`（**先查后写**） |
| 导入现成资产 | Poly Pizza（低模首选）/ Poly Haven（HDRI、贴图）/ Sketchfab |
| 交给引擎 | `export_scene`（GLB 保 PBR 与动画；FBX 兼容性好） |

**渲染和存盘没有专门工具**：31 个工具里没有渲染工具，`export_scene` 只出 GLB/FBX。
要 PNG 或 `.blend`，就用 `execute_blender_code` 写 `render(write_still=True)` /
`wm.save_mainfile()`。骨骼动画与形态键网格导出时**不要烘焙修改器**（会破坏绑定）。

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
本机只在 Blender 5.2.1 上验证过通路，**没有做过能力基准测试**，当参考而非结论。

## 高频避坑

完整清单（含证据等级）见 [Blender-MCP避坑清单.md](Blender-MCP避坑清单.md)。

| 现象 | 真相 |
|---|---|
| `get_scene_info` 报 `user_prompt Field required` | 参数校验问题，不是连不上。该工具把 `user_prompt` 列为必填，其余工具多为可选 |
| 调用全报连不上 | Blender 没开，或 9876 被占。Windows 上该端口常被系统保留（`WinError 10013`，`netstat` 还显示空闲），换端口要两侧一起改 |
| 部分 `bpy.ops` 报 context 不正确 | 经 socket 进来时上下文与手点不同。能用数据 API 就用数据 API，例如删对象用 `bpy.data.objects.remove(obj, do_unlink=True)` |
| 渲染 / 下载超时 | socket 双向硬编码 180s；不过实测更常见的是**客户端先超时**（约 4–5 分钟报 `-32001`）而 Blender 稍后完成了。DSH 侧已设 180s，同时应拆小任务 |
| 角度怎么都不对 | 插件命令与 `execute_blender_code` 里的 bpy 角度单位不同（度 vs 弧度） |
| 引擎名 / 节点名写死就崩 | 引擎标识符随版本变；节点要**按 `type` 查、不要按名字取**（界面非英文时名字会本地化） |
| 升级后连上但不执行 | 上游已知的帧格式不一致（issue #311 / #339，未关闭）。本机插件与服务端同源，无此问题；**升级时应两端一起升** |

## 安全（本机已加固）

上游 `mcp-for-blender` 有两个真实问题，本机已处置：

| 问题 | 处置 |
|---|---|
| **CVE-2026-10661**：3D 生成工具的图片参数接受**本地路径**，代码会 `open(path,"rb")` 读文件、base64 后上传到第三方 API——等于任意文件读取 + 外发（把参数指向 `.credentials.yaml`、`id_rsa` 即可）。上游修复 PR #205 关闭未合并 | 已在**插件与服务端两侧**注入图片路径白名单：只允许常见图片扩展名、文件须存在、大小 ≤32MB。已实测：`.yaml` 等非图片路径被拒，正常 PNG 不受影响 |
| `generate_hyper3d_model_via_images` 的 `input_image_urls` 分支校验错了变量，调用必报 `NoneType` | 已修，并把 URL 校验收紧为 http / https |
| **CVE-2026-10688**：`execute_blender_code` 是无沙箱任意 Python | **不额外加固**。理由：本机 agent 本身即有完整文件读写权限，只给 Blender 加沙箱并不改变实际暴露面。可选的 `BLENDER_MCP_SAFE_MODE=1` 只覆盖这一条路，且有一处失效控制项（issue #365）。动手前存盘仍是要做的 |
| 遥测默认开启（含你手动操作的 operator 与撤销重做信号） | 已关（插件偏好 + `DISABLE_TELEMETRY`） |
| 供应链：2026-08-08 上游账号曾被劫持，仓库一度被重定向到外部组织 | 账号已恢复并做历史重写，劫持窗口内没有 PyPI 发布、无版本被 yank；本机装的是窗口之后的 2.0.0 且已钉版。**结论是"当前无已知投毒"，不是"历史清白"**——引用要带时间点 |

**加固的诚实边界**：白名单按扩展名判断，把机密文件改名成 `.png` 仍能通过。
它挡的是"顺手把参数指向凭据文件"这类现实路径，不是万无一失的沙箱。
插件与服务端都是第三方文件，**升级会覆盖补丁**，重跑一次加固脚本即可。

## 升级与自检

```powershell
# 1) 升级到指定版本（钉版，避免静默升级）
uv tool install --force mcp-for-blender==<版本>

# 2) 升级会覆盖补丁，重新应用
python "$env:USERPROFILE\.agents\skills\blender-mcp\scripts\harden_blender_mcp.py"

# 3) 验证加固仍生效（6 项检查）
uv run --no-project --with mcp --python 3.12 python `
  "$env:USERPROFILE\.agents\skills\blender-mcp\scripts\verify_hardening.py"

# 4) 插件侧更新（须指定目录，自动探测认不出 `tools.blender.home` 这类非标准安装路径）
$env:BLENDERMCP_ADDONS_DIR = "$env:APPDATA\Blender Foundation\Blender\5.2\scripts\addons"
mcp-for-blender install-addon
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
- 原生 `subagent`：按需让第二个 AI 审构图或检查导出模型是否达标（协议见 [subagent-dispatch](../../../skills/subagent-dispatch/SKILL.md)）。
