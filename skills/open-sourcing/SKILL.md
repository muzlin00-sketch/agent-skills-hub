---
name: open-sourcing
description: 把本地私有项目按规范开源到 GitHub 前使用：查密钥与隐私信息泄漏（含 Git 历史、CI 日志、release、issue）、去个人与硬编码路径、选许可证、补文档与 CI、配置发布流程。触发于"开源这个项目""准备公开发布""仓库转公开""检查开源就绪度""选开源许可证""配发布自动化"；已在维护的公开仓库日常开发、审计第三方代码漏洞不触发。
scope: universal
---

# 仓库开源准备

核心铁律：先做密钥与敏感信息审计（曾含密钥/客户数据的历史一律新建仓库复制当前树，不靠改写历史洗白），再跑就绪度检查、补文档与许可证、加固 CI 与发布流程。

## 本机执行（Windows / PowerShell 7）

- 两个脚本在仓库根用 Git Bash 执行：`& "$env:ProgramFiles\Git\bin\bash.exe" -c 'bash scripts/detect_org.sh'` 与 `bash scripts/check_readiness.sh`。
- `gitleaks` 已装（winget 二进制在 `%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gitleaks.Gitleaks_Microsoft.Winget.Source_8wekyb3d8bbwe\`）：扫工作树用 `gitleaks dir <路径>`，扫 Git 历史用 `gitleaks git <仓库路径>`，输出带 `--redact`；以输出 `no leaks found`（退出码 0）或发现泄漏（退出码 1）判定，注意官方 allowlist 中的云访问密钥示例值不会报警。
- 版本控制、发布与 `gh` 直接用 PowerShell；需要 GitHub 身份时按 [github-auth](../github-auth/SKILL.md) 取凭据，不把 token 写进命令、配置或文档。

## 九步工序速查

1. **识别组织策略（Step 1）**：运行 `scripts/detect_org.sh`；若输出 `trailofbits` 则加载 [references/trailofbits.md](references/trailofbits.md)，`generic` 则按通用规范执行。
2. **密钥与隐私审计（Step 2）**：首要不可逆步骤；用 `gitleaks git . --redact` 扫全历史，并核查 Actions 日志/产物、旧 Release、Issue/PR 与 Wiki；凡曾含密钥或客户数据一律新建干净仓库复制当前树，公开后开启 Secret Scanning 与 Push Protection。
3. **就绪度检查（Step 3）**：运行 `scripts/check_readiness.sh`，对照缺失项（README、LICENSE、CONTRIBUTING、SECURITY.md、CI、测试、semver 标签）与高危跟踪文件逐项同用户确认取舍。
4. **完善文档（Step 4）**：确认 README 覆盖用途、全新克隆可复现的安装构建、可复制示例、贡献方式与许可证声明；补齐 `SECURITY.md`、API 文档（如 GitHub Pages）及外部协作所需的行为准则。
5. **选定许可证（Step 5）**：无许可证即非开源；按 [references/licensing.md](references/licensing.md) 选型（宽松默认 Apache 2.0，防竞品私有化改用 AGPLv3，非代码用 CC），确保 `LICENSE`、包清单 SPDX 与 README 三处一致。
6. **测试与 CI 加固（Step 6）**：确保默认分支测试通过并在 PR 矩阵运行，强制格式化与 lint（尊重现有工具，仅缺失类别时补默认）；第三方 Action 锁定完整 commit SHA、配置最小权限 `permissions: {}`，并用 `zizmor` 与 `actionlint` 审计。
7. **仓库设置（Step 7）**：开启默认分支保护/Rulesets（禁强推、必走 PR 与状态检查），配置 Dependabot/Renovate 分组更新与冷却期（如 7 天），补 `.editorconfig` 与分类标签。
8. **版本与自动发布（Step 8）**：按 semver 打 `vX.Y.Z`（预发布用 `-rc.N`/`-pre.N`），由 tag 触发 CI 自动构建发布，使用组织账号与 OIDC Trusted Publishing 代替长期 token。
9. **语言专项规范（Step 9）**：按标志文件查阅对应打包与质量规范——Python (`pyproject.toml`/`setup.py`) 见 [references/python.md](references/python.md)、C/C++ (`CMakeLists.txt`/`Makefile`) 见 [references/c-cpp.md](references/c-cpp.md)、Rust (`Cargo.toml`) 见 [references/rust.md](references/rust.md)、Go (`go.mod`) 见 [references/go.md](references/go.md)、JS/TS (`package.json`) 见 [references/javascript.md](references/javascript.md)、Ruby (`Gemfile`/`*.gemspec`) 见 [references/ruby.md](references/ruby.md)。

正式公开前在干净目录按 README 完整试跑构建、复核 `check_readiness.sh` 与密钥审计结果。完整英文细则与 Final Review 见 [references/workflow-checklist.md](references/workflow-checklist.md)。
