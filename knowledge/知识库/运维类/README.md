# 运维类

工具接入、环境配置与显存预算。

[返回总目录](../README.md) · [机器索引](../../index.json) · [技能目录](../../../skills/README.md)

> 自动生成，请修改 index.json 后重新运行生成器。库内位置相对本目录；external:// 不是浏览器链接，按本机配置里的 roots.* 解析后读取（缺键即这台机器没有那份资料）。历史归档和项目资料不自动成为全局规则。

## 维护规范与当前流程

| 文档名 | 简述 / 何时读 | 位置（相对本目录） | 权威 / 状态 · 更新 | id |
|---|---|---|---|---|
| [中文界面与编码规范](<中文界面与编码规范.md>) | 技能与插件的中文显示名、UTF-8 编码、唯一真源与硬链接重建的操作口径；新建或更新技能/插件、前端出现英文名或乱码时阅读。 | `中文界面与编码规范.md` | implementation / active · 2026-11-12 | `dev.spec.chinese-ui-encoding` |
| [浏览器控制栈（Playwright MCP + agent-browser + chrome-devtools）](<浏览器控制栈.md>) | 本机浏览器栈三层分工（MCP 保交互 / agent-browser 保读取 / chrome-devtools 按需调试）：权威配置在 ~/.dsh/cordis.patch.yml、0.0.84 参数含义、同页面输出体积实测、登录态三种桥接与 profile 独占、热重启语义、CDP 端口不可用之坑、生态对照与升级回归清单。 | `浏览器控制栈.md` | implementation / active · 2026-11-08 | `ops.spec.browser-stack` |
| [Codex 模型目录字段与排障（本机实测）](<Codex配置与模型目录.md>) | 本机 Codex 的模型目录结构（model_catalog_json 指向 models[]，slug 必须与 provider 模型名逐字一致）、关键能力字段、两段式 codex exec 最小验收，以及症状→字段的排查优先顺序。 | `Codex配置与模型目录.md` | implementation / active · 2026-12-16 | `ops.spec.codex-model-catalog` |
| [DSH 提示词变量与桌面版升级（机器专属）](<DSH提示词与桌面版升级.md>) | DSH 系统提示词只注册 {{model}}/{{provider}} 两个变量，未注册变量会让整回合报错；含开发 Mac 上重启 dsh web、升级桌面版 App 的踩坑与签名校验口径。Windows 开发主机重启走 dsh-platform 技能脚本。 | `DSH提示词与桌面版升级.md` | implementation / active · 2026-11-12 | `ops.spec.dsh-prompt-desktop-upgrade` |
| [DSH 模型 provider 与线协议（12ai 中转实测）](<DSH模型provider与协议.md>) | dsh-llm-pi-ai 的 api 只能按 provider 设（模型条目无 api 字段）；12ai 中转的 /responses 对 Gemini 必报 500 convert_request_failed 而 /chat/completions 正常，故把 Gemini 拆成 ai12-gemini / ai12mini-gemini 走 openai-completions。含逐模型实测对照与排障顺序。 | `DSH模型provider与协议.md` | implementation / active · 2026-11-09 | `ops.spec.dsh-provider-protocol` |
| [本机联网搜索通道（DSH ctx.web provider 插件）](<本机联网搜索通道.md>) | 本机 web_search 由 DSH 的 ctx.web seam 与某个搜索 provider 插件提供（本机挂 dsh-web-search-duckduckgo，DDG Lite 免 key）；含分层职责、自检排障、换 provider 步骤与重启语义，未挂载或报错时走 web-research-free 脚本兜底。 | `本机联网搜索通道.md` | implementation / active · 2026-11-27 | `ops.spec.search-channel` |
| [共享工具目录（agent 共用，ffmpeg 等二进制单一副本）](<共享工具目录.md>) | 约定跨技能复用的本地二进制放在 ~/.agents/tools/bin（不入备份），脚本按 FFMPEG→共享目录→技能内→PATH 顺序定位；新增共享工具在此登记。 | `共享工具目录.md` | canonical / active · 2026-12-16 | `shared.spec.shared-tools` |
| [本机配置与工具路径（集中登记）](<本机配置与工具路径.md>) | 键名统一登记在仓库 config/registry.json，本机取值写 ~/.agents/config/local.json（旧 tool-paths.json 只读回退）；取值顺序为 override→环境变量→兼容别名→本机配置→注册表默认→兜底，Node/Python/PowerShell 三端读取库同口径，模板由注册表派生；统一凭据仓 vault 的 id 命名空间与解析顺序（显式参数 > 环境变量 > 统一 vault > runtime.env-file > 工作副本兜底）见「统一凭据仓（vault）与解析口径」一节。 | `本机配置与工具路径.md` | canonical / active · 2026-12-15 | `shared.spec.tool-paths` |

## 详细参考：按任务读取

| 文档名 | 简述 / 何时读 | 位置（相对本目录） | 权威 / 状态 · 更新 | id |
|---|---|---|---|---|
| [显存预算与归因纪律（12GB 卡实测占用构成 + 测量命令）](<显存预算与归因纪律.md>) | 用于说明显存预算与归因纪律的通用方法、流程和判断依据；遇到相应任务或需要选择执行路径时阅读。 | `显存预算与归因纪律.md` | canonical / active · 2026-09-19 | `gpu.method.vram-budget` |
| [Windows 输出编码与终端](<Windows输出编码与终端.md>) | Windows 终端中文输出乱码的成因与规避（区域设置、代码页、pwsh 7 vs 5.1），以及跨平台终端差异；机器专属，不参与跨机同步。 | `Windows输出编码与终端.md` | implementation / active · 2026-11-23 | `ops.spec.windows-terminal-encoding` |
