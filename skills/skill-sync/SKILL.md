---
name: skill-sync
description: 在新设备接入经验仓、同步跨设备通用资产、日常提交经验更新或处理 Git 同步冲突时使用；覆盖技能、全局提示词、知识库、工具脚本及可移植的 DSH 插件与预设配置。不负责同步本机凭据、私人项目技能或公司内网与具体项目运维内容。
scope: universal
---

# GitHub 经验仓多设备同步

公开 GitHub 经验仓 `muzlin00-sketch/mooz-agent-harness`（Mooz Agent Harness）是个人开发机、公司开发机、Mac 等设备唯一的 Agent 通用经验中心。各设备克隆同一仓库，以标准 Git 历史协作；共享范围包括 `AGENTS.md`、技能、知识库、跨平台工具，以及可移植的 DSH 插件与预设配置。

## 新设备接入

1. 将公开 GitHub 经验仓克隆到该设备计划使用的资产目录。
2. 在仓库根执行 `node scripts/hub-maintenance.mjs mount --with-autosync`（或先 `mount`，再运行 `node scripts/hub-auto-sync.mjs install`；可用 `--interval <分钟>` 调整间隔，默认每 60 分钟）：装配技能与全局提示词入口、把本机 `core.hooksPath` 接到 `.githooks`，跑一次完整对账与验证，并注册当前用户的静默定时同步。入口统一指向仓库真源。
   首次在 DSH 宿主挂载完成后，主动检查插件就绪：用 `list_subagent_models` 核对原生子代理插件的模型选择授权池，并按需对照 `dsh/plugins.manifest.json` 安装自定义插件。
3. 在 git 外创建 `~/.agents/config/local.json`，填写此设备所需的本机路径、环境与身份配置。凭据只放 `~/.agents/config/` 或 `~/.agents/local/`，不得复制进仓库。
4. 本地私有项目技能物理存放在 `~/.agents/local/skills-private/`，并通过 `paths.container-external` 登记；公司内网及具体项目运维技能保留在公司内网或本地外置目录，同样登记到 `paths.container-external`。这类目录本机可用，但不纳入仓库同步。
   私有技能与私有文档（`~/.agents/local/knowledge-private/`）跨同阵营设备可用 `node tools/private-bundle.mjs export/import` 打包手动同步，包内含 SHA-256 校验；导出可用 `--include-devices` 带入非密钥 `devices.local.json`，导入后运行 `node scripts/hub-maintenance.mjs mount` 对账挂链。
5. 如需单独复核，运行 `node tools/skill-governance.mjs verify`，确认入口、内容与本机配置符合治理边界（`mount` 与 `pre-push` 也会执行）。

## 日常推拉闭环

```bash
git pull --rebase
# 处理本地经验变更
node tools/skill-governance.mjs verify
git status --short
git diff
git add <明确的共享文件路径>
git commit -m "更新共享经验"
git push
```

接入 `mount` 后，`git pull --rebase` 结束会由 `.githooks` 的 `post-merge` / `post-rewrite` 自动对账并把新技能挂到本机；若钩子未生效，在仓库根重新运行 `node scripts/hub-maintenance.mjs mount`。

**定时自动同步**：`node scripts/hub-auto-sync.mjs sync [--quiet]` 只对有已配置上游的跟踪分支执行限时 `git fetch`，并且仅在工作区完全干净（无未提交改动、无未跟踪文件）、无 Git 锁或未完成操作、没有本地领先提交且远端有新提交时执行 `git merge --ff-only @{u}`。同步成功时保留已挂载的 `post-merge` 对账入口；脏现场、分叉/领先、无上游、锁忙、钩子未启用均原地跳过，离线或超时只记录 `network-error`。**绝不自动 push，绝不 stash/rebase/reset，绝不覆盖脏现场。** 状态和精简日志在 `~/.agents/local/hub-auto-sync.state.json` / `hub-auto-sync.log`；用 `node scripts/hub-auto-sync.mjs status [--json]` 检查，`uninstall [--dry-run]` 移除定时任务。其他设备的任务只在自己的 Home 下注册，需分别安装。

推送前必须通过 `node tools/skill-governance.mjs verify`；该验证包含 `--private-guard` 隐私守卫。并复核敏感词、凭据、私人域名和内网地址，确认没有将本机或公司隔离信息纳入待提交差异。提交身份使用 GitHub noreply 邮箱。拉取先用 `git pull --rebase` 整合远端提交，检查冲突和最终差异，再按同一验证要求推送。

## 冲突处理

1. 保留双方变更，先阅读冲突文件及提交上下文，不以整文件覆盖代替判断。
2. 对共享方法、流程与知识合并为一份当前终态；若内容实际属于不同适用条件，明确写成条件分支。
3. 对不确定归属或可能涉及隐私的内容，先从共享提交中移除并核实边界；本地隔离资产不通过 Git 冲突合并。
4. 完成后运行 `node tools/skill-governance.mjs verify`，检查差异与敏感信息，再继续提交和推送。

## 共享与隔离

- 入仓：通用方法论、可跨设备复用的开发/工作技能、通用知识、全局提示词、跨平台工具，以及可移植的 DSH 插件和预设骨架。
- 不入仓：任何密钥或凭据、个人身份信息、私人项目资料、公司内网拓扑/IP、公司内网或具体项目运维内容。
- 私人及公司专属技能通过物理外置目录隔离，并以 `paths.container-external` 挂载；不要复制到仓库后依靠标签或忽略规则假装隔离。
- 单机取值保存在 `~/.agents/config/local.json` 与 `~/.agents/local/`，这些位置永不纳入 Git。
- 私有包不入共享仓、不传公开渠道；导入默认跳过已存在的内容，确认覆盖才用 `--force`（旧内容先备份）。包内不包含凭据、密钥、配置 secrets、`.DS_Store` 或备份文件。

## 相关

- 技能归属与入仓判据 → [技能分类与治理](../skill-governance/SKILL.md)
- 技能正文写法 → [技能编写规范](../skill-authoring/SKILL.md)
