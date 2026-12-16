<#
.SYNOPSIS
    延迟应用远控插件配置：等一会儿 → 安全重启 DSH → 重启后自检。

.DESCRIPTION
    配置（profile/package.json 的依赖与 bundle、cordis.patch.yml 的 trustedHosts）
    只在 DSH 启动时读取，所以必须重启一次。本脚本由 WMI 脱离启动，先睡 DelaySeconds
    再动手，这样发起方还有时间把话说完，用户也能先看到提示。

    重启用 dsh-platform 技能里的安全重启脚本（自带宽限期、回滚、健康检查）。
    重启完立刻跑 dsh-remote-verify.ps1，结果写 ~/.dsh/logs/dsh-remote-apply.log。

.PARAMETER DelaySeconds
    延迟秒数，默认 90。

.EXAMPLE
    pwsh -NoProfile -File dsh-remote-apply.ps1 -DelaySeconds 90
#>
[CmdletBinding()]
param([int]$DelaySeconds = 90)

$logPath = Join-Path $env:USERPROFILE '.dsh\logs\dsh-remote-apply.log'
$restartScript = Join-Path $env:USERPROFILE '.agents\skills\dsh-platform\scripts\restart-dsh.ps1'
$verifyScript = Join-Path $env:USERPROFILE '.agents\tools\ops\dsh-remote-verify.ps1'

$logDir = Split-Path -Parent $logPath
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

function Write-ApplyLog {
    param([string]$Message)
    Add-Content -LiteralPath $logPath -Value ('{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message) -Encoding utf8
}

Write-ApplyLog ("已排期：{0} 秒后重启 DSH 以加载远控插件" -f $DelaySeconds)
Start-Sleep -Seconds $DelaySeconds

if (-not (Test-Path -LiteralPath $restartScript)) {
    Write-ApplyLog "找不到重启脚本：$restartScript"
    return
}

Write-ApplyLog '开始安全重启'
& pwsh.exe -NoProfile -File $restartScript *>> $logPath
Write-ApplyLog '重启脚本返回，开始自检'

if (Test-Path -LiteralPath $verifyScript) {
    & pwsh.exe -NoProfile -File $verifyScript *>> $logPath
} else {
    Write-ApplyLog "找不到自检脚本：$verifyScript"
}
Write-ApplyLog '流程结束'
