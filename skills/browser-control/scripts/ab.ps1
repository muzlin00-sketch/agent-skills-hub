# agent-browser 的本机包装：固定 Edge 可执行文件与默认 profile，其余参数原样转发。
# 用途：避免每个调用点都要先设 AGENT_BROWSER_EXECUTABLE_PATH，否则裸跑会报
# "Auto-launch failed: Chrome not found"（本机只装了 Edge）。
# 用法：pwsh -NoProfile -File ab.ps1 open https://example.com
#       pwsh -NoProfile -File ab.ps1 read
param(
    [Parameter(ValueFromRemainingArguments = $true)][string[]]$CommandArgs
)

$ErrorActionPreference = 'Stop'

# Edge 路径：可选的本机配置覆盖（键 tools.browser.edge）> 标准安装目录候选。
# 标准目录由 ProgramFiles 环境变量拼出（32 位优先）；32 位系统没有 ProgramFiles(x86)，该候选自动跳过。
# ProgramFiles(x86) 必须用 ${env:ProgramFiles(x86)} 花括号形式；不加花括号会把 "(x86)" 当字面量拼在 Program Files 之后。
$edgeOverride = $null
$configLib = Join-Path $PSScriptRoot '..\..\..\tools\lib\config.ps1'
if (Test-Path -LiteralPath $configLib) {
    # 点源放在 try 里：config.ps1 读取失败时保持 $null，继续用环境变量拼出的候选。
    try {
        . $configLib
        $edgeOverride = Get-AgentConfig -Key 'tools.browser.edge'
    } catch { $edgeOverride = $null }
}
$edgeCandidates = @($edgeOverride)
if (${env:ProgramFiles(x86)}) { $edgeCandidates += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe') }
if ($env:ProgramFiles) { $edgeCandidates += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe') }
$edge = $edgeCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1

if (-not $edge) {
    Write-Error '找不到 Edge（msedge.exe）。安装 Edge 或改用 --executable-path 指向可用浏览器。'
    exit 1
}

$env:AGENT_BROWSER_EXECUTABLE_PATH = $edge
if (-not $env:AGENT_BROWSER_PROFILE) {
    $profile = Join-Path $env:LOCALAPPDATA 'agent-browser-profile'
    New-Item -ItemType Directory -Path $profile -Force | Out-Null
    $profileArg = @('--profile', $profile)
}

$ab = Get-Command agent-browser -ErrorAction SilentlyContinue
if (-not $ab) {
    Write-Error '找不到 agent-browser，先 npm i -g agent-browser'
    exit 1
}

if ($CommandArgs -contains '--profile' -or $CommandArgs -contains '--cdp' -or $CommandArgs -contains '--state') {
    $profileArg = @()
}

& $ab.Source @profileArg @CommandArgs
exit $LASTEXITCODE
