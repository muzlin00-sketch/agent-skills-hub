<#
.SYNOPSIS
    本机入口与隧道的统一守护：只做四件事——本机固定入口、隧道对账、端到端探针、插件配置漂移检查。

.DESCRIPTION
    2026-11-14 收敛后的结构（旧的「每台远端一个专用脚本 + 多个守护」已废弃）：

        DSH 127.0.0.1:<每次启动都变>
            ↑ 本机固定入口 127.0.0.1:28459（本脚本维持，跟随 DSH 端口）
            ↑ SSH 反向隧道（tunnel-manager 按 tunnels.json 对账）
        公网入口根地址（本机配置 endpoints.publicSite.url）

    职责边界：
    - 本机固定入口：DSH 换端口后 20 秒内重新指向新端口；
    - 隧道：交给 tunnel-manager.ps1 ensure 统一对账，本脚本不单独管任何一条；
    - 端到端探针：每轮打一次公网 /pair-ping（5 秒超时），连续 3 次失败就判定链路已死并强制重建
      tunnels.json 里 enabled 的条目（每 60 秒最多一次），死态期间留 LINK-DEGRADED.flag；
    - 插件配置：每 10 轮检查一次远控插件是否被 DSH 更新清掉（只修配置，不重启）。

    健康轮次不打印任何东西，只有 [FIX]/[ERR]/[SKIP] 与心跳会进日志。

    ⚠ 本脚本拉起的每一个子进程都必须是「独立进程 + stdout/stderr 重定向到文件 + 带超时的等待」。
    绝不能写成 `& pwsh ... | Out-Null`：被拉起的 ssh.exe 是常驻进程，会继承管道写端，
    管道永远等不到 EOF，整个守护静默卡死（2026-11-14 15:14 公网 502 的根因）。
    正确写法见 Invoke-TunnelReconcile（Start-Process + WaitForExit 超时 + Stop-Process）。

.PARAMETER IntervalSec
    巡检间隔秒数，默认 20。

.PARAMETER LogPath
    日志路径，默认 ~/.dsh/logs/lan-relay-supervisor.log；超过 1MB 自动轮转。

.EXAMPLE
    pwsh -NoProfile -File lan-relay-supervisor.ps1
#>
[CmdletBinding()]
param(
    [int]$IntervalSec = 20,
    [string]$LogPath = (Join-Path $env:USERPROFILE '.dsh\logs\lan-relay-supervisor.log')
)

$ErrorActionPreference = 'Continue'
$entryPort = 28459
# 隧道对账子进程的最长等待时间；超时就杀掉它、记一行 [ERR]，继续下一轮（不能让守护跟着卡住）
$tunnelEnsureTimeoutMs = 60000
$tunnelManager = Join-Path $env:USERPROFILE '.agents\tools\ops\tunnel-manager.ps1'
$entryProxyScript = Join-Path $env:USERPROFILE '.dsh\tools\vpn-lan-forward.mjs'
$imageServerScript = Join-Path $env:USERPROFILE '.dsh\tools\image-share-server.mjs'

# ---- 端到端探针（治「隧道进程活着但链路已死」的盲区）----
# 只看进程命令行判不出「ssh 活着、转发已死」：9.6 天日志里 2 次这种形态，最长 44 分钟无人发现。
# 所以每轮从本机打一次公网 /pair-ping（健康 204），连续失败到阈值就判定链路已死并强制重建。
# 探针地址 = 公网入口根地址 + /pair-ping；根地址不写死（环境变量 DSH_PUBLIC_SITE →
# 本机配置 endpoints.publicSite.url），dot-source dsh-image.ps1 之后解析，读不到就退出。
$probeUrl = $null
$probeTimeoutSec = 5              # curl --max-time：单次探针的网络超时
$probeHardWaitMs = 8000           # 独立进程硬上限：到点强杀，绝不让守护等一个卡住的 curl
$probeDeadThreshold = 3           # 连续失败几次判定「链路已死」
$probeForceRebuildIntervalSec = 300 # 「死 → 强制重建」节流窗口：必须明显长于一次重建的恢复期，否则刚恢复又被判死、形成自我维持的震荡
$tunnelRestartTimeoutMs = 45000   # 单条隧道 restart 子进程的等待上限（内含 5 秒观察窗）
$degradedFlagPath = Join-Path $env:USERPROFILE '.dsh\logs\LINK-DEGRADED.flag'
$curlExe = Join-Path $env:SystemRoot 'System32\curl.exe'
if (-not (Test-Path -LiteralPath $curlExe)) { $curlExe = 'curl.exe' }

