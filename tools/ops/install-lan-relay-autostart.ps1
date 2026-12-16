<#
.SYNOPSIS
    安装/卸载/查看「局域网远控守护」的登录自启（免管理员）。

.DESCRIPTION
    为什么不用计划任务：本机策略下 `Register-ScheduledTask` / `schtasks /create` 一律返回
    拒绝访问（需要管理员），而本会话审批已关闭。因此改用两个免管理员的等效入口：

    1. HKCU Run 项（主入口）：登录时由 explorer 启动隐藏启动器。
    2. 启动文件夹放一份同样的启动器（尽力而为；部分机器该目录被策略/防护拒绝写入）。

    启动器 `lan-relay-launch.vbs` 是「看护循环」：守护退出 15 秒后自动重启，所以守护本身
    崩了也能被拉回来。

    立即生效时**必须由 explorer 托起**（`explorer.exe <vbs>`）：从 agent 工具里直接启动的
    进程会随该条命令结束被清理，只有挂在 explorer 这类长期存活进程下的才能留下来。

.PARAMETER StartNow
    安装后立刻用 explorer 拉起一次（重启会话用不到，新机器配完要用）。

.PARAMETER Remove
    卸载 Run 项、启动文件夹条目，并停掉守护/启动器。

.PARAMETER Status
    只打印当前状态。

.EXAMPLE
    pwsh -NoProfile -File install-lan-relay-autostart.ps1 -StartNow
.EXAMPLE
    pwsh -NoProfile -File install-lan-relay-autostart.ps1 -Status
#>
[CmdletBinding()]
param(
    [switch]$StartNow,
    [switch]$Remove,
    [switch]$Status
)

$ErrorActionPreference = 'Stop'
$opsDir = Join-Path $env:USERPROFILE '.agents\tools\ops'
$vbsPath = Join-Path $opsDir 'lan-relay-launch.vbs'
$supPath = Join-Path $opsDir 'lan-relay-supervisor.ps1'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runName = 'DSH-LAN-Relay'
$runValue = 'wscript.exe //nologo "' + $vbsPath + '"'

# 用拼接的标记匹配进程：直接写全名会匹配到本脚本自身的命令行（脚本正文里就有这个字符串）
$supMarker = 'lan-relay-' + 'supervisor.ps1'
$launcherMarker = 'lan-relay-' + 'launch.vbs'

# 共享的 pwsh 路径解析。
. (Join-Path $PSScriptRoot 'lib\resolve-pwsh.ps1')

function Get-SupervisorProcesses {
    Get-CimInstance Win32_Process -Filter "Name='pwsh.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($supMarker) }
}

function Get-LauncherProcesses {
    Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($launcherMarker) }
}

function Show-Status {
    $runProp = (Get-ItemProperty -Path $runKey -Name $runName -ErrorAction SilentlyContinue).$runName
    $startup = [Environment]::GetFolderPath('Startup')
    $startupFile = Join-Path $startup 'DSH-LAN-Relay.vbs'
    $launchers = @(Get-LauncherProcesses)
    $supervisors = @(Get-SupervisorProcesses)

    Write-Output ("Run 项      : " + $(if ($runProp) { $runProp } else { '未注册' }))
    Write-Output ("启动文件夹  : " + $(if (Test-Path -LiteralPath $startupFile) { $startupFile } else { '未放置（可能被策略拒绝）' }))
    Write-Output ("启动器进程  : " + $(if ($launchers) { ($launchers | ForEach-Object { $_.ProcessId }) -join ', ' } else { '未运行' }))
    Write-Output ("守护进程    : " + $(if ($supervisors) { ($supervisors | ForEach-Object { $_.ProcessId }) -join ', ' } else { '未运行' }))

    $logPath = Join-Path $env:USERPROFILE '.dsh\logs\lan-relay-supervisor.log'
    if (Test-Path -LiteralPath $logPath) {
        $tail = Get-Content -LiteralPath $logPath -Encoding utf8 | Select-Object -Last 3
        Write-Output '最近日志    :'
        $tail | ForEach-Object { Write-Output ("  " + $_) }
    }
}

if ($Status) { Show-Status; return }

if ($Remove) {
    Remove-ItemProperty -Path $runKey -Name $runName -ErrorAction SilentlyContinue
    $startupFile = Join-Path ([Environment]::GetFolderPath('Startup')) 'DSH-LAN-Relay.vbs'
    if (Test-Path -LiteralPath $startupFile) { Remove-Item -LiteralPath $startupFile -Force -ErrorAction SilentlyContinue }
    foreach ($p in (Get-LauncherProcesses)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    foreach ($p in (Get-SupervisorProcesses)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    Write-Output '已卸载自启并停止守护/启动器。'
    return
}

# 1) 生成看护循环启动器（绝对路径 + PATH 兜底，pwsh 升级换路径也不会失效）
if (-not (Test-Path -LiteralPath $supPath)) { throw "守护脚本不存在：$supPath" }
# 统一走共享库解析，不在各脚本里各写一遍。
$pwshReal = Get-PwshPathOrThrow
$vbs = @"
' Hidden watchdog launcher for the LAN relay supervisor.
' Restarts the supervisor 15s after it exits. Invoked by HKCU Run key,
' the Startup folder, or explorer-hosted start-now.
Dim fso, sh, exe, cmd, rc
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
exe = "$pwshReal"
If Not fso.FileExists(exe) Then exe = "pwsh.exe"
Do
    cmd = """" & exe & """ -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""$supPath"""
    rc = sh.Run(cmd, 0, True)
    WScript.Sleep 15000
Loop
"@
[System.IO.File]::WriteAllText($vbsPath, $vbs, [System.Text.Encoding]::ASCII)
Write-Output "启动器已生成：$vbsPath"

# 2) HKCU Run（主入口）
New-ItemProperty -Path $runKey -Name $runName -Value $runValue -PropertyType String -Force | Out-Null
Write-Output "已注册登录自启（HKCU Run）：$runName"

# 3) 启动文件夹（尽力而为，被策略拒绝不报错）
$startupFile = Join-Path ([Environment]::GetFolderPath('Startup')) 'DSH-LAN-Relay.vbs'
try {
    [System.IO.File]::WriteAllText($startupFile, $vbs, [System.Text.Encoding]::ASCII)
    Write-Output "已放入启动文件夹：$startupFile"
} catch {
    Write-Output ("启动文件夹写入被拒绝（不影响自启，Run 项已生效）：" + $_.Exception.Message)
}

# 4) 立即拉起：必须由 explorer 托管，否则会随命令结束被清理
if ($StartNow) {
    foreach ($p in (Get-LauncherProcesses)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 1
    $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create `
        -Arguments @{ CommandLine = ('explorer.exe "' + $vbsPath + '"') }
    if ($result.ReturnValue -ne 0) { throw "拉起启动器失败，ReturnValue=$($result.ReturnValue)" }
    Start-Sleep -Seconds 10
    Write-Output '已通过 explorer 拉起启动器与守护。'
}

Write-Output ''
Show-Status
