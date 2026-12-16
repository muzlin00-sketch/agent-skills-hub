# Agent Skills Hub

面向多设备的 Agent 经验中心仓库，供个人开发机、公司开发机、Mac 等设备通过标准 Git 同步可共享的通用资产，包括全局提示词、技能、知识库、跨平台工具脚本，以及可移植的 DSH 插件与预设配置。凭据、个人身份与私人项目资料、公司内网及具体项目运维内容留在各自本地或内网隔离层，不进入 GitHub 共享仓库。

## 快速起步（两种用法）

- **轻量试用（零配置）**：不需要整套脚手架或注册表——直接从 `skills/` 挑 1–2 个感兴趣的技能目录复制到你的 Agent 工具技能目录即可使用，或单独参考 [AGENTS.md](AGENTS.md) 与 [知识库](knowledge/知识库/README.md)。
- **完整体系挂载（多设备同步）**：克隆本仓后在根目录执行 `node scripts/hub-maintenance.mjs mount`，自动完成全局提示词与技能链接装配、接入 `.githooks`（拉取/切分支/变基后自动对账）并跑全量校验；按需在 `~/.agents/config/local.json` 写入本机配置（绝不入 Git）。

## 快速导航

- [全局共享准则](AGENTS.md)
- [技能总目录](skills/README.md)（46 个技能）
- [知识库总目录](knowledge/知识库/README.md)（64 条资料，机器索引见 [knowledge/index.json](knowledge/index.json)）
- [工具说明](tools/README.md)

## 目录结构

| 路径 | 内容 |
|---|---|
| `AGENTS.md` | 所有入口共用的核心约束、安全边界与路由 |
| `skills/` | 一个技能一个目录：`SKILL.md`、`agents/openai.yaml`，以及该技能自带的 `references/`、`scripts/` 等 |
| `knowledge/` | 分类知识文档、`index.json` 机器索引与目录生成/校验工具 |
| [`dsh/`](dsh/README.md) | 脱敏配置模板与用户自定义插件。`plugins.manifest.json` 只登记额外安装的第三方或社区插件包名或 Git 仓库地址；`plugins/` 只收录用户自研或自定义改动的干净源码。官方内置插件和 bundle 随 DSH 更新，不纳入同步清单。 |
| `tools/` | 可复用的脚本与公共库；新增可执行脚本需在 `tools/registry.json` 登记 |
| `scripts/` | 技能入口、链接装配与回归脚本 |
| `config/` | 配置键注册表与派生模板；真实本机取值不在此处 |
| `docs/` | 跨仓库协议等补充说明 |

## 使用方式

1. 先读 [AGENTS.md](AGENTS.md)，再按任务从 [技能总目录](skills/README.md) 选择技能；需要背景资料时查 [知识库总目录](knowledge/知识库/README.md)。
2. 本机路径、模型端点等差异写入 `~/.agents/config/local.json`（或对应环境变量）；密钥、cookie 等只放 `~/.agents/local/` 或环境变量，不写进仓库。
3. 真实设备名册、项目根目录等属于本机私有数据，放 `~/.agents/config/`；仓库不包含公司内网地址或设备指纹。
4. 目录页 `README.md` 均由生成器产出，不要手改；修改 `skills/` 元数据或 `knowledge/index.json` 后重新生成。
5. 新机器或新克隆先运行 `node scripts/hub-maintenance.mjs mount`，之后修改技能、知识、入口、工具或外置登记后运行 `node scripts/hub-maintenance.mjs reconcile`；`.githooks` 会在拉取、切分支和变基后自动对账，流程见 [hub-maintenance](skills/hub-maintenance/SKILL.md)。

## 可选第三方官方技能

飞书 `lark-*` 与即梦 `dreamina-canvas-cli` 请通过各自官方 CLI 安装，不随本仓二次分发（内容与使用条款以官方渠道为准）。安装后用 `node scripts/hub-maintenance.mjs register-external <name> --path <dir>` 登记到本机 `paths.container-external` 并建链，也可手工维护 `~/.agents/config/local.json` 中的登记。

## 本地校验

在仓库根目录执行：

```powershell
node knowledge/tools/gen-readme.mjs
node knowledge/tools/check.mjs --private-guard
node tools/check-system.mjs
node tools/tests/test-config-core.mjs
node tools/tests/test-content-profiles.mjs
```

`tools/README.md` 与各技能正文中给出了具体脚本的用法和适用边界。

## 安全

请勿在公开 Issue 中披露敏感信息；疑似泄露或安全问题的报告方式见 [SECURITY.md](SECURITY.md)。

## License（MIT）

本项目以 [MIT License](LICENSE) 开源，Copyright (c) 2026 Mooz。第三方官方技能不随本仓分发，其许可与使用条款以各自官方渠道为准。
