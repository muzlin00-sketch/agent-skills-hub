[CmdletBinding()]
param(
    # 备份目标：显式传参优先；留空时读取环境变量 SHARED_BACKUP_ROOT 或本机配置 paths.shared-backup-root，仍缺则报错。
    [string]$BackupRoot = '',
    # 备份源根：仓库化体系里真源在 <paths.asset-repo>，不是 ~/.agents（那里只剩配置与兼容 Junction）。
    # 留空则由本机配置键 paths.asset-repo 解析，再回退 ~/.agents 以兼容旧布局。
    [string]$AgentsRoot = '',
    [ValidateRange(1,365)][int]$ActiveRetentionCount = 7,
    [switch]$DryRun,
    [switch]$TestFixture,
    [datetime]$SnapshotTime = (Get-Date),
    [ValidateSet('', 'MonthlyCopy', 'MonthlyCommit')][string]$FixtureFailure = ''
)
$ErrorActionPreference = 'Stop'
$producer = 'agent-shared-files-backup/v1'
$manifestName = '.agent-backup-manifest.json'

# 备份目标必须显式指定：-BackupRoot 参数 > 环境变量 SHARED_BACKUP_ROOT / 本机配置
# paths.shared-backup-root；都缺失时直接报错，不猜测固定目录。读取走 tools/lib/config.ps1
# （与 Node / Python 侧同口径）。源根留空时按 paths.asset-repo 解析，仍缺则回退 ~/.agents。
#
# 注意：config.ps1 自带 param($Key, $Json …)。点源它时，若本函数也有名为 key/Key/json/Json
# 的参数，PowerShell 变量名不区分大小写，会被 config.ps1 的 param 覆盖成空值，导致读配置静默失败。
# 所以这里的参数取名 configKey，避开与 config.ps1 同名。
function Get-ConfiguredValue([string]$configKey) {
    $configLib = Join-Path $PSScriptRoot '..\..\..\tools\lib\config.ps1'
    if (-not (Test-Path -LiteralPath $configLib)) { return $null }
    # 点源放在函数作用域，避免 config.ps1 的 param 覆盖脚本顶层的同名变量（如 -Json 开关）。
    try {
        . $configLib
        return [string](Get-AgentConfig -Key $configKey)
    } catch { return $null }
}
if ([string]::IsNullOrWhiteSpace($BackupRoot)) {
    # 正式键是 paths.shared-backup-root；旧名 backup.sharedAgentFiles 由注册表 configAliases 兼容
    $BackupRoot = Get-ConfiguredValue 'paths.shared-backup-root'
    if ([string]::IsNullOrWhiteSpace($BackupRoot)) {
        throw '未提供 -BackupRoot，且未通过环境变量 SHARED_BACKUP_ROOT 或本机配置 paths.shared-backup-root 指定共享备份目录；请显式传入备份目录。'
    }
}
if ([string]::IsNullOrWhiteSpace($AgentsRoot)) {
    $AgentsRoot = Get-ConfiguredValue 'paths.asset-repo'
    if ([string]::IsNullOrWhiteSpace($AgentsRoot)) { $AgentsRoot = (Join-Path $env:USERPROFILE '.agents') }
}

