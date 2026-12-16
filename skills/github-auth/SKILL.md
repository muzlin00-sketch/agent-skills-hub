---
name: github-auth
description: 在需要用户 GitHub 身份的仓库访问、推送、开 PR 或凭据故障排查时引用本机凭据；公开资料检索和普通本地 Git 操作无需加载或读取 token。
scope: universal
---

# GitHub 凭据引用

1. 先核对任务授权、目标仓库、当前 remote 与分支；沿用已授权的推送或 PR 范围。凭据存在不代表可访问任意仓库。
2. 优先现有可用的 `gh` 身份；需要 helper 时使用 [gh_token.mjs](scripts/gh_token.mjs)。实际顺序是 `GH_TOKEN` → `GITHUB_TOKEN` 环境变量 → `${DSH_HOME}/.credentials.yaml` 的 `refs.GH_TOKEN` 或 `refs.GITHUB_TOKEN` → `${DSH_HOME}/gh-token.txt`；`DSH_HOME` 默认用户目录下 `.dsh`。不要为审计或普通本地操作读取凭据。
3. helper 无参数会输出完整 token，只用于进程内捕获，不直接运行到聊天日志；`--mask` 输出部分掩码，`--where` 也含部分掩码和长度，均按需要使用。`--check` 会调用 GitHub API，属于联网身份验证。
4. GitHub 操作用 `GH_TOKEN` 注入当前子进程；Git 推送使用不含 token 的 HTTPS remote，通过现有 Git credential helper 或 `gh auth git-credential` 取凭据。不把 token 拼入 URL、命令参数、配置、日志、文档、提交或 PR 正文。
5. fork、push、PR 分别检查返回结果；权限依仓库、组织政策与操作确认，不宣称固定两项权限能覆盖所有 fork/PR。已泄露 token 及时撤销或轮换，不继续复用。

在独立 PowerShell 7 脚本中捕获并恢复环境值；下列身份检查仅在任务需要联网验证时运行：

```powershell
$previousGhToken = $env:GH_TOKEN
try {
    $env:GH_TOKEN = node "$env:USERPROFILE/.agents/skills/github-auth/scripts/gh_token.mjs"
    if ($LASTEXITCODE -ne 0) { throw 'GitHub 凭据解析失败' }
    gh api user --jq .login
    # Git 示例：git -c 'credential.helper=!gh auth git-credential' push <不含凭据的HTTPS地址> <分支>
    # PR 正文通过 gh pr create --body-file <文件> 传入。
} finally { $env:GH_TOKEN = $previousGhToken }
```

凭据只在必要进程中使用，不将其他服务的凭据来源类推为与此 helper 相同。
