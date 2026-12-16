[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$taskName = 'Agent Shared Files Daily Backup'
$backupScript = Join-Path $PSScriptRoot 'backup-shared-agent-files.ps1'
if (-not (Test-Path -LiteralPath $backupScript -PathType Leaf)) { throw "备份脚本不存在: $backupScript" }
$launcher = Join-Path $PSScriptRoot 'run-backup-hidden.vbs'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw "无窗口启动器不存在: $launcher" }
$wscriptPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
if (-not (Test-Path -LiteralPath $wscriptPath -PathType Leaf)) { throw "wscript.exe 不存在: $wscriptPath" }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
# 经由 wscript 的 WScript.Shell.Run(cmd, 0, ...) 启动，避免 Windows Terminal 接管后弹出控制台窗口
$arguments = '//B //Nologo "' + $launcher + '"'
$action = New-ScheduledTaskAction -Execute $wscriptPath -Argument $arguments -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -Daily -At '20:00'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([timespan]::FromHours(6)) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$task = New-ScheduledTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Back up shared .agents skills and knowledge. Keep 7 active successful snapshots and the latest snapshot for each month permanently. Runs at 20:00 when the current user is logged in; no password stored.'
Register-ScheduledTask -TaskName $taskName -InputObject $task -Force | Out-Null
$actual = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
if ($actual.Actions.Count -ne 1 -or $actual.Actions[0].Execute -ne $wscriptPath -or $actual.Actions[0].Arguments -ne $arguments) { throw 'Task action verification failed.' }
if (-not $actual.Settings.StartWhenAvailable -or [string]$actual.Settings.MultipleInstances -ne 'IgnoreNew') { throw 'Task settings verification failed.' }
$actualSid = ([Security.Principal.NTAccount]::new($actual.Principal.UserId)).Translate([Security.Principal.SecurityIdentifier]).Value
$expectedSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ([string]$actual.Principal.LogonType -ne 'Interactive' -or [string]$actual.Principal.RunLevel -ne 'Limited' -or $actualSid -ne $expectedSid) { throw 'Task principal verification failed.' }
$daily = @($actual.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskDailyTrigger' })
if ($daily.Count -ne 1 -or $daily[0].DaysInterval -ne 1 -or ([datetime]$daily[0].StartBoundary).ToString('HH:mm') -ne '20:00') { throw 'Task daily trigger verification failed.' }
[pscustomobject]@{
    TaskName=$actual.TaskName; State=[string]$actual.State; Execute=$actual.Actions[0].Execute
    Arguments=$actual.Actions[0].Arguments; StartBoundary=$daily[0].StartBoundary
    DaysInterval=$daily[0].DaysInterval; StartWhenAvailable=$actual.Settings.StartWhenAvailable
    MultipleInstances=[string]$actual.Settings.MultipleInstances; UserId=$actual.Principal.UserId
    LogonType=[string]$actual.Principal.LogonType; RunLevel=[string]$actual.Principal.RunLevel
    StartedByInstaller=$false
} | ConvertTo-Json
