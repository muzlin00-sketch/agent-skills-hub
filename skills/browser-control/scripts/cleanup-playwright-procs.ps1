# 清理 Playwright 残留浏览器进程
#
# 只处理命令行带 Playwright 标记的 msedge/chrome（MCP、CLI、recordVideo 都没有例外），
# 用户自己开的 Edge/Chrome 没有这些标记，永远不会被碰到。
#
#   pwsh -NoProfile -File cleanup-playwright-procs.ps1            # 预览
#   pwsh -NoProfile -File cleanup-playwright-procs.ps1 -Apply     # 执行

param(
    [switch]$Apply
)

$ErrorActionPreference = "Stop"
$pattern = "ms-playwright|--remote-debugging-pipe|playwright_chromiumdev_profile"

$all = Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" -ErrorAction SilentlyContinue
if (-not $all) {
    Write-Output "没有找到 msedge/chrome 进程。"
    exit 0
}

$roots = $all | Where-Object { $_.CommandLine -match $pattern }
if (-not $roots) {
    Write-Output "没有 Playwright 残留进程（共 $($all.Count) 个浏览器进程，全部视为用户自己的）。"
    exit 0
}

# 递归收集子进程：只清 Playwright 树，不碰同名的其他实例
$ids = [System.Collections.Generic.HashSet[int]]::new()
foreach ($p in $roots) { [void]$ids.Add([int]$p.ProcessId) }
$grew = $true
while ($grew) {
    $grew = $false
    foreach ($p in $all) {
        if ($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)) {
            [void]$ids.Add([int]$p.ProcessId)
            $grew = $true
        }
    }
}

$memMB = [math]::Round((($all | Where-Object { $ids.Contains([int]$_.ProcessId) } | Measure-Object WorkingSet64 -Sum).Sum) / 1MB)
Write-Output "Playwright 进程树: $($ids.Count) 个，内存约 $memMB MB"
Write-Output "启动时间分布:"
$all | Where-Object { $ids.Contains([int]$_.ProcessId) } |
    Group-Object { $_.CreationDate.ToString("HH:mm") } |
    Sort-Object Name |
    ForEach-Object { Write-Output ("  {0}  {1} 个" -f $_.Name, $_.Count) }

if (-not $Apply) {
    Write-Output ""
    Write-Output "预览模式，未执行。加 -Apply 才会真的结束这些进程。"
    exit 0
}

foreach ($id in $ids) {
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 2

$left = Get-Process -Name msedge, chrome -ErrorAction SilentlyContinue
$leftMem = [math]::Round((($left | Measure-Object WorkingSet64 -Sum).Sum) / 1GB, 2)
Write-Output "已清理。剩余浏览器进程 $($left.Count) 个（用户自己的），内存 $leftMem GB"
