#!/usr/bin/env pwsh
<#
.SYNOPSIS
  统一凭据索引：按来源清单扫一遍，只输出"在哪、叫什么、多长"，永不打印值。

.DESCRIPTION
  **清单驱动**：来源定义全在同目录的 cred-sources.json，本脚本只实现"类型 → 扫描器"的分发。
  新增一个来源（新的密钥文件、新的 env 配置、新的目录）**只改 JSON，不改本脚本**。
  只有出现全新形态（比如某种二进制凭据库）时才需要在这里加一个 scanner。

  取值一律不进索引：本脚本只给位置与长度。真取值走
  `credential_store.py get <id>`（仅程序管道）或直接读对应文件。

.PARAMETER Query
  按 ID / 键名 / 用途 / 路径做子串过滤（不区分大小写）。

.PARAMETER ProjectRoot
  项目根目录；清单里的 {project} 占位符替换成它。默认项目正本。

.PARAMETER Sources
  只跑指定来源（逗号分隔的 id），默认跑清单里全部 enabled 的。

.PARAMETER All
  目录类来源不截断（默认只列最近 N 个）。

.EXAMPLE
  pwsh -NoProfile -File tools\ops\cred-index.ps1
  pwsh -NoProfile -File tools\ops\cred-index.ps1 -Query smtp
  pwsh -NoProfile -File tools\ops\cred-index.ps1 -Sources qcloud,project-env
#>
[CmdletBinding()]
param(
  [string]$Query = '',
  [string]$ProjectRoot = '',
  [string[]]$Sources = @(),
  [switch]$All
)

$ErrorActionPreference = 'Continue'
$script:env = @{}

# ── 清单加载 ───────────────────────────────────────────────────────
$manifestPath = Join-Path $PSScriptRoot 'cred-sources.json'
if (-not (Test-Path $manifestPath)) {
  Write-Host "找不到来源清单: $manifestPath" -ForegroundColor Red
  exit 1
}
$manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

function Resolve-SourcePath([string]$p) {
  if (-not $p) { return $null }
  $out = $p -replace '\{project\}', $ProjectRoot
  $out = $out -replace '^~', $env:USERPROFILE
  return $out
}

function Test-Hit([string]$text) {
  if (-not $Query) { return $true }
  return $text -match [regex]::Escape($Query)
}

function Write-Head([string]$t) {
  Write-Host ''
  Write-Host "── $t " -ForegroundColor Cyan
  Write-Host ('─' * [Math]::Max(10, 70 - $t.Length)) -ForegroundColor DarkGray
}

function Write-Row($id, $where, $len, $note = '') {
  $pad = 40
  $idText = if ("$id".Length -gt $pad) { "$id".Substring(0, $pad) } else { "$id".PadRight($pad) }
  $lenText = switch ($len) {
    { $_ -is [int] } { "len={0,-4}" -f $_ }
    'vault'          { 'vault      ' }
    default          { '  -        ' }
  }
  $noteText = if ($note) { " $note" } else { '' }
  Write-Host ("  {0} {1} {2}{3}" -f $idText, $lenText, $where, $noteText) -ForegroundColor $(if ($null -eq $len) { 'DarkGray' } else { 'Gray' })
}

# ── 扫描器：每种形态一个函数，签名统一 ─────────────────────────────
function Scan-DpapiRegistry($src) {
  $store = "$env:USERPROFILE\.agents\tools\lib\credential_store.py"
  if (-not (Test-Path $store)) { Write-Host '  · 未安装 credential_store.py' -ForegroundColor Yellow; return }
  $env:PYTHONIOENCODING = 'utf-8'   # Windows 下 python stdout 默认 cp936，中文会乱码
  $out = & python -X utf8 $store list 2>&1 | Out-String
  $n = 0
  foreach ($line in ($out -split "`n")) {
    if ($line -notmatch '"id"') { continue }
    try { $e = $line | ConvertFrom-Json } catch { continue }
    if (-not (Test-Hit "$($e.id) $($e.purpose) $($e.source) $($e.env)")) { continue }
    Write-Row $e.id $e.env 'vault' $e.purpose
    $n++
  }
  Write-Host ("  （命中 {0} 条；取值只能 `credential_store.py get <id>`）" -f $n) -ForegroundColor DarkGray
}

function Scan-CredentialFile($src) {
  $p = Resolve-SourcePath $src.path
  if (-not (Test-Path $p)) { Write-Host "  · 未配置（$($src.path) 不存在）" -ForegroundColor Yellow; return }
  $data = switch ($src.format) {
    'json' { Get-Content $p -Raw | ConvertFrom-Json -ErrorAction SilentlyContinue }
    default { Get-Content $p -Raw }
  }
  $entryId = if ($src.entryId) { $src.entryId } else { $src.id }
  if (-not (Test-Hit "$entryId $($src.title) $($src.where)")) { return }
  $secretField = if ($src.fields.secret) { $src.fields.secret } else { 'secret' }
  $publicField = if ($src.fields.public) { $src.fields.public } else { $null }
  $secretVal = if ($data -and $data.PSObject.Properties[$secretField]) { "$($data.$secretField)" } else { '' }
  $note = ''
  if ($publicField -and $data -and $data.PSObject.Properties[$publicField]) {
    $pub = "$($data.$publicField)"
    if ($pub.Length -gt 8) { $pub = $pub.Substring(0, 8) + '…' }
    $note = "$($src.publicLabel)=$pub"
  }
  $where = if ($src.where) { $src.where } else { Split-Path $p -Parent }
  Write-Row $entryId $where $(if ($secretVal) { $secretVal.Length } else { $null }) $note
  if ($src.warn) { Write-Host "  ⚠ $($src.warn)" -ForegroundColor Yellow }
}

