# 只读核对本机浏览器控制栈：版本、运行参数、产物目录、Edge 路径。
# 不启动浏览器、不改配置、不打印任何凭据值。
# 用法：pwsh -NoProfile -File verify-browser-stack.ps1 [-Json]
param([switch]$Json)

$ErrorActionPreference = 'Continue'
$result = [ordered]@{}

# 1) Playwright MCP 安装版本与内置 playwright 版本
$mcpRoot = Join-Path $env:APPDATA 'npm\node_modules\@playwright\mcp'
if (Test-Path (Join-Path $mcpRoot 'package.json')) {
    $pkg = Get-Content (Join-Path $mcpRoot 'package.json') -Raw | ConvertFrom-Json
    $result.playwrightMcpVersion = $pkg.version
    $result.playwrightCore = $pkg.dependencies.'playwright-core'
} else {
    $result.playwrightMcpVersion = 'not installed'
    $result.playwrightCore = $null
}

# 2) 运行中的 MCP 子进程实际命令行（判断配置是否已生效）
$proc = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match '@playwright[/\\]mcp' } |
    Select-Object -First 1
if ($proc) {
    $result.mcpPid = $proc.ProcessId
    $result.mcpStarted = $proc.CreationDate
    $result.mcpCommandLine = $proc.CommandLine
    # 布尔开关没有取值，不能按「取下一个 token」处理——否则 --headless 会被显示成
    # 它后面那个 --user-data-dir，看起来像没配 headless（2026-11-22 实际踩到）
    $boolFlags = @('--headless', '--isolated', '--mobile', '--no-sandbox', '--sandbox', '--extension')
    foreach ($flag in @('--browser', '--headless', '--caps', '--user-data-dir', '--output-dir', '--redact-url-params', '--output-max-size', '--console-level')) {
        $idx = $proc.CommandLine.IndexOf($flag)
        if ($idx -ge 0) {
            if ($boolFlags -contains $flag) {
                $result["flag$flag"] = 'on'
                continue
            }
            $tail = $proc.CommandLine.Substring($idx + $flag.Length).Trim()
            # 值可能带空格（例如中文目录），命令行里以双引号包裹，先按引号取
            if ($tail.StartsWith('"')) {
                $result["flag$flag"] = ($tail -split '"')[1]
            } else {
                $result["flag$flag"] = ($tail -split '\s+')[0]
            }
        }
    }
} else {
    $result.mcpPid = $null
    $result.mcpCommandLine = 'no running @playwright/mcp process'
}

# 3) agent-browser
$ab = Get-Command agent-browser -ErrorAction SilentlyContinue
if ($ab) {
    $result.agentBrowser = (& $ab.Source --version 2>&1 | Out-String).Trim()
    $result.agentBrowserPath = $ab.Source
} else {
    $result.agentBrowser = 'not installed'
}

# 4) chrome-devtools（按需 CLI，不常驻）
$cd = Get-Command chrome-devtools -ErrorAction SilentlyContinue
$result.chromeDevtoolsCli = if ($cd) { $cd.Source } else { 'not installed' }

# 5) 浏览器可执行文件
# 路径来源：可选的本机配置覆盖（键 tools.browser.edge / tools.browser.chrome）> 标准安装目录候选。
# 标准目录由 ProgramFiles 环境变量拼出（32 位优先）；32 位系统没有 ProgramFiles(x86)，该候选自动跳过。
# ProgramFiles(x86) 必须用 ${env:ProgramFiles(x86)} 花括号形式；不加花括号会把 "(x86)" 当字面量拼在 Program Files 之后。
function Get-ConfiguredBrowserPath([string]$ConfigKey) {
    $configLib = Join-Path $PSScriptRoot '..\..\..\tools\lib\config.ps1'
    if (-not (Test-Path -LiteralPath $configLib)) { return $null }
    # 点源放在函数作用域：config.ps1 自带 param($Key, $Json …)，点源到脚本顶层会覆盖同名变量（如 -Json 开关）。
    try {
        . $configLib
        return Get-AgentConfig -Key $ConfigKey
    } catch { return $null }
}
$edgeCandidates = @(Get-ConfiguredBrowserPath 'tools.browser.edge')
if (${env:ProgramFiles(x86)}) { $edgeCandidates += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe') }
if ($env:ProgramFiles) { $edgeCandidates += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe') }
$edge = $edgeCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
$result.edgePath = if ($edge) { $edge } else { 'not found' }
$chromeCandidates = @(Get-ConfiguredBrowserPath 'tools.browser.chrome')
if ($env:ProgramFiles) { $chromeCandidates += (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe') }
if (${env:ProgramFiles(x86)}) { $chromeCandidates += (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe') }
$result.chromePath = $chromeCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1

# 6) 产物目录体积
$outDir = if ($result['flag--output-dir']) { $result['flag--output-dir'] } else { $null }
if ($outDir -and (Test-Path $outDir)) {
    $files = Get-ChildItem -LiteralPath $outDir -File -ErrorAction SilentlyContinue
    $sum = ($files | Measure-Object -Property Length -Sum).Sum
    $result.outputDir = $outDir
    $result.outputFiles = $files.Count
    $result.outputMB = [math]::Round(($sum / 1MB), 1)
} else {
    $result.outputDir = $outDir
    $result.outputFiles = 0
    $result.outputMB = 0
}

if ($Json) {
    $result | ConvertTo-Json -Depth 4
    return
}

Write-Output ('Playwright MCP      : {0}  (内置 playwright-core {1})' -f $result.playwrightMcpVersion, $result.playwrightCore)
if ($result.mcpPid) {
    Write-Output ('运行中 MCP 子进程   : PID {0}, 启动于 {1}' -f $result.mcpPid, $result.mcpStarted)
    foreach ($k in @('--browser', '--headless', '--caps', '--user-data-dir', '--output-dir', '--redact-url-params', '--output-max-size', '--console-level')) {
        if ($result.Contains("flag$k")) { Write-Output ('  {0,-20}: {1}' -f $k, $result["flag$k"]) }
    }
} else {
    Write-Output '运行中 MCP 子进程   : 无（DSH 未启动或未加载 MCP）'
}
Write-Output ('agent-browser       : {0}' -f $result.agentBrowser)
Write-Output ('chrome-devtools CLI : {0}' -f $result.chromeDevtoolsCli)
Write-Output ('Edge                : {0}' -f $result.edgePath)
Write-Output ('Chrome              : {0}' -f ($(if ($result.chromePath) { $result.chromePath } else { '未安装（chrome-devtools-mcp 官方只支持 Chrome，需 --executablePath 指向 Edge）' })))
Write-Output ('产物目录            : {0}（{1} 个文件，{2} MB）' -f $result.outputDir, $result.outputFiles, $result.outputMB)
