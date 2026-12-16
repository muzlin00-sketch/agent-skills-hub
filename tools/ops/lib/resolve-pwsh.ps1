<#
.SYNOPSIS
  统一解析 pwsh.exe 路径——所有脚本共用这一份，不要在各自文件里再写一遍。

.DESCRIPTION
  为什么要单独立这一份：这个仓库里曾有 6 处各自解析 pwsh 路径，其中一处把
  Store 版带版本号的路径（Microsoft.PowerShell_7.6.6.0_x64__...）当首选，而
  install-openssh-server.ps1 的结论恰恰相反——Store 版包应用在 SYSTEM 服务
  子进程里启动不保证成功。同一个问题在不同文件里给出相反答案，是因为没有单一真源。

  解析优先级（按可靠性从高到低）：
    1. -Explicit 显式传入（调用方已经知道路径时）
    2. MSI 版安装位置 %ProgramFiles%\PowerShell\7\pwsh.exe —— 官方推荐安装方式，
       位于普通文件系统，服务/计划任务子进程里启动可靠
    3. PATH 里的 pwsh（Get-Command）—— 覆盖 winget / scoop / MSI 各种安装
    4. Store 版 WindowsApps 路径 —— **只作为最后兜底**，且按目录搜索而不写死版本号，
       因为它随包升级变化，且服务子进程可靠性存疑

.NOTES
  典型用法：
    . (Join-Path $PSScriptRoot 'lib\resolve-pwsh.ps1')
    $pwsh = Resolve-PwshPath
    if (-not $pwsh) { throw '找不到 PowerShell 7（pwsh.exe）' }
#>

function Resolve-PwshPath {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        # 调用方已知的确切路径，优先使用（仍需存在才采用）
        [string]$Explicit
    )

    if ($Explicit -and (Test-Path -LiteralPath $Explicit)) {
        return (Resolve-Path -LiteralPath $Explicit).Path
    }

    # 1) MSI 版：官方安装位置，服务与计划任务子进程里最可靠
    if ($env:ProgramFiles) {
        $msi = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
        if (Test-Path -LiteralPath $msi) { return $msi }
    }

    # 2) PATH 里的 pwsh：覆盖 winget / scoop / MSI 等各类安装
    $cmd = Get-Command pwsh -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) {
        return $cmd.Source
    }

    # 3) Store 版：按目录搜索，不写死版本号（升级后路径会变）。
    #    放最后是因为包应用在服务子进程里启动不保证成功——能用不等于该优先用。
    $apps = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps'
    $storeCandidates = @()
    if ($env:ProgramFiles) {
        $winApps = Join-Path $env:ProgramFiles 'WindowsApps'
        if (Test-Path -LiteralPath $winApps) {
            $storeCandidates += Get-ChildItem -LiteralPath $winApps -Directory -Filter 'Microsoft.PowerShell_*' -ErrorAction SilentlyContinue |
                ForEach-Object { Join-Path $_.FullName 'pwsh.exe' }
        }
    }
    if (Test-Path -LiteralPath $apps) {
        $storeCandidates += Join-Path $apps 'pwsh.exe'
    }
    foreach ($c in $storeCandidates) {
        if (Test-Path -LiteralPath $c) { return $c }
    }

    return $null
}

<#
.SYNOPSIS
  解析 pwsh 路径，取不到就抛错——用于「没有 pwsh 就没法继续」的场景。

.DESCRIPTION
  与 Resolve-PwshPath 的区别：这个不返回 $null。调用方若要自己处理缺失
  （比如降级到 Windows PowerShell），用 Resolve-PwshPath。
#>
function Get-PwshPathOrThrow {
    [CmdletBinding()]
    [OutputType([string])]
    param([string]$Explicit)

    $p = Resolve-PwshPath -Explicit $Explicit
    if (-not $p) {
        throw '找不到 PowerShell 7（pwsh.exe）。请先安装：https://aka.ms/powershell-release?tag=stable'
    }
    return $p
}
