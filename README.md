# Mooz Agent Harness · 跨设备 Agent 规则、技能与知识库

把 Agent 的通用规则、技能和经验放进一份可维护、可跨设备同步的仓库。

网上能找到很多 `awesome-prompts` 和单独的 `SKILL.md`，但把文件收集起来，不会自动解决版本分散、规则冲突、入口失效和敏感资料误入 Git 的问题。这个仓库把共享内容放在明确的目录里，用脚本装配入口、生成目录并校验一致性。它服务于多种 Agent 工具和多台设备，也允许你只取一个技能，不必整套接入。

这里目前有 **46 项共享技能**和 **73 条知识资料**，覆盖工程设计、体系自维护、浏览器控制、内容创作、语音与多媒体等任务。比如 [`agent-system-bootstrap`](skills/agent-system-bootstrap/SKILL.md) 用于盘点并改造已有 Agent 规则与技能体系，[`hunyuan-3d`](skills/hunyuan-3d/SKILL.md) 用于混元 3D 资产生成。

## 按需开始

**只想试一个技能，约一分钟。** 从 [技能目录](skills/README.md) 找到适合的项目，阅读其 `SKILL.md`，再把对应目录复制到你的 Agent 工具能读取的技能位置。技能正文会写明适用场景和使用边界，只复制你需要的部分即可。

**想整理自己已有的 Agent 体系。** 先读 [`agent-system-bootstrap`](skills/agent-system-bootstrap/SKILL.md)。它会从只读盘点开始，梳理现有工具里的提示词、技能和经验，再制定迁移方案，适合已经积累了多套规则、内容重复或彼此冲突的情况。

**想在多台设备上挂载和同步。** 克隆仓库后，在仓库根目录运行：

```sh
node scripts/hub-maintenance.mjs mount
```

它会装配提示词和技能入口、接入 Git hooks 并执行对账。日常拉取、切换分支或变基后，hooks 会自动对账。内容更新后可运行：

```sh
node scripts/hub-maintenance.mjs reconcile
```

脚本按仓库路径工作，不把盘符写死，也不自动提交或推送。若启用自动同步，只做快进拉取，不自动 push。

## 给刚接入的 Agent

按这个顺序读取，按任务需要深入：

1. [`AGENTS.md`](AGENTS.md) — 共享规则和安全边界，动手前先读。
2. [`skills/`](skills/README.md) — 任务流程，按当前请求选择相关技能再读对应的 `SKILL.md`。
3. [`knowledge/`](knowledge/知识库/README.md) — 背景资料与规范，机器索引在 [`knowledge/index.json`](knowledge/index.json)。
4. [`tools/`](tools/README.md) — 可复用脚本和公共库，运行前先看说明与适用边界。

不要把本机凭据、个人身份资料、私人项目内容或公司内网信息带进共享仓库。需要本机差异时，放在本机配置或环境变量中。修改技能、知识、入口或工具后，按 [`hub-maintenance`](skills/hub-maintenance/SKILL.md) 的流程对账并校验。

## 仓库里有什么

| 路径 | 内容 |
| --- | --- |
| [`AGENTS.md`](AGENTS.md) | 所有入口共用的规则、安全边界和技能路由 |
| [`skills/`](skills/README.md) | 按任务触发的流程，每项技能独立维护 |
| [`knowledge/`](knowledge/知识库/README.md) | 分类资料与机器可读索引 |
| [`tools/`](tools/README.md) | 可复用脚本和公共库，可执行脚本登记在 `tools/registry.json` |
| [`scripts/`](scripts/) | 技能入口装配、生成与维护脚本 |
| [`config/`](config/) | 配置键注册表和派生模板，不存真实本机取值 |
| [`dsh/`](dsh/README.md) | 脱敏配置模板及用户自定义插件相关内容 |
| [`docs/`](docs/) | 跨仓库协议等补充说明 |

`dsh/plugins.manifest.json` 用于登记额外安装的第三方或社区插件。`dsh/plugins/` 收录用户自研或有自定义改动的源码。DSH 官方内置插件和 bundle 随 DSH 更新，不纳入同步清单。

## 为什么维护入口只有一个

[`scripts/hub-maintenance.mjs`](scripts/hub-maintenance.mjs) 是挂载和维护的机械入口。它只编排已有的链接装配、技能引导、目录生成、配置模板生成和校验脚本，不在第二处复制判定，也不另存一份技能清单。

这样的边界能让重复运行收敛到一致状态，同时保留内容治理与机械装配的分工。发生命名冲突、已有入口指向别处或本机配置缺失时，脚本会停止并报告，不覆盖现状。它不修改技能或知识正文，也不执行 Git 提交和推送。

改流程、加技能或调整校验时，别靠放宽测试让结果变绿。先在干净上下文里盲审改动和测试意图，再检查测试是否仍能拦住原本要拦的错误。仓库的共享规则要求按运行结果验收，避免改动者的上下文替代独立检查。

## 本机配置与安全

仓库只保存适合共享的通用资产。本机设备名册、项目目录、模型端点等差异放进本机配置；密钥、cookie 等凭据放在 `~/.agents/local/` 或环境变量中。真实值不写入仓库。

公司内网地址、设备指纹、私人项目资料和个人身份数据不属于共享内容。外置第三方技能只在本机登记并建立链接，不复制进公开仓库。安装与使用条款以对应官方渠道为准。

请勿在公开 Issue 中贴出密钥、访问令牌或其他敏感信息。安全问题的报告方式见 [`SECURITY.md`](SECURITY.md)。

## 本地校验

在仓库根目录运行：

```sh
node knowledge/tools/gen-readme.mjs
node knowledge/tools/check.mjs --private-guard
node tools/check-system.mjs
node tools/tests/test-config-core.mjs
node tools/tests/test-content-profiles.mjs
```

目录类 README 由生成器维护。更新技能元数据或知识索引后，重新生成目录并运行校验，不要手工修改生成结果。具体工具用法见 [`tools/README.md`](tools/README.md) 和对应技能正文。

## 可选的官方第三方技能

飞书 `lark-*` 和即梦 `dreamina-canvas-cli` 通过各自官方 CLI 安装，不由本仓库二次分发。安装后可登记本机路径：

```sh
node scripts/hub-maintenance.mjs register-external <name> --path <dir>
```

登记只写入本机配置并建立链接。官方技能的内容和使用条款以各自官方渠道为准。

## License

本项目采用 [MIT License](LICENSE)，Copyright (c) 2026 Mooz。第三方官方技能不随本仓库分发，其许可与使用条款以官方渠道为准。