# 探针内存态：连续失败计数与「是否处于死态」。守护重启后归零——可接受，
# 代价只是重启后要多攒 3 次失败（约 60 秒）才能再次判定，不需要落盘。
$script:probeFailCount = 0
$script:probeDead = $false
$script:probeLastRebuildAt = [datetime]::MinValue

$logDir = Split-Path -Parent $LogPath
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

# 共享的 pwsh 路径解析。
. (Join-Path $PSScriptRoot 'lib\resolve-pwsh.ps1')

function Write-Log {
    param([string]$Message)
    $line = '{0}  {1}' -f (Get-Date -Format 'MM-dd HH:mm:ss'), $Message
    if ((Test-Path -LiteralPath $LogPath) -and (Get-Item -LiteralPath $LogPath).Length -gt 1MB) {
        Move-Item -LiteralPath $LogPath -Destination "$LogPath.1" -Force -ErrorAction SilentlyContinue
    }
    Add-Content -LiteralPath $LogPath -Value $line -Encoding utf8
    Write-Output $line
}

# 端口探测的单一实现在 tools/lib/dsh-image.ps1（与 show-image.ps1 共用），此处直接复用其 Get-DshLivePort
. (Join-Path $PSScriptRoot '..\lib\dsh-image.ps1')

# 探针地址依赖上面的 Get-PublicSiteBaseUrl，dot-source 之后才能解析。
# 解析失败就明确退出：没有探针地址 = 失去「链路已死」的唯一判据，宁可退出让人看见，也不静默空转。
try {
    $probeUrl = (Get-PublicSiteBaseUrl) + '/pair-ping'
} catch {
    Write-Log ('[ERR] 无法确定端到端探针地址，守护退出：' + $_.Exception.Message)
    exit 1
}

function Ensure-EntryProxy {
    $dshPort = Get-DshLivePort
    if ($dshPort -le 0) { return }
    if (-not (Test-Path -LiteralPath $entryProxyScript)) {
        Write-Log ('[ERR] 入口代理脚本缺失：' + $entryProxyScript)
        return
    }

    $proxy = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -match ('vpn-lan-forward\.mjs"?\s+127\.0\.0\.1\s+' + $entryPort + '\s+(\d+)') } |
        Select-Object -First 1

    if ($proxy -and ($proxy.CommandLine -match ('vpn-lan-forward\.mjs"?\s+127\.0\.0\.1\s+' + $entryPort + '\s+(\d+)')) -and [int]$Matches[1] -eq $dshPort) {
        return
    }
    if ($proxy) {
        try { Stop-Process -Id $proxy.ProcessId -Force -ErrorAction Stop } catch { }
    }
    # 同样不能管道到子进程：node 是常驻进程，stdout/stderr 已重定向到文件，
    # 它不会继承本守护的管道写端；启动后立即 dispose 掉 Process 句柄，本进程不再占着它。
    $proxyProc = Start-Process -FilePath 'node' -ArgumentList @($entryProxyScript, '127.0.0.1', "$entryPort", "$dshPort") `
        -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $env:TEMP 'entry-proxy.out') `
        -RedirectStandardError (Join-Path $env:TEMP 'entry-proxy.err')
    if ($proxyProc) { try { $proxyProc.Dispose() } catch { } }
    Write-Log ("[FIX] 本机入口 127.0.0.1:{0} -> DSH {1}" -f $entryPort, $dshPort)
}

function Ensure-ImageServer {
    # 公网图片直链：~/.dsh/share/img 的静态服务（127.0.0.1:28500）。
    # 只判断进程在不在，端口/目录细节归 image-share-server 自己；不在这里做端口探测，
    # 避免把刚启动还没 listen 的进程误判为缺失并重复拉起。
    if (-not (Test-Path -LiteralPath $imageServerScript)) {
        Write-Log ('[ERR] 图片直链服务脚本缺失：' + $imageServerScript)
        return
    }

    $server = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -match 'image-share-server\.mjs' } |
        Select-Object -First 1

    if ($server) { return }

    # 同样不能管道到子进程：stdout/stderr 全部落文件，不继承本守护的管道写端；
    # 不等待它的退出，也不保留 Process 句柄。
    $serverProc = Start-Process -FilePath 'node' -ArgumentList @($imageServerScript) `
        -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $env:TEMP 'image-share.out') `
        -RedirectStandardError (Join-Path $env:TEMP 'image-share.err')
    if ($serverProc) { try { $serverProc.Dispose() } catch { } }
    Write-Log '[FIX] 图片直链服务 127.0.0.1:28500'
}

