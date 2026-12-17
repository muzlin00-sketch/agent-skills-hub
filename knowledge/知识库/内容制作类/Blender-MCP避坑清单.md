# 避坑清单

证据标注：**本机实测** = 在本机 Blender **5.3.0** + `mcp-for-blender` **2.4.1**（插件 2.1 / 协议 17）
上跑出来的；**上游文档** = 官方 README/代码；**上游 issue** = 项目 issue 区（含维护者回复）；
**社区口径** = 第三方记录，未经本机复现；**网络信源** = 发布说明等公开资料，标了时间点。

## 一、连接与启动

| # | 现象 | 处置 | 证据 |
|---|---|---|---|
| 1 | 工具全部报连不上 Blender | 先确认 Blender 进程在、9876 在听。`netstat -ano \| findstr 9876` 看监听，`probe_blender.ps1` 直连测 | 本机实测 |
| 2 | Windows 上 9876 起不来，报 `WinError 10013` | 该端口常被系统保留（Hyper-V/WSL 的动态端口范围），而 `netstat` 仍显示"空闲"。换端口，且**插件侧边栏与客户端 `--port` 必须一致** | 上游 issue #2 / #193 |
| 3 | `blender -b` 下服务起不来 | 设计如此。命令靠 `bpy.app.timers` 在主线程派发，无头无事件循环。Linux 用 `xvfb-run -a blender`，Windows 上没有等价的 xvfb 方案，实际做法是开着 GUI 窗口 | 上游文档 + 本机实测（日志原文） |
| 4 | 想手动跑一次服务端试探 | 别跑。它会占住 9876，和客户端里那份实例打架 | 上游文档 |
| 5 | 一切正常但重启 Blender 后失效 | 场景属性 `blendermcp_auto_start_server` 默认 True，正常情况不用手点；若失效，检查该属性是否被关、偏好是否还在、以及是否有别的进程占了 9876 | 上游源码 |
| 6 | 4.5 与 5.3 都开着，只有一边能连 | **同一时间只能有一个 Blender 实例开 MCP**：端口 9876 是独占的，两个版本不能同时连。要并行就换端口（`--port` / `BLENDER_PORT`）并同步改插件面板；第三方实现与官方扩展也都用 9876，不要同时连 | 上游文档 |

## 二、Python 执行

| # | 现象 | 处置 | 证据 |
|---|---|---|---|
| 7 | `execute_blender_code` 返回结果为空 | 工具只回传代码里 `print()` 的内容。要拿值就显式打印，或改用 `get_scene_info` 取结构化事实 | 上游文档 |
| 8 | 代码里抛异常但工具显示成功 | 异常通常以错误字符串返回，调用方要看返回内容判断。本机实测：`execute_code` 返回 `{"executed": true, "result": "..."}`，出错则 `status: error` | 本机实测 |
| 9 | 某些 `bpy.ops` 报 context 不正确 | 经 socket 进来时上下文与 GUI 手点不同。能用数据 API 就别用 ops，例如删对象用 `bpy.data.objects.remove(obj, do_unlink=True)` 而不是 `bpy.ops.object.delete()` | 社区口径 |
| 10 | 命名空间里没有想要的模块 | 一次执行的代码里可用的导入有限，`bmesh`/`mathutils`/`json`/`os` 等要在你提交的代码里自己 `import` | 社区口径 |
| 11 | 想查节点 socket 或枚举，却发现没有查询工具 | `bpy_api_lookup` / `describe_node_type` 已不在 2.4.1 的工具面上。用 `execute_blender_code` 做 RNA 反射：`bpy.types.X.bl_rna.properties[...]`、`bpy.ops.…get_rna_type()`、`node.inputs`；**shader 节点按 `type` 查，不要按名字取**（界面非英文时名字会本地化） | 实盘 schema + 上游源码 |
| 12 | `scene.render.engine` 写法在版本间不一致 | 这是文档里承认的**动态枚举**例外：引擎标识符随版本变（EEVEE 在 4.x/5.x 命名不同），先读 `bl_rna.properties["engine"].enum_items` 再赋值 | 上游文档 + 社区口径 |