function Scan-YamlRefs($src) {
  $p = Resolve-SourcePath $src.path
  if (-not (Test-Path $p)) { Write-Host "  · 未配置（$($src.path) 不存在）" -ForegroundColor Yellow; return }
  $prefix = if ($src.idPrefix) { $src.idPrefix } else { 'yaml' }
  $where = if ($src.where) { $src.where } else { Split-Path $p -Parent }
  $section = ''
  $rows = 0
  foreach ($line in [System.IO.File]::ReadAllLines($p, [System.Text.Encoding]::UTF8)) {
    if ($line -match '^(\w[\w-]*):\s*$') { $section = $Matches[1]; continue }
    if ($line -match '^\s{2}([\w./-]+):\s*(.*)$') {
      $k = $Matches[1]
      $vRaw = $Matches[2]                       # 立刻存下，后续 -notmatch 会覆盖 $Matches
      $id = "$prefix/$section/$k"
      if (-not (Test-Hit $id)) { continue }
      $v = "$vRaw".Trim().Trim("'").Trim('"')
      Write-Row $id $where $(if ($v) { $v.Length } else { $null })
      $rows++
    }
  }
  if ($rows -eq 0) { Write-Host '  · 无命中' -ForegroundColor DarkGray }
}

function Scan-EnvFile($src) {
  $paths = if ($src.paths) { $src.paths } else { @($src.path) }
  $pattern = if ($src.sensitivePattern) { $src.sensitivePattern } else { '' }
  $found = $false
  foreach ($raw in $paths) {
    $p = Resolve-SourcePath $raw
    if (-not (Test-Path $p)) { continue }
    $rel = $p.Replace($ProjectRoot + '\', '').Replace($ProjectRoot + '/', '')
    foreach ($line in [System.IO.File]::ReadAllLines($p, [System.Text.Encoding]::UTF8)) {
      if ($line -notmatch '^([A-Z0-9_]+)=(.*)$') { continue }
      $k = $Matches[1]
      $vRaw = $Matches[2]                       # 立刻存下，后续 -notmatch 会覆盖 $Matches
      if ($src.onlySensitive -and $pattern -and $k -notmatch $pattern) { continue }
      if (-not (Test-Hit $k)) { continue }
      $v = "$vRaw".Trim().Trim("'").Trim('"')
      Write-Row $k $rel $(if ($v) { $v.Length } else { $null })
      $found = $true
    }
  }
  if (-not $found) { Write-Host '  · 无命中' -ForegroundColor DarkGray }
}

function Scan-Directory($src) {
  $p = Resolve-SourcePath $src.path
  if (-not (Test-Path $p)) { Write-Host "  · 不存在（$($src.path)）" -ForegroundColor Yellow; return }
  $exts = if ($src.extensions) { $src.extensions } else { @() }
  $files = Get-ChildItem $p -File -ErrorAction SilentlyContinue |
    Where-Object { $exts.Count -eq 0 -or $_.Extension -in $exts } |
    Sort-Object LastWriteTime -Descending
  $limit = if ($src.recent) { [int]$src.recent } else { 0 }
  if (-not $All -and $limit -gt 0) { $files = $files | Select-Object -First $limit }
  foreach ($f in $files) {
    if (-not (Test-Hit $f.Name)) { continue }
    Write-Row $f.Name $src.id $f.Length ("修改 " + $f.LastWriteTime.ToString('MM-dd'))
  }
  if (-not $All -and $limit -gt 0) { Write-Host "  （只列最近 $limit 个；加 -All 看全部）" -ForegroundColor DarkGray }
}

function Scan-SshConfig($src) {
  $p = Resolve-SourcePath $src.path
  if (-not (Test-Path $p)) { Write-Host "  · 无 $($src.path)" -ForegroundColor Yellow; return }
  $hosts = @([System.IO.File]::ReadAllLines($p, [System.Text.Encoding]::UTF8) |
    Where-Object { $_ -match '^\s*Host\s+(.+)$' } |
    ForEach-Object { $Matches[1].Trim() } |
    Where-Object { $_ -notmatch '^\*' })
  $shown = 0
  foreach ($h in $hosts) {
    if (-not (Test-Hit $h)) { continue }
    Write-Row $h $src.path $null
    $shown++
  }
  if ($shown -eq 0) { Write-Host '  · 无别名' -ForegroundColor DarkGray }
}

$scanners = @{
  'dpapi-registry'  = ${function:Scan-DpapiRegistry}
  'credential-file' = ${function:Scan-CredentialFile}
  'yaml-refs'       = ${function:Scan-YamlRefs}
  'env-file'        = ${function:Scan-EnvFile}
  'directory'       = ${function:Scan-Directory}
  'ssh-config'      = ${function:Scan-SshConfig}
}

# ── 主循环：清单说什么就扫什么 ─────────────────────────────────────
$ran = 0
foreach ($src in $manifest.sources) {
  if ($src.enabled -eq $false) { continue }
  if ($Sources.Count -gt 0 -and $src.id -notin $Sources) { continue }
  $scanner = $scanners[$src.type]
  if (-not $scanner) {
    Write-Head $src.title
    Write-Host "  ✗ 未知来源类型 '$($src.type)'（清单写错，或需要给脚本加 scanner）" -ForegroundColor Red
    continue
  }
  Write-Head $src.title
  & $scanner $src
  $ran++
}

Write-Host ''
Write-Host "已扫 $ran 个来源（清单：cred-sources.json；新增来源只改清单，不改脚本）" -ForegroundColor DarkGray
Write-Host '本索引只给位置与长度，不打印值。' -ForegroundColor DarkGray
