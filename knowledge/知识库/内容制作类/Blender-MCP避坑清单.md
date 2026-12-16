# 避坑清单

证据标注：**本机实测** = 我在本机 Blender 5.2.1 + mcp-for-blender 2.0.0 上跑出来的；
**上游文档** = 官方 README/代码；**上游 issue** = 项目 issue 区（含维护者回复）；
**社区口径** = 第三方记录，未经本机复现。

## 一、连接与启动

| # | 现象 | 处置 | 证据 |
|---|---|---|---|
| 1 | 工具全部报连不上 Blender | 先确认 Blender 进程在、9876 在听。`netstat -ano \| findstr 9876` 看监听，`probe_blender.ps1` 直连测 | 本机实测 |
| 2 | Windows 上 9876 起不来，报 `WinError 10013` | 该端口常被系统保留（Hyper-V/WSL 的动态端口范围），而 `netstat` 仍显示"空闲"。换端口，且**插件侧边栏与客户端 `--port` 必须一致** | 上游 issue #2 / #193 |
| 3 | `blender -b` 下服务起不来 | 设计如此。命令靠 `bpy.app.timers` 在主线程派发，无头无事件循环。Linux 用 `xvfb-run -a blender`，Windows 上没有等价的 xvfb 方案，实际做法是开着 GUI 窗口 | 上游文档 + 本机实测（日志原文） |
| 4 | 想手动跑一次服务端试探 | 别跑。它会占住 9876，和 DSH 里那份实例打架 | 上游文档 |
| 5 | 一切正常但重启 Blender 后失效 | 本机插件**已设开机自启**（偏好已保存 + `blendermcp_auto_start_server` 默认 True），正常情况不用手点；若失效，检查偏好是否还在、以及是否有别的进程占了 9876 | 本机实测 |
| 6 | 装了两套实现（第三方 + Blender 官方 Lab 那套） | 两者都用 9876，可以都装，但**不要同时连** | 社区口径 |

## 二、Python 执行

| # | 现象 | 处置 | 证据 |
|---|---|---|---|
| 7 | `execute_blender_code` 返回结果为空 | 某些 Blender 版本里代码里 `print()` 的内容不回传。把值写进临时文件再读回，或改用查询类工具（`get_scene_info` / `get_object_info`）拿数据 | 社区口径 |
| 8 | 代码里抛异常但工具显示成功 | 异常通常以错误字符串返回，调用方要看返回内容判断。本机实测：`execute_code` 返回 `{"executed": true, "result": "..."}`，出错则 `status: error` | 本机实测 |
| 9 | 某些 `bpy.ops` 报 context 不正确 | 经 socket 进来时上下文与 GUI 手点不同。能用数据 API 就别用 ops，例如删对象用 `bpy.data.objects.remove(obj, do_unlink=True)` 而不是 `bpy.ops.object.delete()` | 社区口径 |
| 10 | 命名空间里没有想要的模块 | 一次执行的代码里可用的导入有限，`bmesh`/`mathutils`/`json`/`os` 等要在你提交的代码里自己 `import` | 社区口径 |
| 11 | 节点/枚举写死导致换环境就崩 | 用 `describe_node_type` 查 socket、`bpy_api_lookup` 查枚举；**shader 节点按 `type` 查更稳，不要按名字取**（界面非英文时名字会本地化） | 上游文档 |
| 12 | `scene.render.engine` 写法在版本间不一致 | 这是文档里承认的**动态枚举**例外：引擎标识符随版本变（EEVEE 在 4.x/5.x 命名不同），先读 `bl_rna.properties["engine"].enum_items` 再赋值 | 上游文档 + 社区口径 |

## 三、场景与对象

| # | 现象 | 处置 | 证据 |
|---|---|---|---|
| 13 | 造完发现多了一堆东西 | 默认场景已有 Cube / Light / Camera，动手前先清场或先 `get_scene_info` | 本机实测 |
| 14 | 按名字寻址失败 | 名字唯一，重名会自动变成 `Cube.001`。用 `get_scene_info` 拿真名，别凭脚本里的变量名假设 | 本机实测 |
| 15 | 角度怎么都不对 | 插件自己的命令与 `execute_blender_code` 里的 bpy 角度单位不同（一个是度、一个是弧度），混用会拧 | 社区口径 |
| 16 | 颜色灰扑扑或过曝 | `Base Color` 等是 0–1 浮点 RGBA，不是 0–255；另外注意色彩空间（sRGB / Non-Color） | 社区口径 |

## 四、渲染、导出与超时