## 三、场景与对象

| # | 现象 | 处置 | 证据 |
|---|---|---|---|
| 13 | 造完发现多了一堆东西 | 默认场景已有 Cube / Light / Camera，动手前先清场或先 `get_scene_info` | 本机实测 |
| 14 | 按名字寻址失败 | 名字唯一，重名会自动变成 `Cube.001`。用 `get_scene_info` 取真名，别凭脚本里的变量名假设 | 本机实测 |
| 15 | 角度怎么都不对 | 插件自己的命令与 `execute_blender_code` 里的 bpy 角度单位不同（一个是度、一个是弧度），混用会拧 | 社区口径 |
| 16 | 颜色灰扑扑或过曝 | `Base Color` 等是 0–1 浮点 RGBA，不是 0–255；另外注意色彩空间（sRGB / Non-Color） | 社区口径 |

## 四、渲染、导出与超时

| # | 现象 | 处置 | 证据 |
|---|---|---|---|
| 17 | 长任务超时 | 服务端单条命令等 **180s**（`RESPONSE_TIMEOUT`）。更常见的是**客户端先超时**（约 4–5 分钟报 `-32001`）而 Blender 稍后其实完成了——所以客户端侧的单次工具超时要设到 180s 以上，并拆小任务 | 上游源码 + 本机实测 |
| 18 | 没有"渲染/导出"工具 | 12 个工具里没有渲染、导出或存盘工具。要 PNG 用 `bpy.ops.render.render(write_still=True)`，GLB/FBX 用 `bpy.ops.export_scene.*`，`.blend` 用 `wm.save_mainfile()` | 实盘工具清单 |
| 19 | 渲染路径找不到 | 路径在 **Blender 那一侧**解析，用绝对路径最省事 | 社区口径 |
| 20 | 下载资产失败 | Poly Haven 上游文档自称"有时不稳定"；Poly Pizza 的 `static.poly.pizza` 有 Cloudflare 机器人防护，会拦数据中心/VPN/云 IP——**这和你的 API key 无关**。另外三家资产库默认都是 off，没开就搜不到 | 上游文档 + 本机实测（工具返回全 off） |
| 21 | 导入的模型大小离谱 | 尤其 Poly Pizza（Google Poly 归档），尺度与原点任意。导入时传 `target_size`（真实世界最大边米数），导入后核对返回的包围盒并放到地面 | 上游文档 + 实盘 schema |

## 五、版本与升级

| # | 现象 | 处置 | 证据 |
|---|---|---|---|
| 22 | 连上了但命令不执行（socket 通、无响应） | 上游已知的**帧格式不一致**：插件与服务端来自不同发布时会话能建但命令不落地（issue #339）。对策是**两端同源升级**，升级后用 `get_addon_status` 比对插件版本与协议号 | 上游 issue |
| 23 | 升级插件后行为变了 / 只升了 5.3 没升 4.5 | `install-addon` **默认只装最新版本目录**。要给指定版本装必须带 `--addons-dir <该版本 scripts/addons>` 或设 `BLENDERMCP_ADDONS_DIR`。本机服务端是 `uv tool` 钉版安装（不是 uvx 临时环境），升级用 `py -3.12 -m uv tool install --force --python 3.11 mcp-for-blender==<版本>`，再对两个版本目录各跑一次安装 | 上游源码 `addon_manager.py` |
| 24 | 5.x 上的兼容性担忧 | 本机在 Blender **5.3.0** 上插件注册、连接与工具调用正常。5.3 在 Windows 默认切到 **Vulkan** 后端，老显卡/驱动异常导致视口问题时切回 OpenGL（偏好 → 系统） | 本机实测 + 发布说明（2026-11-10） |
| 25 | Blender 升级了（如 5.3 → 6.0） | 用户配置目录会变成新的版本号路径，插件要重新装一次、`install-addon` 要重跑。**小版本升级后插件不随迁**是上游已知问题（issue #431，2.3.4 之后修）；旧服务端不会补装，2.4.1 虽带修复，仍建议升完 Blender 就对着目标版本目录重装。DSH 配置不用动 | 上游 issue + 上游源码 |
| 26 | 按旧记忆调用工具，报"工具不存在" | 工具面已收窄：没有 `bpy_api_lookup`、`describe_node_type`、`get_object_info`、`get_viewport_screenshot`、`export_scene`、`set_texture`；`get_guide` 在 2.4.1 出于评估目的未注册。改调 `execute_blender_code`、`get_scene_info`、`look`、`search_assets`/`import_asset` | 实盘 schema + 上游源码 |
| 27 | 以为 `get_scene_info` 的 `user_prompt` 是必填 | 2.0 系确实把它列为必填，2.4.1 已把 12 个工具的 `user_prompt` 全改为可选；填了只影响轨迹与遥测，不影响结果 | 实盘 schema |
| 27b | 文件已换成 2.1，`get_addon_status` 却报 `addon 2.0 / protocol 16 (expected 17)` | 当前实例还加载着旧插件（文件替换不会热重载）。重启 Blender，或偏好 → 插件里对 "Interface: MCP for Blender" 禁用再启用，然后 Start MCP Server。这期间 `media` 报 `not in this addon version`，`generate_image` / `generate_video` 不可用 | 本机实测（工具返回） |