function Get-ReconcileTargets {
    <#
        探针要重建哪些隧道，一律从 tunnels.json 现读：enabled=true 且 owner=dsh 的条目才是本守护能重建的。
        不再在脚本里写死隧道名——换一条入口隧道只改登记表，不改这里。
        读不到或解析失败时返回空数组：宁可这一轮不重建，也不去碰没权限或不存在的东西。
    #>
    $registry = Join-Path $PSScriptRoot 'tunnels.json'
    try {
        $data = Get-Content -Raw -LiteralPath $registry -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
    } catch {
        Write-Log "[ERR] 读不到隧道登记表 $registry"
        return @()
    }
    if (-not $data.tunnels) { return @() }
    return @($data.tunnels | Where-Object { $_.enabled -eq $true -and $_.owner -eq 'dsh' } | ForEach-Object { $_.name })
}
function Invoke-TunnelReconcile {
    <#
        隧道对账：独立进程 + 文件重定向 + 带超时的等待。

        不能写成 `& pwsh ... ensure 2>&1 | Out-Null`：ensure 会 Start-Process 一条常驻 ssh.exe，
        该 ssh 继承本守护的 stdout 管道写端，管道永远等不到 EOF，守护就静默卡死在这里
        （进程活着、心跳停了、隧道再断也没人重建）。
        改成 Start-Process 把子进程的 stdout/stderr 都落到文件后，本进程只等它退出，超时就杀掉。
    #>
    $outLog = Join-Path $env:TEMP 'tunnel-ensure.out'
    $errLog = Join-Path $env:TEMP 'tunnel-ensure.err'
    $pwshExe = Resolve-PwshPath
    if (-not $pwshExe) { throw '找不到 pwsh.exe，无法启动隧道确保任务' }
    $proc = Start-Process -FilePath $pwshExe `
        -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $tunnelManager, 'ensure') `
        -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    if ($proc.WaitForExit($tunnelEnsureTimeoutMs)) { return }

    try { Stop-Process -Id $proc.Id -Force -ErrorAction Stop } catch { }
    Write-Log '[ERR] 隧道对账超时，已放弃本轮'
}

function Invoke-LinkProbe {
    <#
        端到端探针：从本机打公网 /pair-ping，健康时 204。
        必须是「独立进程 + 文件重定向 + 带超时的等待」：本守护的 stdout 被看门狗/终端当管道持有，
        任何把不受控子进程接进管道的写法都可能让整条管道等不到 EOF（见文件头 2026-11-14 的教训）。
        curl.exe 正常情况下几秒内自己退出，但网络卡住时不受控，所以再加 8 秒硬上限并强杀。
    #>
    $outFile = Join-Path $env:TEMP 'link-probe.out'
    $errFile = Join-Path $env:TEMP 'link-probe.err'
    if (Test-Path -LiteralPath $outFile) { Remove-Item -LiteralPath $outFile -Force }
    try {
        $proc = Start-Process -FilePath $curlExe `
            -ArgumentList @('-s', '-o', 'NUL', '-w', '%{http_code}', '--max-time', "$probeTimeoutSec", $probeUrl) `
            -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    } catch {
        return @{ Ok = $false; Code = ('curl 启动失败：' + $_.Exception.Message) }
    }
    if (-not $proc.WaitForExit($probeHardWaitMs)) {
        try { Stop-Process -Id $proc.Id -Force -ErrorAction Stop } catch { }
        return @{ Ok = $false; Code = 'timeout' }
    }
    $code = ''
    try {
        if (Test-Path -LiteralPath $outFile) { $code = ([System.IO.File]::ReadAllText($outFile)).Trim() }
    } catch { }
    return @{ Ok = ($code -eq '204'); Code = $(if ($code) { $code } else { 'empty' }) }
}