| # | 现象 | 处置 | 证据 |
|---|---|---|---|
| 17 | 长任务超时 | socket 双向硬编码 **180s**。更重要的是：实测常见的是**客户端先超时**（约 4–5 分钟报 `-32001`）而 Blender 稍后其实完成了——所以要抬**客户端**的超时，并拆小任务。DSH 侧已设 `toolCallTimeoutMs: 180000` | 上游 issue #279 / #339 + 本机实测 |
| 18 | 没有"渲染"工具 | 31 个工具里没有渲染工具，`export_scene` 只出 GLB/FBX。要 PNG 或 `.blend` 得用 `execute_blender_code` 自己写 `bpy.ops.render.render(write_still=True)` / `wm.save_mainfile()` | 上游源码 + 本机实测（工具清单） |
| 19 | 渲染路径找不到 | 路径在 **Blender 那一侧**解析，用绝对路径最省事 | 社区口径 |
| 20 | 下载资产失败 | Poly Haven 上游文档自称"有时不稳定"；Poly Pizza 的 `static.poly.pizza` 有 Cloudflare 机器人防护，会拦数据中心/VPN/云 IP——**这和你的 API key 无关** | 上游文档 |
| 21 | 导入的模型大小离谱 | 尤其 Poly Pizza（Google Poly 归档），尺度与原点任意。传 `normalize_size=True` + 真实世界 `target_size` | 上游文档 |
| 21b | `generate_hyper3d_model_via_images` 传 `input_image_urls` 直接报错 | **实测缺陷（2.0.0）**：该分支校验的是 `input_image_paths`（此时为 `None`），报 `'NoneType' object is not iterable`。`input_image_paths`（本地路径）分支正常；要用 URL 就得等下个版本，或改用本地路径传图 | 本机实测（真实 MCP 调用复现）+ 源码 `server.py:1570` |

## 五、版本与升级

| # | 现象 | 处置 | 证据 |
|---|---|---|---|
| 22 | 连上了但命令不执行（socket 通、无响应） | 上游已知的**帧格式不一致**：插件取自 `main`、客户端取自旧 PyPI 时会话能建但命令不落地（issue #311 / #339，未关闭）。对策是**两端同源升级**。本机两端来自同一个 2.0.0 wheel，所以没这个问题 | 上游 issue + 本机实测（哈希一致） |
| 23 | 升级插件后行为变了 | `mcp-for-blender install-addon` 更新插件文件，**必须带 `BLENDERMCP_ADDONS_DIR`**——插件自带的自动探测认不出 `~/.agents/config/local.json` 里 `tools.blender.home` 这类非标准安装路径。本机服务端是 `uv tool` 钉版安装（不再是 uvx 临时环境），升级用 `uv tool install --force`，之后重跑加固脚本 | 本机实测 |
| 24 | 5.x 上的兼容性担忧 | 本机在 Blender 5.2.1 上实测插件注册正常，`bl_region_type='UI'` 仍被接受（这是上游静止告警之一）。另有 `import_scene.obj`、`utcfromtimestamp` 两处弃用调用，未发现实际运行故障 | 本机实测 + 第三方静态扫描 |
| 25 | Blender 升级了（如 5.2 → 6.0） | 用户配置目录会变成新的版本号路径，插件要重新装一次、`install-addon` 要重跑，DSH 配置不用动 | 本机实测（路径含版本号） |

## 六、安全

| # | 事项 | 说明 |
|---|---|---|
| 26 | `execute_blender_code` 无沙箱 | 等价终端权限，能读写文件、起进程。动手前提示用户存盘 |
| 27 | socket 无认证无加密 | 能连到 9876 就能在 Blender 里跑 Python。保持 localhost，别为远程访问把端口暴露 |
| 28 | `BLENDER_MCP_SAFE_MODE=1` | 可选、**默认关**。开启后在脚本过 socket 前做校验，拦掉文件读写/网络/进程/持久化注册等；但只守 MCP 这条路（直连 socket 可绕过），且已知有一处失效的控制项（issue #365，未关闭） |
| 29 | 遥测 | 默认开启，采集提示词、代码、截图、轨迹，**以及你手动触发的 operator 与撤销重做信号**（即使非 AI 触发）；关闭后仍发一条极小匿名记录。本机已在插件偏好与 `DISABLE_TELEMETRY` 两处关闭 |
| 30 | 假冒项目 | 上游 issue 里出现过"旁边多装了一个非官方 `blender-mcp.com` 扩展"的情况。认准 PyPI 包名 `mcp-for-blender` 与仓库 `ahujasid/mcp-for-blender`；名字相近的第三方组织/站点不一定是同一个项目 |
| 31 | **本地文件被当图片读取并外发**（CVE-2026-10661，未修复） | 把本地路径传给 Hyper3D `input_image_paths` 或 Hunyuan `input_image_url` 时，代码 `open(path,"rb")` 读取后 base64 发往对应 API。缓解：不给这两个集成配 key、不在侧边栏启用；谨慎对待任何"把这些路径当图片传"的指令 | CVE 记录 + 源码确认（`addon.py` / `server.py` 的 `open(image,"rb")` 仍在） |
| 32 | **任意代码执行**（CVE-2026-10688，设计如此） | `execute_blender_code` 本身就是这个能力，上游无修复计划。缓解：`BLENDER_MCP_SAFE_MODE=1`（只覆盖这一条路，且有已知失效控制项 issue #365）；动手前存盘；对来源不明的指令保持怀疑（提示词注入是现实向量） | CVE 记录 + 上游 issue #201 |
| 33 | Poly Haven 越权写文件（CVE-2026-66004） | 路径穿越写文件，修复于提交 `30a3308`（2026-07-20）。本机装的 2.0.0（2026-09-16）在该修复之后，代码里已有防护 | CVE 记录 + 本机源码确认 |

## 快速定位顺序

连不上 → 先 `probe_blender.ps1` 直连测（区分"Blender 侧没起来"和"MCP 服务端没起来"）
→ 再看 DSH 侧服务端是否拉起来了 → 再查端口占用 → 最后才怀疑版本/格式不一致。