# Tests write only to a fresh temporary fixture. They never use the production defaults.
if ($TestFixture) {
    $fixture = Join-Path ([IO.Path]::GetTempPath()) ('agent-backup-fixture-' + [guid]::NewGuid().ToString('N'))
    $src = Join-Path $fixture 'agents'
    $dst = Join-Path $fixture 'backup'
    foreach ($p in @("$src\skills", "$src\knowledge", "$src\tools\lib", "$fixture\outside")) { [IO.Directory]::CreateDirectory($p) | Out-Null }
    [IO.File]::WriteAllText("$src\skills\sample.txt", 'fixture skills')
    [IO.File]::WriteAllText("$src\knowledge\sample.txt", 'fixture knowledge')
    [IO.File]::WriteAllText("$src\AGENTS.md", 'fixture global prompt')
    [IO.File]::WriteAllText("$fixture\outside\must-not-copy.txt", 'external')
    New-Item -ItemType Junction -Path "$src\skills\project-external" -Target "$fixture\outside" | Out-Null
    [IO.Directory]::CreateDirectory("$dst\活跃区\snapshot-20000101-000000") | Out-Null
    [IO.File]::WriteAllText("$dst\活跃区\snapshot-20000101-000000\untouched.txt", 'unowned')
    function Assert-Fixture($Condition, $Message) { if (-not $Condition) { throw "Fixture assertion failed: $Message" } }
    function Read-FixtureMonthly { [IO.File]::ReadAllText("$dst\冗余区\snapshot-2026-01\$manifestName") }
    for ($i = 1; $i -le 9; $i++) {
        & $PSCommandPath -AgentsRoot $src -BackupRoot $dst -SnapshotTime ([datetime]"2026-01-$('{0:D2}' -f $i)T20:00:00") | Out-Null
    }
    $owned = @(Get-ChildItem -LiteralPath "$dst\活跃区" -Directory | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName $manifestName) })
    Assert-Fixture ($owned.Count -eq 7) '9 successful runs retain 7 active snapshots'
    $latestFixture = @(Get-ChildItem -LiteralPath "$dst\活跃区" -Directory | Where-Object Name -Like 'snapshot-20260109-*')
    Assert-Fixture ($latestFixture.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $latestFixture[0].FullName 'AGENTS.md'))) 'single-file source AGENTS.md present in snapshot'
    Assert-Fixture (Test-Path -LiteralPath "$dst\活跃区\snapshot-20000101-000000\untouched.txt") 'unowned directory preserved'
    $janBefore = Read-FixtureMonthly
    foreach ($failure in @('MonthlyCopy','MonthlyCommit')) {
        $failed = $false
        try { & $PSCommandPath -AgentsRoot $src -BackupRoot $dst -SnapshotTime ([datetime]'2026-01-10T20:00:00') -FixtureFailure $failure | Out-Null } catch { $failed = $true }
        Assert-Fixture $failed "$failure fails"
        Assert-Fixture ((Read-FixtureMonthly) -ceq $janBefore) "$failure preserves/restores old month"
    }
    $postFailure = @(Get-ChildItem -LiteralPath "$dst\活跃区" -Directory | Where-Object { $_.Name -like 'snapshot-*' -and (Test-Path -LiteralPath (Join-Path $_.FullName $manifestName)) })
    Assert-Fixture ($postFailure.Count -eq 7) 'failed runs do not publish active snapshots'
    foreach ($date in @('2026-02-01','2026-02-15','2026-03-01')) {
        if ($date -eq '2026-02-15') { Move-Item -LiteralPath "$dst\冗余区\snapshot-2026-02" -Destination "$dst\冗余区\.rollback-2026-02" }
        & $PSCommandPath -AgentsRoot $src -BackupRoot $dst -SnapshotTime ([datetime]$date) | Out-Null
    }
    Assert-Fixture (-not (Test-Path -LiteralPath "$dst\冗余区\.rollback-2026-02")) 'interrupted monthly rename recovered'
    $fixtureHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($dst.ToUpperInvariant())))
    $fixtureLock = [Threading.Mutex]::new($false, "Global\AgentSharedBackup-$fixtureHash")
    $null = $fixtureLock.WaitOne(0)
    try {
        & (Get-Command pwsh.exe).Source -NoProfile -File $PSCommandPath -AgentsRoot $src -BackupRoot $dst -DryRun 2>&1 | Out-Null
        Assert-Fixture ($LASTEXITCODE -ne 0) 'second process rejected by mutex'
    } finally { $fixtureLock.ReleaseMutex(); $fixtureLock.Dispose() }
    $months = @(Get-ChildItem -LiteralPath "$dst\冗余区" -Directory | Where-Object Name -Like 'snapshot-*')
    Assert-Fixture ($months.Count -eq 3) 'three months retained permanently'
    $feb = [IO.File]::ReadAllText("$dst\冗余区\snapshot-2026-02\$manifestName") | ConvertFrom-Json
    Assert-Fixture (([datetime]$feb.snapshotTime).ToString('yyyy-MM-dd') -eq '2026-02-15') 'February holds latest successful snapshot'
    $leaked = @(Get-ChildItem -LiteralPath $dst -File -Recurse -Filter 'must-not-copy.txt')
    Assert-Fixture ($leaked.Count -eq 0) 'directory junction/project external pointer not followed'
    $rejected = $false
    try { & $PSCommandPath -AgentsRoot $src -BackupRoot "$src\skills\nested-backup" -DryRun | Out-Null } catch { $rejected = $true }
    Assert-Fixture $rejected 'destination inside source rejected'
    Write-Output "PASS: 9 runs retain 7; failed runs publish no active snapshot; unowned preserved; 3 months/latest per month; monthly copy+commit failure restore; interrupted rollback recovered; cross-process mutex enforced; junction excluded; nested target rejected. Fixture retained: $fixture"
    return
}
if ($FixtureFailure -and $BackupRoot -notlike '*agent-backup-fixture-*') { throw 'Failure injection is limited to isolated fixtures.' }
function Normalize-Path([string]$Path) { [IO.Path]::GetFullPath($Path).TrimEnd('\','/') }
function Assert-NoReparseAncestors([string]$Path) {
    $probe = Normalize-Path $Path
    while ($probe) {
        if (Test-Path -LiteralPath $probe) {
            if ((Get-Item -LiteralPath $probe -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "拒绝 reparse 路径/祖先: $probe" }
        }
        $probe = Split-Path -Parent $probe
    }
}
$BackupRoot = Normalize-Path $BackupRoot
$AgentsRoot = Normalize-Path $AgentsRoot
$sourceMap = [ordered]@{ skills = Join-Path $AgentsRoot 'skills'; knowledge = Join-Path $AgentsRoot 'knowledge'; 'tools/lib' = Join-Path $AgentsRoot 'tools/lib' }
# 单文件源：全局提示词真源。~/.agents 不是 git 仓库，该文件没有版本历史，只在这里备份一份。
# 四个工具目录里的 AGENTS.md 是它的硬链接（同一 inode），不列入源清单，避免同一内容备份多份并造成"有多个版本"的错觉。
$fileSourceMap = [ordered]@{ 'AGENTS.md' = Join-Path $AgentsRoot 'AGENTS.md' }
foreach ($source in $sourceMap.Values) {
    Assert-NoReparseAncestors $source
    if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw "源目录不存在: $source" }
    if ($BackupRoot.Equals($source,[StringComparison]::OrdinalIgnoreCase) -or $BackupRoot.StartsWith($source + '\',[StringComparison]::OrdinalIgnoreCase)) { throw '目标不能位于源目录内。' }
}
foreach ($source in $fileSourceMap.Values) {
    Assert-NoReparseAncestors $source
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "源文件不存在: $source" }
    if ((Get-Item -LiteralPath $source -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "源文件是链接: $source" }
    if ($BackupRoot.Equals($source,[StringComparison]::OrdinalIgnoreCase) -or $BackupRoot.StartsWith($source + '\',[StringComparison]::OrdinalIgnoreCase)) { throw '目标不能位于源文件内。' }
}
Assert-NoReparseAncestors $BackupRoot
$activeRoot = Join-Path $BackupRoot '活跃区'
$monthlyRoot = Join-Path $BackupRoot '冗余区'
$logRoot = Join-Path $BackupRoot '日志'
foreach ($p in @($activeRoot,$monthlyRoot,$logRoot)) { Assert-NoReparseAncestors $p }
$lockHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($BackupRoot.ToUpperInvariant())))
$mutex = [Threading.Mutex]::new($false, "Global\AgentSharedBackup-$lockHash")
$locked = $false
$logPath = $null
function Write-Log([string]$Message) {
    $line = "$(Get-Date -Format o) $Message"
    Write-Output $line
    if ($logPath) { [IO.File]::AppendAllText($logPath, $line + [Environment]::NewLine) }
}
function Get-OwnedManifest([string]$Path) {
    Assert-NoReparseAncestors $Path
    $mp = Join-Path $Path $manifestName
    if (-not (Test-Path -LiteralPath $mp -PathType Leaf)) { return $null }
    if ((Get-Item -LiteralPath $mp -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "清单不能是链接: $mp" }
    try { $m = [IO.File]::ReadAllText($mp) | ConvertFrom-Json } catch { throw "无效清单: $mp" }
    if ($m.producer -ne $producer -or $m.schema -ne 1 -or $m.status -ne 'success' -or -not $m.id) { return $null }
    return $m
}
function Remove-OwnedSnapshot([string]$Path) {
    $parent = Split-Path -Parent $Path
    if ($parent -notin @($activeRoot,$monthlyRoot) -or -not (Get-OwnedManifest $Path)) { throw "拒绝删除非本脚本快照: $Path" }
    # Enumerate and reject links before recursive removal; never recurse through external pointers.
    $queue = [Collections.Generic.Queue[string]]::new(); $queue.Enqueue($Path)
    $count = 0
    while ($queue.Count) {
        foreach ($item in Get-ChildItem -LiteralPath ($queue.Dequeue()) -Force) {
            $count++
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "快照含链接，拒绝清理: $($item.FullName)" }
            if ($item.PSIsContainer) { $queue.Enqueue($item.FullName) }
        }
    }
    Write-Log "已校验本脚本清单和 $count 个条目，清理: $Path"
    Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
}
function Invoke-BackupCopy([string]$Source,[string]$Destination) {
    [IO.Directory]::CreateDirectory($Destination) | Out-Null
    & robocopy.exe $Source $Destination /E /COPY:DAT /DCOPY:DAT /XJ /XJD /XJF /R:2 /W:1 /NP /NFL /NDL /NJH /NJS 2>&1 | ForEach-Object { if ($logPath) { [IO.File]::AppendAllText($logPath, "$_" + [Environment]::NewLine) } }
    $code = $LASTEXITCODE
    if ($code -ge 8) { throw "robocopy 失败，退出码 $code : $Source" }
    Write-Log "robocopy=$code : $Source"
}
function Invoke-BackupFile([string]$Source,[string]$Destination) {
    if ((Get-Item -LiteralPath $Source -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "拒绝复制链接文件: $Source" }
    [IO.Directory]::CreateDirectory((Split-Path -Parent $Destination)) | Out-Null
    $copied = $false
    for ($attempt = 1; $attempt -le 2 -and -not $copied; $attempt++) {
        [IO.File]::Copy($Source, $Destination, $true)
        # 真源可能被并发写入：哈希不一致时重试一次，仍不一致就失败，不留撕裂副本。
        try { $copied = (Get-FileHash -LiteralPath $Source -Algorithm SHA256).Hash -ceq (Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash } catch { $copied = $false }
        if (-not $copied -and $attempt -lt 2) { Start-Sleep -Milliseconds 250 }
    }
    if (-not $copied) { throw "单文件备份校验失败: $Source" }
    Write-Log "file sha256=$((Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash) : $Source -> $Destination"
}
function Write-Manifest([string]$Path,[string]$Kind) {
    $inventory = @(Get-ChildItem -LiteralPath $Path -Recurse -File -Force | ForEach-Object {
        if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '复制结果包含链接。' }
        [ordered]@{ path = [IO.Path]::GetRelativePath($Path,$_.FullName); bytes = $_.Length }
    })
    $m = [ordered]@{ producer=$producer; schema=1; status='success'; id=$id; kind=$Kind; month=$month; snapshotTime=$SnapshotTime.ToString('o'); completedUtc=[datetime]::UtcNow.ToString('o'); sources=$sourceMap; fileSources=$fileSourceMap; excluded='All directory/file reparse points (/XJ /XJD /XJF); project external targets are never traversed'; files=$inventory }
    [IO.File]::WriteAllText((Join-Path $Path $manifestName), ($m | ConvertTo-Json -Depth 8))
}
try {
    try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw '已有备份实例运行；本次跳过。' }
    if ($DryRun) { Write-Output "DRYRUN: validated $AgentsRoot -> $BackupRoot; retention=$ActiveRetentionCount; no filesystem changes."; Write-Output "DRYRUN directories: $($sourceMap.Keys -join ', ') | files: $($fileSourceMap.Keys -join ', ')"; return }
    foreach ($p in @($activeRoot,$monthlyRoot,$logRoot)) { [IO.Directory]::CreateDirectory($p) | Out-Null }
    $id = $SnapshotTime.ToString('yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N')
    $month = $SnapshotTime.ToString('yyyy-MM')
    $logPath = Join-Path $logRoot "backup-$id.log"
    $activeStage = Join-Path $activeRoot ".staging-$id"
    $monthlyStage = Join-Path $monthlyRoot ".staging-$id"
    $activeFinal = Join-Path $activeRoot "snapshot-$id"
    $monthlyFinal = Join-Path $monthlyRoot "snapshot-$month"
    $rollback = Join-Path $monthlyRoot ".rollback-$month"
    Write-Log "开始备份: $id"
    # Recover interrupted month swaps before any further changes. Unowned paths are never touched.
    foreach ($candidate in Get-ChildItem -LiteralPath $monthlyRoot -Directory -Force | Where-Object Name -Match '^\.rollback-\d{4}-\d{2}$') {
        $old = Get-OwnedManifest $candidate.FullName
        if (-not $old -or $old.kind -ne 'monthly') { throw "非本脚本回滚目录: $($candidate.FullName)" }
        $final = Join-Path $monthlyRoot ('snapshot-' + $old.month)
        if (Test-Path -LiteralPath $final) {
            if (-not (Get-OwnedManifest $final)) { throw "月度目标未标记: $final" }
            Remove-OwnedSnapshot $candidate.FullName
        } else { Move-Item -LiteralPath $candidate.FullName -Destination $final }
    }
    if ((Test-Path -LiteralPath $monthlyFinal) -and -not (Get-OwnedManifest $monthlyFinal)) { throw "月度目标不是本脚本快照: $monthlyFinal" }
    foreach ($key in $sourceMap.Keys) { Invoke-BackupCopy $sourceMap[$key] (Join-Path $activeStage $key) }
    foreach ($key in $fileSourceMap.Keys) { Invoke-BackupFile $fileSourceMap[$key] (Join-Path $activeStage $key) }
    Write-Manifest $activeStage 'active'
    if ($FixtureFailure -eq 'MonthlyCopy') { Invoke-BackupCopy (Join-Path $AgentsRoot 'fixture-missing-source') (Join-Path $monthlyStage 'skills') }
    foreach ($key in $sourceMap.Keys) { Invoke-BackupCopy (Join-Path $activeStage $key) (Join-Path $monthlyStage $key) }
    foreach ($key in $fileSourceMap.Keys) { Invoke-BackupFile (Join-Path $activeStage $key) (Join-Path $monthlyStage $key) }
    Write-Manifest $monthlyStage 'monthly'
    # Keep the previous month intact until staging is complete, then rename it for rollback.
    if (Test-Path -LiteralPath $monthlyFinal) { Move-Item -LiteralPath $monthlyFinal -Destination $rollback }
    try {
        if ($FixtureFailure -eq 'MonthlyCommit') { throw 'Fixture: monthly commit failure.' }
        Move-Item -LiteralPath $monthlyStage -Destination $monthlyFinal
        Move-Item -LiteralPath $activeStage -Destination $activeFinal
    } catch {
        if (Test-Path -LiteralPath $monthlyFinal) { Remove-OwnedSnapshot $monthlyFinal }
        if (Test-Path -LiteralPath $rollback) { Move-Item -LiteralPath $rollback -Destination $monthlyFinal }
        throw
    }
    if (Test-Path -LiteralPath $rollback) { Remove-OwnedSnapshot $rollback }
    $snapshots = @(foreach ($dir in Get-ChildItem -LiteralPath $activeRoot -Directory -Force | Where-Object Name -Match '^snapshot-') {
        $m = Get-OwnedManifest $dir.FullName
        if ($m -and $m.kind -eq 'active') { [pscustomobject]@{ Path=$dir.FullName; Time=[datetime]$m.snapshotTime; Completed=[datetime]$m.completedUtc } }
    })
    foreach ($old in $snapshots | Sort-Object Time,Completed -Descending | Select-Object -Skip $ActiveRetentionCount) { Remove-OwnedSnapshot $old.Path }
    Write-Log '备份成功。月度跨月永久保留；失败 staging 留存供排查，不计入成功快照。'
} catch {
    Write-Log "备份失败: $($_.Exception.Message)"
    throw
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
