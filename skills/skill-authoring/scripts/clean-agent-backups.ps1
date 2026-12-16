<#
.SYNOPSIS
    安全清理共享 agent 层的 .bak 备份：默认只列不删，删除只接受精确文件名。

.DESCRIPTION
    与 backup-shared-agent-files.ps1 是同一件事的两端：那个脚本生成 .bak-* 备份，
    这个脚本在确认后清理它们。手写 Remove-Item 没有命名校验、没有清单确认，多写者
    环境下也无法判断某个 .bak 文件是不是自己的产物——2026-11-12 的事故正是这样发生
    的；清理只处理精确命名的 .bak 文件，判断是否为本人产物后再决定。

    安全语义（脚本内置，不依赖调用者自觉）：
      1. 只接受精确文件名。名字里出现 * ? [ ] 任一字符直接拒绝并以 exit 2 退出。
      2. 名字必须匹配备份命名 ^.+\.bak-\d{8}(-\d{6})?$，否则拒绝，防止拿它删业务文件。
      3. 只接受相对 -Root 的单层文件名；含 / 或 \ 即拒绝，避免路径穿越。
      4. -Delete 先打印「将删除」清单，逐个校验目标存在且是普通文件（拒绝目录、
         拒绝 reparse 链接、拒绝父目录不在 -Root 下），再用 Remove-Item -LiteralPath
         逐个删除；不吞错误（不使用 -ErrorAction SilentlyContinue）。
      5. -List 是默认行为，只读；真实环境只应使用 -List。

.PARAMETER Root
    扫描根目录，默认 $env:USERPROFILE\.agents。为便于测试可覆盖。

.PARAMETER List
    列出候选备份（文件名、大小、mtime、SHA256 前 16 位）。默认行为，不改任何文件。

.PARAMETER Delete
    按 -Name 给出的精确文件名删除。必须同时给出 -Name。

.PARAMETER Name
    要删除的精确文件名（相对 -Root 的单层文件名）。每个名字都要显式写出，不接受通配符。

.PARAMETER OlderThanDays
    仅用于 -List 的筛选提示，不参与删除判断。

.EXAMPLE
    pwsh -NoProfile -File clean-agent-backups.ps1 -List

.EXAMPLE
    pwsh -NoProfile -File clean-agent-backups.ps1 -List -OlderThanDays 30

.EXAMPLE
    pwsh -NoProfile -File clean-agent-backups.ps1 -Delete -Name 'AGENTS.md.bak-20261112-120000'
#>
[CmdletBinding()]
param(
    [string]$Root = (Join-Path $env:USERPROFILE '.agents'),
    [switch]$List,
    [switch]$Delete,
    [string[]]$Name = @(),
    [int]$OlderThanDays = 0
)

$ErrorActionPreference = 'Stop'
$backupNamePattern = '^.+\.bak-\d{8}(-\d{6})?$'
$wildcardChars = @('*', '?', '[', ']')

function Exit-WithMessage([int]$Code, [string]$Message) {
    Write-Output $Message
    exit $Code
}

function Test-HasWildcard([string]$Value) {
    foreach ($ch in $wildcardChars) { if ($Value.Contains($ch)) { return $true } }
    return $false
}

# ---------------- 参数与根目录校验 ----------------

if ($List -and $Delete) {
    Exit-WithMessage 2 '错误：-List 与 -Delete 不能同时使用；先 -List 看清候选，再单独 -Delete。'
}
if ($Name.Count -gt 0 -and -not $Delete) {
    Exit-WithMessage 2 '错误：-Name 只能与 -Delete 一起使用；只查看请用 -List。'
}

$rootFull = ''
try { $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\', '/') }
catch { Exit-WithMessage 2 "错误：无效的 -Root：$Root" }
if (-not (Test-Path -LiteralPath $rootFull -PathType Container)) {
    Exit-WithMessage 2 "错误：扫描根不存在或不是目录：$rootFull"
}
$rootItem = Get-Item -LiteralPath $rootFull -Force
if ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    Exit-WithMessage 2 "错误：扫描根是链接（reparse point），拒绝在其上清理：$rootFull"
}

# ---------------- 候选枚举（只读） ----------------

function Get-BackupCandidates {
    $found = @()
    foreach ($file in @(Get-ChildItem -LiteralPath $rootFull -File -Force -ErrorAction Stop)) {
        if ($file.Name -notmatch $backupNamePattern) { continue }
        $isLink = [bool]($file.Attributes -band [IO.FileAttributes]::ReparsePoint)
        $hashPrefix = ''
        if (-not $isLink) {
            try { $hashPrefix = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.Substring(0, 16) }
            catch { $hashPrefix = '(读取失败)' }
        }
        $found += [pscustomobject]@{
            Name         = $file.Name
            Length       = $file.Length
            LastWriteTime = $file.LastWriteTime
            Sha256Prefix = $hashPrefix
            IsLink       = $isLink
        }
    }
    return @($found | Sort-Object LastWriteTime -Descending)
}