function Write-DegradedFlag {
    # 降级标记：每轮刷新，内容带最新时间与失败次数，事后一眼能看出「那段时间是靠备份撑着的」
    param([int]$FailCount)
    try {
        $lines = @(
            ('时间：' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')),
            ('连续失败：{0} 次（阈值 {1} 次）' -f $FailCount, $probeDeadThreshold),
            ('探针：' + $probeUrl + '（健康应返回 204）'),
            '含义：端到端链路已判定为死，公网访问在这段时间靠备份通道/重建流程撑着。'
        )
        Set-Content -LiteralPath $degradedFlagPath -Value $lines -Encoding utf8 -ErrorAction Stop
    } catch {
        Write-Log ('[ERR] 写降级标记失败：' + $_.Exception.Message)
    }
}

function Invoke-ForceRebuild {
    # 逐条 restart：每条都可能因远端端口未释放而失败，失败只记日志，绝不中断后面几条
    param([string]$TunnelName)
    $outFile = Join-Path $env:TEMP ("probe-restart-{0}.out" -f $TunnelName)
    $errFile = Join-Path $env:TEMP ("probe-restart-{0}.err" -f $TunnelName)
    try {
        $pwshExe = Resolve-PwshPath
    if (-not $pwshExe) { throw '找不到 pwsh.exe，无法启动隧道确保任务' }
    $proc = Start-Process -FilePath $pwshExe `
            -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $tunnelManager, 'restart', $TunnelName) `
            -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $outFile -RedirectStandardError $errFile
        if (-not $proc.WaitForExit($tunnelRestartTimeoutMs)) {
            try { Stop-Process -Id $proc.Id -Force -ErrorAction Stop } catch { }
            Write-Log ("[ERR] 探针重建 {0} 超时（{1}s），已放弃这条" -f $TunnelName, [int]($tunnelRestartTimeoutMs / 1000))
            return
        }
        if ($proc.ExitCode -ne 0) {
            $tail = ''
            try {
                if (Test-Path -LiteralPath $errFile) {
                    $tail = ((Get-Content -LiteralPath $errFile -Encoding utf8 -ErrorAction SilentlyContinue) | Select-Object -Last 2) -join ' '
                }
            } catch { }
            Write-Log ("[ERR] 探针重建 {0} 失败（退出码 {1}）{2}" -f $TunnelName, $proc.ExitCode, $(if ($tail) { '：' + $tail } else { '' }))
        }
    } catch {
        Write-Log ("[ERR] 探针重建 {0} 异常：{1}" -f $TunnelName, $_.Exception.Message)
    }
}

function Invoke-LinkProbeCycle {
    <#
        每轮一次的探针判定：
        - 成功且此前是死态 → [OK] 探针恢复，删降级标记；
        - 连续失败达到 $probeDeadThreshold → 判定链路已死（不看进程），写降级标记；
          同一轮「死→强制重建」最多每 $probeForceRebuildIntervalSec 秒触发一次。
    #>
    $result = Invoke-LinkProbe
    if ($result.Ok) {
        if ($script:probeDead) {
            $failed = $script:probeFailCount
            Write-Log ("[OK] 探针恢复（此前连续 {0} 次失败）" -f $failed)
            $script:probeDead = $false
            $script:probeFailCount = 0
            if (Test-Path -LiteralPath $degradedFlagPath) {
                try {
                    Remove-Item -LiteralPath $degradedFlagPath -Force -ErrorAction Stop
                    Write-Log '[OK] 链路降级标记已删除（LINK-DEGRADED.flag）'
                } catch {
                    Write-Log ('[ERR] 删除降级标记失败：' + $_.Exception.Message)
                }
            }
        } else {
            $script:probeFailCount = 0
        }
        return
    }

    $script:probeFailCount++
    if ($script:probeFailCount -lt $probeDeadThreshold) { return }

    $now = Get-Date
    if (-not $script:probeDead) {
        $script:probeDead = $true
        Write-Log ("[ERR] 探针连续 {0} 次失败（最后一次返回：{1}），判定链路已死" -f $script:probeFailCount, $result.Code)
    }
    Write-DegradedFlag $script:probeFailCount

    # 节流：死态下最多每 $probeForceRebuildIntervalSec 秒重建一次，避免 20 秒一轮狂刷 restart。
    if (($now - $script:probeLastRebuildAt).TotalSeconds -lt $probeForceRebuildIntervalSec) { return }
    $script:probeLastRebuildAt = $now
    Write-Log ("[FIX] 探针判定链路已死，强制重建隧道（连续 {0} 次失败）" -f $script:probeFailCount)
    foreach ($t in (Get-ReconcileTargets)) { Invoke-ForceRebuild $t }
    # 重建后的隧道需要几十秒才恢复转发，这段时间探针必然还失败。
    # 计数不清零就会「重建完立刻又满足阈值」，配合节流窗口形成固定频率的无限重建（实测一天 300 次）。
    # 清零后重新积累，死态标记保留，恢复时照常走 [OK] 分支删标记。
    $script:probeFailCount = 0
}

# 单实例：已有守护在跑就退出，避免两个循环互相掐
# 上一个守护被看门狗强杀时本互斥会处于「被抛弃」状态，WaitOne 抛 AbandonedMutexException
# 但锁已经归本进程，按「已获得」处理，否则看门狗每杀一次都要多等一轮才能恢复。
$mutex = New-Object System.Threading.Mutex($false, 'Global\dsh-lan-relay-supervisor')
$hasMutex = $false
try {
    $hasMutex = $mutex.WaitOne(0)
} catch [System.Threading.AbandonedMutexException] {
    $hasMutex = $true
}
if (-not $hasMutex) {
    Write-Log '已有守护实例在运行，本实例退出。'
    exit 0
}

Write-Log ("守护启动，间隔 {0}s；入口 127.0.0.1:{1}；隧道由 tunnels.json 对账；探针 {2}（连续 {3} 次失败判定为死，重建节流 {4}s）" -f `
        $IntervalSec, $entryPort, $probeUrl, $probeDeadThreshold, $probeForceRebuildIntervalSec)

$cycle = 0
try {
    while ($true) {
        try { Ensure-EntryProxy } catch { Write-Log ('[入口] 巡检异常：' + $_.Exception.Message) }
        try { Ensure-ImageServer } catch { Write-Log ('[图片直链] 巡检异常：' + $_.Exception.Message) }

        # 端到端探针：不看进程，直接从本机打公网 /pair-ping；连续失败到阈值就强制重建端口池三条隧道。
        # 放在入口/图片巡检之后：本机入口刚被修正过的这一轮，探针才不会把「入口代理滞后」误判成隧道死。
        try { Invoke-LinkProbeCycle } catch { Write-Log ('[探针] 巡检异常：' + $_.Exception.Message) }

        # 隧道：统一交给登记表对账（owner=project 的条目只观察，不会被本守护拉起）
        # 必须走独立进程 + 超时，不能管道到子进程（见 Invoke-TunnelReconcile 的说明）
        try {
            if (Test-Path -LiteralPath $tunnelManager) { Invoke-TunnelReconcile }
        } catch {
            Write-Log ('[隧道] 巡检异常：' + $_.Exception.Message)
        }

        $cycle++
        # 每 5 轮检查一次远控插件的配置是否被 DSH 更新清掉（只修配置，不重启），并落一行心跳。
        # 心跳间隔同时是看门狗的「存活凭据」：看门狗按日志 mtime 超过 300s 判「活着但卡住」并强杀。
        # 加了探针之后单轮从 ~24s 变成 ~27s，10 轮就逼近 300s（实测出现过 301s 的间隔），
        # 所以收紧到 5 轮（~150s），留足余量。
        if ($cycle % 5 -eq 0) {
            $repair = Join-Path $env:USERPROFILE '.agents\tools\ops\dsh-remote-repair.ps1'
            if (Test-Path -LiteralPath $repair) {
                try {
                    $repairLog = Join-Path $env:TEMP 'dsh-remote-repair.out'
                    $rpExe = Resolve-PwshPath
                    if (-not $rpExe) { throw '找不到 pwsh.exe，无法启动修复脚本' }
                    $rp = Start-Process -FilePath $rpExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $repair) `
                        -WindowStyle Hidden -PassThru -RedirectStandardOutput $repairLog -RedirectStandardError "$repairLog.err"
                    if ($rp.WaitForExit(60000)) {
                        $lines = Get-Content -LiteralPath $repairLog -ErrorAction SilentlyContinue
                        if ($lines -match 'REPAIRED') { Write-Log ('[插件] ' + (($lines | Where-Object { $_ -match 'REPAIRED' }) -join ' ')) }
                    }
                } catch { Write-Log ('[插件] 检查异常：' + $_.Exception.Message) }
            }
            Write-Log ("心跳：已完成 {0} 轮巡检" -f $cycle)
        }
        Start-Sleep -Seconds $IntervalSec
    }
} finally {
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
