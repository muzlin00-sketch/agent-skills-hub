# 第三方许可与归属声明

本仓库（Mooz Agent Harness，仓库名 `mooz-agent-harness`）包含项目自身内容与随技能打包的第三方衍生内容。根目录 [LICENSE](LICENSE) 的 MIT 许可只覆盖项目自身原创内容，不覆盖下列第三方组件；第三方组件适用各自随附的许可与归属要求。

## 1. 项目自身：MIT

项目自身原创内容采用 MIT License，Copyright (c) 2026 Mooz。完整许可全文见根目录 [LICENSE](LICENSE)。

## 2. ui-styling：Apache License 2.0

- 目录：`skills/ui-build/ui-styling/`
- 上游：<https://github.com/NextLevelbuilder/UI-UX-Pro-Max-Skill>，对应上游路径 `.claude/skills/ui-styling/`
- 许可：Apache License 2.0，完整许可全文保留在同目录 [LICENSE.txt](skills/ui-build/ui-styling/LICENSE.txt)
- 归属：`SKILL.md` 元数据标注 `author: claudekit`，源自 Claude 生态 / claudekit 的上游内容。

该目录自带的 `LICENSE.txt` 为 Apache-2.0，而上游 `SKILL.md` 的 frontmatter 仍标注 `license: MIT`，上游元数据与许可文件本身不一致。本地保守地以随目录提供的 `LICENSE.txt`（Apache-2.0）为准，不擅自改许可，保留上游元数据与许可文件原样；该组件的许可与归属要求独立于本仓库根的 MIT 许可。

## 3. ui-ux-pro-max：MIT

- 目录：`skills/ui-build/ui-ux-pro-max/`
- 上游：<https://github.com/NextLevelbuilder/UI-UX-Pro-Max-Skill>
- 许可：MIT License，Copyright (c) 2024 Next Level Builder。许可全文与上游 URL 见同目录 [LICENSE](skills/ui-build/ui-ux-pro-max/LICENSE)。

## 4. 同源上游的其他 ui-build 子技能：MIT

以下目录含源自同一上游仓库对应 `.claude/skills/` 的改写内容，原文件均保留；其元数据标注 `author: claudekit`、`license: MIT`，上游衍生部分适用上述 MIT 许可与版权行（Copyright (c) 2024 Next Level Builder），不因本地改写而改由仓库根 MIT 独占许可：

- `skills/ui-build/design-system/`（对应上游 `.claude/skills/design-system/`）
- `skills/ui-build/visual/brand/`（对应上游 `.claude/skills/brand/`）
- `skills/ui-build/visual/design/`（对应上游 `.claude/skills/design/`）
- `skills/ui-build/visual/banner-design/`（对应上游 `.claude/skills/banner-design/`）

上游 MIT 许可全文见 [skills/ui-build/ui-ux-pro-max/LICENSE](skills/ui-build/ui-ux-pro-max/LICENSE)。

## 5. 不随仓库分发的官方技能

官方飞书、即梦等技能不随本仓库分发，不在本仓库的许可授予范围内；它们通过官方渠道安装和使用，许可与使用条款以官方渠道为准。

## 再分发提示

上述 `ui-styling`、`ui-ux-pro-max` 及同源上游衍生内容都是随技能打包的第三方衍生内容。再分发本仓库或其技能子目录时，请保留相应的许可全文、版权行与归属说明，并维持各组件的许可边界；根目录 MIT 许可不能替代或覆盖它们。
