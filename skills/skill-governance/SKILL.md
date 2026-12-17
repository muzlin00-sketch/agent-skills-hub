---
name: skill-governance
description: 新建技能前或审计技能库时，用于判定技能属于通用、本机适配还是项目专属，决定放进哪个仓库、安装到哪些机器，以及是否需要物理隔离。具体技能正文写法走 `skill-authoring`；跨机搬运走 `skill-sync`。
scope: universal
---

# 技能分类与治理

技能分档决定内容是否进入 GitHub 共享经验仓、如何在本机使用及是否需要物理隔离。这里的判据聚焦内容边界：通用方法与可共享开发技能可入仓；私人项目、公司内网与具体项目运维内容不入 GitHub。

## 四档与判据

| 档位 | 什么技能 | 存放 | 标记 | 装到哪 |
|---|---|---|---|---|
| **通用** `universal` | 与具体项目无关的方法、流程、工具用法 | GitHub 共享经验仓 | `scope: universal` | 按设备需要挂载 |
| **工作项目** `work` | 可跨设备复用的开发/工作技能，不含公司内网与具体项目运维信息 | GitHub 共享经验仓 | `scope: work` | 按设备需要挂载 |
| **本机适配** `personal` | 某台机器特有且已去私密标识的环境适配 | 仅在确有跨设备维护价值且内容可共享时入仓；否则留本地 | `scope: personal` + 本机配置登记 | 仅适用设备 |
| **私人/公司专属** `private` | 私人项目，或含公司内网与具体项目运维信息 | **不进 GitHub**；物理隔离在本机/内网外置目录 | `metadata.visibility: private`（适用时） | 通过 `paths.container-external` 在本机挂载 |

**工作项目与通用技能的区别**在适用场景，不在 Git 远端：两类均须可跨设备共享且不含隔离层内容。公司内网或具体公司项目运维技能无论 `scope` 如何，都应物理隔离在公司内网或本地外置目录，并以 `paths.container-external` 登记。

判定时先核对是否包含凭据、个人身份、私人项目、公司内网拓扑/IP 或具体项目运维内容；这些内容不进入 GitHub 共享经验仓，应由物理隔离目录承载。其余再按 `scope` 与适用范围分类。

## 怎么判定

不要靠读一遍正文拍脑袋，跑命令：

```bash
node ~/.agents/tools/skill-governance.mjs classify <技能名>
```

输出会给出档位、依据与不一致项。全库体检用 `audit`：

```bash
node ~/.agents/tools/skill-governance.mjs audit
```

`audit` 退出码非 0 就表示存在分类与标记不一致，逐条修完再提交。

## 归属不清时：出编号清单让用户逐条拍板

分类涉及「这个技能算谁的」，靠 AI 猜容易猜反——判错一档就是私人内容进了共享仓库，或者通用技能被锁死在单机。归属确实拿不准时，**给用户一份带序号的清单，让他对着序号回答**，比逐条问、或直接替他决定都可靠：

```bash
node ~/.agents/tools/skill-governance.mjs audit --list
```

输出形如：

```
    1. account-self-registration  [通用]
    3. ai-audio-video-deploy  [工作项目]
   12. dreamina-canvas-cli  [通用] ⚠
```

用户可以直接说「1、2、64 是私人的，带补充说明的只算它那一个」，你据此逐条执行 `classify` 与 `apply`。

清单按技能名排序时，序号便于跨机器和时间复现。因此需要用户按序号确认时，使用此固定排序；按分类分组会让序号随分类变化，不适合引用旧序号。

## 新建技能

```bash
node ~/.agents/tools/skill-governance.mjs new <技能名> --category <通用|本机|工作项目|私人项目> [--project <项目名>]
```

命令按档位生成正确的骨架：项目专属会自动加 `visibility: private` 与 `.gitignore` 排除项。**选档位前先问一句「这个技能离开本机还有用吗」**——答案决定档位，不是由作者喜好决定。

- 描述的是**某台机器**的环境 → 本机适配
- 描述的是**某个项目**的规范或流程 → 项目专属
- 描述的是**一类任务怎么做** → 通用

## 把已有技能改成项目专属

```bash
node ~/.agents/tools/skill-governance.mjs apply <技能名> --project <项目名>
git rm --cached -r skills/<技能名>    # 保留工作区文件，只取消跟踪
```

改完必须跑 `audit` 复核。若内容不符合共享边界，应将技能从仓库移出并物理隔离；从 Git 跟踪中移除不等于删除本地隔离副本。

## 一致性守卫

`node ~/.agents/tools/check-system.mjs` 已内置分类检查，三缺一就报错：

- 判为项目专属却没被 `.gitignore` 排除
- 判为项目专属却没标 `metadata.visibility: private`
- 判为项目专属却是 `scope: universal`（会被无差别挂载到所有设备）
- 被 `.gitignore` 排除但正文没有任何项目信号（排除项与判据脱节）
- 标了 private 却判为通用（正文可能含未登记的项目名）

守卫和命令共用同一分类内核，以减少标准分叉。若结论不一致，应先检查并修复内核或调用路径，而不是单独改其中一处结论。

## 为什么不能各治理各的

2026-12-01 实际发生过：两台机器的 AI 各自按自己的理解治理同一批技能，一台删、一台改成私有，结果产生 5 处冲突与一个月的返工。根因不是谁判断错了，而是**判据散落在多处**——技能正文、知识库规范、守卫脚本、`.gitignore` 各写一份，任一处理解偏差就分叉。

当前分类判据集中在 `tools/lib/skill-classify.mjs`，其他位置调用它。新增判定维度时同步调整内核与注册表，避免在其他位置另加分支。

## 相关

- 技能正文怎么写、中文元数据怎么填 → [技能编写规范](../skill-authoring/SKILL.md)
- 改完怎么通过 GitHub 经验仓推拉同步 → [GitHub 经验仓多设备同步](../skill-sync/SKILL.md)
- 私有边界的完整判据 → [知识库维护规范](../../knowledge/知识库/通用类/知识库维护规范.md)
