# Restart DeepSeek Harness with automatic config rollback. ZERO ARGUMENTS.
#
# WHY ZERO ARGUMENTS
#   WMI Win32_Process.Create mangles a longer CommandLine: a 165-char command
#   silently produced no process at all while a 92-char command always worked.
#   Argument passing through WMI is not trustworthy, so nothing is passed.
#   Edit the settings block below instead of adding parameters.
#
# WHY THE LAUNCHER MUST BE DETACHED
#   This script kills every "DeepSeek Harness" process, which includes the DSH
#   host that owns the shell which started it. Launched in the foreground, the
#   script dies with its own target: observed 2026-10-22 10:39 - the app was
#   brought back up at 10:40:03 but the script never logged past "force kill".
#   Launch it through WMI so its parent is WmiPrvSE.exe, not DSH.
#
# ASCII-ONLY ON PURPOSE. Windows PowerShell 5.1 reads BOM-less UTF-8 as ANSI,
# so any non-ASCII byte in this file corrupts parsing at runtime.
#
# TWO HARD-WON RULES
#   1. Never pass -ExecutionPolicy Bypass under WMI: powershell.exe fails
#      silently ("access denied"), writes no log, and still returns 0.
#   2. Never probe a fixed port for health: the DSH web port is dynamic
#      (12993, 10990, 9904, 3611, 7130, 14853 all observed). Use process +
#      MainWindowHandle, or a healthy start gets rolled back.

$ErrorActionPreference = 'Continue'

# ---------------- settings ----------------
$ProfDir  = Join-Path $HOME '.dsh\profiles\desktop'
$Exe      = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'
$WorkDir  = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'
$Config   = Join-Path $ProfDir 'cordis.patch.yml'
$Backup   = Join-Path $ProfDir 'cordis.patch.yml.rollback'
$LogFile  = Join-Path $HOME '.dsh\restart.log'
$GraceSec = 45
$Expect   = 'alwaysLoaded'
# ------------------------------------------

function Log {
    param([string]$m)
    $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
    try { Add-Content -LiteralPath $LogFile -Value $line -Encoding utf8 -ErrorAction Stop }
    catch { }
}

function Get-AppProcs {
    Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue
}

function Test-Healthy {
    param([int]$WaitSec = 120)
    $deadline = (Get-Date).AddSeconds($WaitSec)
    $lastNote = 'not started'
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 3
        $procs = Get-AppProcs
        if (-not $procs) { $lastNote = 'no process'; continue }
        $withWindow = @($procs | Where-Object { $_.MainWindowHandle -ne 0 })
        if ($withWindow.Count -ge 1) {
            Log ('health: up, windowed procs = ' + $withWindow.Count)
            return $true
        }
        $lastNote = 'procs=' + @($procs).Count + ' windowed=0'
    }
    Log ('health: timeout, last state: ' + $lastNote)
    return $false
}

function Stop-App {
    $procs = Get-AppProcs
    if (-not $procs) { Log 'stop: no process running'; return }
    Log ('stop: graceful close of ' + ($procs.Id -join ','))

    $main = $procs | Where-Object { $_.MainWindowHandle -ne 0 }
    foreach ($p in $main) {
        try { $p.CloseMainWindow() | Out-Null }
        catch { Log ('stop: CloseMainWindow failed: ' + $_.Exception.Message) }
    }

    for ($i = 0; $i -lt 10; $i++) {
        Start-Sleep -Seconds 1
        if (-not (Get-AppProcs)) { Log 'stop: exited gracefully'; return }
    }

    $left = Get-AppProcs
    if ($left) {
        Log ('stop: force kill ' + ($left.Id -join ','))
        $left | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 5
    }
    if (Get-AppProcs) { Log 'stop: WARNING processes still alive' }
    else { Log 'stop: done' }
}

function Start-App {
    if (-not (Test-Path -LiteralPath $Exe)) {
        Log ('start: FATAL exe missing: ' + $Exe)
        return $false
    }
    try {
        Start-Process -FilePath $Exe -WorkingDirectory $WorkDir
        Log 'start: launched'
        return $true
    }
    catch {
        Log ('start: launch error: ' + $_.Exception.Message)
        return $false
    }
}

Log '================ restart requested ================'
Log ('config : ' + $Config)
Log ('backup : ' + $Backup)

if (-not (Test-Path -LiteralPath $Config)) {
    Log 'FATAL: config missing, aborting without touching anything'
    exit 1
}
if (-not (Test-Path -LiteralPath $Backup)) {
    Log 'FATAL: no rollback backup at the expected path, refusing to restart'
    exit 1
}

Log ('grace: waiting ' + $GraceSec + 's so the outgoing turn can be saved')
Start-Sleep -Seconds $GraceSec

# --- attempt 1: new config
Log '--- attempt 1: new config ---'
Stop-App
if (-not (Start-App)) { Log 'attempt 1: launch failed' }
$ok = Test-Healthy -WaitSec 120

if ($ok) {
    # DSH rewrites the profile config on startup (observed adding dsh-ops-shell).
    # Confirm it did not drop our edits, or they vanish silently.
    Start-Sleep -Seconds 8
    $txt = Get-Content -LiteralPath $Config -Raw -ErrorAction SilentlyContinue
    if ($txt -and ($txt -match [regex]::Escape($Expect))) {
        Log ('verify: expected pattern still present: ' + $Expect)
        # Refresh the rollback snapshot from the config that just proved bootable.
        # Without this the snapshot silently ages: on 2026-10-22 it still held a
        # pre-alwaysLoaded version, so a rollback would have reintroduced the very
        # "unknown tool" failure the config change was fixing. A rollback target is
        # only useful if it is the LAST-KNOWN-GOOD config, not an old one.
        try {
            Copy-Item -LiteralPath $Config -Destination $Backup -Force
            Log 'snapshot: rollback target refreshed from the booted config'
        }
        catch {
            Log ('snapshot: WARNING could not refresh rollback target: ' + $_.Exception.Message)
        }
    } else {
        Log ('verify: WARNING expected pattern MISSING after startup: ' + $Expect)
        Log 'snapshot: NOT refreshed, keeping the previous rollback target'
    }
    Log 'RESULT: SUCCESS with new config'
    Log '================ done ================'
    exit 0
}

# --- attempt 2: rollback
Log 'attempt 1 did NOT come up healthy; rolling back config'
Stop-App
try {
    Copy-Item -LiteralPath $Backup -Destination $Config -Force
    Log 'rollback: backup restored over config'
}
catch {
    Log ('rollback: FAILED to restore: ' + $_.Exception.Message)
}

if (-not (Start-App)) { Log 'attempt 2: launch failed' }
$ok2 = Test-Healthy -WaitSec 120

if ($ok2) {
    Log 'RESULT: ROLLED BACK, app running on previous config'
    Log '================ done ================'
    exit 0
}

Log 'RESULT: FAILED BOTH - app is not running. Manual start needed.'
Log '================ done ================'
exit 1