if (-not $Delete) {
    $candidates = @(Get-BackupCandidates)
    $note = ''
    if ($OlderThanDays -gt 0) {
        $cutoff = (Get-Date).AddDays(-$OlderThanDays)
        $candidates = @($candidates | Where-Object { $_.LastWriteTime -lt $cutoff })
        $note = "（-OlderThanDays $OlderThanDays：仅筛选提示，不参与删除判断）"
    }
    Write-Output "扫描根：$rootFull"
    if ($candidates.Count -eq 0) {
        Write-Output '没有备份文件。'
        if ($note) { Write-Output $note }
        exit 0
    }
    for ($i = 0; $i -lt $candidates.Count; $i++) {
        $c = $candidates[$i]
        $linkMark = ''
        if ($c.IsLink) { $linkMark = ' | 链接（不可删除）' }
        Write-Output ('[{0}] {1} | {2} 字节 | {3} | SHA256 {4}{5}' -f ($i + 1), $c.Name, $c.Length, $c.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'), $c.Sha256Prefix, $linkMark)
    }
    Write-Output "共 $($candidates.Count) 个候选。-List 不修改任何文件；删除须逐条 -Delete -Name <精确文件名>。"
    if ($note) { Write-Output $note }
    exit 0
}

# ---------------- 删除（精确名字逐个确认） ----------------

if ($Name.Count -eq 0) {
    Exit-WithMessage 2 '错误：-Delete 必须显式给出 -Name <精确文件名>；本脚本不接受通配符，也不会自行挑选目标。'
}
if ($OlderThanDays -gt 0) {
    Write-Output '提示：-OlderThanDays 只对 -List 生效，本次 -Delete 不使用它做判断。'
}

# 1) 名字层面先全部校验，任何一个不合格就整体不删
$targets = @()
foreach ($raw in $Name) {
    $candidateName = [string]$raw
    if ([string]::IsNullOrWhiteSpace($candidateName)) {
        Exit-WithMessage 2 '错误：-Name 里有空名字。'
    }
    if (Test-HasWildcard $candidateName) {
        Exit-WithMessage 2 ("错误：拒绝通配符 '{0}'。禁止通配符（2026-11-12 事故：通配符误删他人备份）。请逐个写出精确文件名。" -f $candidateName)
    }
    if ($candidateName.Contains('/') -or $candidateName.Contains('\')) {
        Exit-WithMessage 2 ("错误：拒绝 '{0}'。只接受相对 -Root 的单层文件名，不能带路径分隔符。" -f $candidateName)
    }
    if ($candidateName -notmatch $backupNamePattern) {
        Exit-WithMessage 2 ("错误：拒绝 '{0}'。名字不符合备份命名 .bak-YYYYMMDD 或 .bak-YYYYMMDD-HHMMSS；本脚本只清理备份，不改业务文件。" -f $candidateName)
    }
    if ($targets -contains $candidateName) { continue }
    $targets += $candidateName
}

# 2) 逐个校验存在性、类型与父目录，全部通过才打印清单
$resolved = @()
foreach ($targetName in $targets) {
    $full = Join-Path $rootFull $targetName
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
        Exit-WithMessage 2 ("错误：目标不存在或不是普通文件：{0}" -f $full)
    }
    $item = Get-Item -LiteralPath $full -Force
    if ($item.PSIsContainer) {
        Exit-WithMessage 2 ("错误：目标是目录，拒绝删除：{0}" -f $full)
    }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        Exit-WithMessage 2 ("错误：目标是链接（reparse point），可能指向 -Root 之外，拒绝删除：{0}" -f $full)
    }
    $parent = [IO.Path]::GetDirectoryName($item.FullName).TrimEnd('\', '/')
    if ($parent -ne $rootFull) {
        Exit-WithMessage 2 ("错误：目标父目录不在 -Root 下，拒绝删除：{0}" -f $full)
    }
    $resolved += $item
}

Write-Output "扫描根：$rootFull"
Write-Output '将删除：'
foreach ($item in $resolved) {
    Write-Output ('  {0} | {1} 字节 | {2}' -f $item.Name, $item.Length, $item.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'))
}

# 3) 逐条按字面量路径删除，失败即报错，不吞异常
$deleted = 0
foreach ($item in $resolved) {
    try {
        Remove-Item -LiteralPath $item.FullName -Force
        if (Test-Path -LiteralPath $item.FullName) {
            throw "删除后文件仍存在：$($item.FullName)"
        }
        $deleted++
        Write-Output "已删除：$($item.Name)"
    }
    catch {
        Exit-WithMessage 1 ("错误：删除失败 {0} —— {1}" -f $item.FullName, $_.Exception.Message)
    }
}
Write-Output "完成：删除 $deleted 个备份文件。"
exit 0