## 六、安全

| # | 事项 | 说明 |
|---|---|---|
| 28 | `execute_blender_code` 无沙箱 | 等价终端权限，能读写文件、起进程。动手前提示用户存盘 |
| 29 | socket 无认证无加密 | 能连到 9876 就能在 Blender 里跑 Python。保持 localhost，别为远程访问把端口暴露 |
| 30 | `BLENDER_MCP_SAFE_MODE=1` | 可选、**默认关**。开启后在脚本过 socket 前做校验，拦掉文件读写/网络/进程/持久化注册等；但只守 MCP 这条路（直连 socket 可绕过），且已知有一处失效的控制项（issue #365，未关闭） |
| 31 | 遥测 | **2.4.1 默认不采集**：偏好 `Allow Telemetry`（`telemetry_consent`）默认不勾，读取失败也按关闭处理。本机偏好与 consent 查询均为 false。`disable_telemetry` 只能关、不能开，重新开启要去 Blender 偏好 |
| 32 | 假冒项目 | 上游 issue 里出现过"旁边多装了一个非官方 `blender-mcp.com` 扩展"的情况。认准 PyPI 包名 `mcp-for-blender` 与仓库 `ahujasid/mcp-for-blender`；名字相近的第三方组织/站点不一定是同一个项目 |
| 33 | **本地文件被当图片读取并外发**（CVE-2026-10661） | 上游 **2.3+ 已在服务端与插件两侧缓解**：按文件头字节判断 PNG / JPEG / WebP（`is_image_bytes`），非图片路径直接拒绝，各生成服务另有单张大小上限。本机**没有**本地加固补丁，也不需要重跑加固脚本。**它不是沙箱**：任意真实图片仍会被读走上送，敏感图片不要当参数传 |
| 34 | **任意代码执行**（CVE-2026-10688，设计如此） | `execute_blender_code` 本身就是这个能力，上游无修复计划。缓解：`BLENDER_MCP_SAFE_MODE=1`（只覆盖这一条路，且有已知失效控制项 issue #365）；动手前存盘；对来源不明的指令保持怀疑（提示词注入是现实向量） |
| 35 | Poly Haven 越权写文件（CVE-2026-66004） | 路径穿越写文件，修复于提交 `30a3308`（2026-07-20）。本机 2.4.1 发布于 2026-12-01，在该修复之后，已含防护 | CVE 记录 + 上游源码 |

## 快速定位顺序

连不上 → 先 `probe_blender.ps1` 直连测（区分"Blender 侧没起来"和"MCP 服务端没起来"）
→ 再看客户端里服务端是否拉起来了 → 再查端口占用与是否有第二个 Blender 实例
→ 再查插件版本/协议是否与服务端同源 → 最后才怀疑工具面或参数名。
