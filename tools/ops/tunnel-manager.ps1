<#
.SYNOPSIS
    本机 SSH 隧道的统一管理器：登记表声明、对账式拉起、只读观察外部隧道。

.DESCRIPTION
    取代「每个隧道一个专用脚本」的写法。唯一真源是 tunnels.json，本脚本只做对账：

        status   一张表看完所有隧道的目标、转发、pid、存活状态
        ensure   把 owner=dsh 且 enabled=true 的隧道补齐；健康的一律不动
        restart  重启某条（仅 owner=dsh）
        stop     停止某条（仅 owner=dsh）
        logs     看日志尾部

    纪律：
    - owner=project 的隧道只读（由项目侧 tunnel-daemon 负责），绝不启动/停止，
      否则两个守护会互相掐；
    - enabled=false 的条目只是退役声明，不参与对账；
    - 健康判定按「目标主机 + 全部转发」匹配命令行，不用端口探测，避免误杀；
    - 启动尝试带失败退避：同一隧道两次尝试至少隔 60s，连续失败 60→120（上限 120）；
      但失败原因若是远端端口未释放（sshd 报 remote port forwarding failed for listen port N），
      阶梯改为「前 3 次各 20s，之后封顶 60s」——端口通常几十秒内自己释放，跟着长阶梯干等就是
      2026-11-23 那次 10 分钟 502 的直接成因；
      状态记在 ~/.dsh/logs/tunnels-state.json，单条隧道的「读→改→写」整段在
      Global\dsh-tunnel-manager 互斥内完成，且每次尝试后立即落盘（不再「循环末尾统一写」，
      否则进程被守护 60s 超时杀掉时这一轮的计数会整段丢失）；
    - 所有动作写一个日志 ~/.dsh/logs/tunnels.log。

.PARAMETER Command
    status | ensure | restart | stop | logs

.PARAMETER Name
    restart / stop 时的隧道名。

.EXAMPLE
    pwsh -NoProfile -File tunnel-manager.ps1 status
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('status', 'ensure', 'restart', 'stop', 'logs')]
    [string]$Command = 'status',
    [Parameter(Position = 1)]
    [string]$Name,
    [int]$Tail = 20
)

$ErrorActionPreference = 'Continue'
$registryPath = Join-Path $PSScriptRoot 'tunnels.json'
$logPath = Join-Path $env:USERPROFILE '.dsh\logs\tunnels.log'
$logDir = Split-Path -Parent $logPath
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

# 跨进程序列化：守护的 ensure 与人工 restart/stop 可能同时判定「隧道缺失并启动」，
# 用全局命名互斥把「判定 + 启动」整段临界区串起来，避免两条 ssh 抢同一个远端监听端口。
$mutexName = 'Global\dsh-tunnel-manager'
$mutexTimeoutMs = 10000

# ---- 失败退避 ----
# 远端监听端口在旧连接彻底关闭前不会释放，此时新 ssh 会因 ExitOnForwardFailure 立刻退出；
# 如果不加节流，ensure 每 20 秒重试一次，每次重试又把端口占住，形成「越重建越失败」的正反馈
# （2026-11-14 14:49–14:50 的重建风暴）。这里用状态文件记录每条隧道的启动尝试与结果：
#   - 同一隧道两次启动尝试至少间隔 $minAttemptIntervalSec；
#   - 连续失败按 failureCount 指数退避：60 → 120，上限 120；
#   - 例外：失败原因是「远端端口未释放」（remote port forwarding failed）时，端口往往几十秒内
#     就自己释放，用长阶梯干等会把一次抖动放大成十几分钟中断（2026-11-23 17:22–17:33 实测）。
#     这类失败走独立阶梯：前 $portBusyFreeRetries 次固定 $portBusyRetrySec（20s），之后封顶
#     $portBusyMaxBackoffSec（60s）。判定依据是 ssh 的 stderr（%TEMP%\tunnel-<name>.err）。
#   - 命中进程（恢复）后 failureCount 归零；
#   - 显式 restart 不受退避限制，但同样要过 5 秒观察窗：失败要记 [ERR] 并累加 failureCount，
#     只有这样「假成功」才不会把退避阶梯清空、把一次端口冲突刷成无限次重建。
$statePath = Join-Path $env:USERPROFILE '.dsh\logs\tunnels-state.json'
$minAttemptIntervalSec = 60
$maxBackoffSec = 120          # 其它失败原因：退避上限（原 300s，实测封顶过长）
$portBusyRetrySec = 20        # 远端端口未释放：前 N 次的重试间隔（原 45s）
$portBusyMaxBackoffSec = 60   # 远端端口未释放：退避上限（远低于 120s）
$portBusyFreeRetries = 3      # 远端端口未释放：仍按固定间隔重试的失败次数
$portBusyPattern = 'remote port forwarding failed'
$skipLogIntervalSec = 120   # 退避期内 [SKIP] 的最小记录间隔，避免每 20 秒刷日志
$startVerifyMs = 5000       # 启动后观察窗口：远端端口冲突导致的退出通常 1 秒内发生

function Write-TunnelLog {
    param([string]$Message)
    $line = '{0}  {1}' -f (Get-Date -Format 'MM-dd HH:mm:ss'), $Message
    # 两个进程可能同时写日志（拿到锁的一方与写 [SKIP] 的一方），文件被短暂占用时重试
    for ($i = 1; $i -le 4; $i++) {
        try {
            Add-Content -LiteralPath $logPath -Value $line -Encoding utf8 -ErrorAction Stop
            return
        } catch {
            if ($i -lt 4) { Start-Sleep -Milliseconds 100 }
            else { Write-Warning ('写日志失败：{0}' -f $_.Exception.Message) }
        }
    }
}

function Invoke-UnderManagerLock {
    <#
        在全局互斥内执行 $Body；拿不到锁就记一行 [SKIP] 并正常返回（退出码 0）。
        无论正常、跳过还是异常，finally 里都会 ReleaseMutex + Dispose。
    #>
    param([Parameter(Mandatory)][scriptblock]$Body)

    $mutex = $null
    $acquired = $false
    try {
        $mutex = [System.Threading.Mutex]::new($false, $mutexName)
        try {
            $acquired = [bool]$mutex.WaitOne($mutexTimeoutMs)
        } catch [System.Threading.AbandonedMutexException] {
            # 上一个持有者异常退出，锁已归本进程，可以继续
            $acquired = $true
        }
        if (-not $acquired) {
            Write-TunnelLog '[SKIP] 另一个 tunnel-manager 正在操作，本轮跳过'
            return
        }
        & $Body
    } catch {
        Write-TunnelLog ('[ERR] 互斥区内异常：{0}' -f $_.Exception.Message)
    } finally {
        if ($null -ne $mutex) {
            if ($acquired) {
                try { $mutex.ReleaseMutex() } catch { }
            }
            try { $mutex.Dispose() } catch { }
        }
    }
}

function New-TunnelStateEntry {
    param([string]$TunnelName)
    return [ordered]@{
        name          = $TunnelName
        lastAttemptAt = ''
        lastResult    = ''
        lastReason    = ''   # 上次失败的 ssh stderr 首行，用于判定走哪条退避阶梯
        failureCount  = 0
        lastSkipLogAt = ''
    }
}

function ConvertTo-StateTime {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
    try {
        return [datetime]::Parse($Text, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
    } catch { return $null }
}

function ConvertTo-IsoText {
    <#
        ConvertFrom-Json 会把 ISO 时间串自动变成 [datetime]，再 [string] 强转就按区域格式输出
        （zh-CN 下是 2026/11/14 15:27:14，非 InvariantCulture 解析会失败并悄悄丢掉退避状态）。
        这里统一回落成 ISO 文本再入库。
    #>
    param($Value)
    if ($null -eq $Value) { return '' }
    if ($Value -is [datetime]) { return $Value.ToString('o') }
    return [string]$Value
}

function Read-TunnelState {
    <#
        读退避状态。文件缺失或损坏一律当空状态处理：退避信息可以丢，
        但绝不能让 ensure/status 因为一个状态文件而失败。
        调用方必须已持有跨进程互斥。
    #>
    $state = [ordered]@{ updatedAt = ''; tunnels = [ordered]@{} }
    if (-not (Test-Path -LiteralPath $statePath)) { return $state }
    try {
        $raw = Get-Content -LiteralPath $statePath -Raw -Encoding utf8 -ErrorAction Stop
        if ([string]::IsNullOrWhiteSpace($raw)) { return $state }
        $obj = $raw | ConvertFrom-Json -ErrorAction Stop
        if ($obj.tunnels) {
            foreach ($prop in $obj.tunnels.PSObject.Properties) {
                $v = $prop.Value
                $state.tunnels[$prop.Name] = [ordered]@{
                    name          = $prop.Name
                    lastAttemptAt = (ConvertTo-IsoText $v.lastAttemptAt)
                    lastResult    = [string]$v.lastResult
                    lastReason    = [string]$v.lastReason
                    failureCount  = [int]$v.failureCount
                    lastSkipLogAt = (ConvertTo-IsoText $v.lastSkipLogAt)
                }
            }
        }
    } catch {
        Write-TunnelLog ('[ERR] 退避状态文件不可用，按空状态继续：{0}' -f $_.Exception.Message)
    }
    return $state
}

function Write-TunnelState {
    <#
        原子写：先写同目录临时文件再整份替换。
        直接 Set-Content 到目标文件时，进程在写到一半被杀（守护 60s 超时会强杀 ensure）会留下
        截断的 JSON，Read-TunnelState 只能按空状态继续，所有隧道的 failureCount 一起丢。
        调用方必须已持有跨进程互斥。
    #>
    param([Parameter(Mandatory)]$State)
    $State.updatedAt = (Get-Date).ToString('o')
    $tmpPath = $statePath + '.tmp'
    try {
        ($State | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $tmpPath -Encoding utf8 -ErrorAction Stop
        Move-Item -LiteralPath $tmpPath -Destination $statePath -Force -ErrorAction Stop
    } catch {
        Write-TunnelLog ('[ERR] 写退避状态失败：{0}' -f $_.Exception.Message)
        if (Test-Path -LiteralPath $tmpPath) { Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue }
    }
}

function Read-TunnelStateEntry {
    <#
        读某一条隧道的状态（整份重读，不用循环开头那份快照）。
        调用方必须已持有跨进程互斥。
    #>
    param([string]$TunnelName)
    $state = Read-TunnelState
    $st = $state.tunnels[$TunnelName]
    if ($null -eq $st) { return (New-TunnelStateEntry $TunnelName) }
    return $st
}

function Write-TunnelStateEntry {
    <#
        单条隧道的「读→写」临界区终点：写之前重读整份状态，只替换本条，
        这样既不会用陈旧快照覆盖别的隧道，也不会让 failureCount 丢更新
        （历史日志里「连续失败 3 次」直接跳到 6 次，就是旧写法在循环末尾统一覆盖造成的）。
        调用方必须已持有跨进程互斥。
    #>
    param([string]$TunnelName, [Parameter(Mandatory)]$EntryState)
    $state = Read-TunnelState
    $state.tunnels[$TunnelName] = $EntryState
    Write-TunnelState $state
}

function Get-TunnelErrorText {
    <#
        读本次启动尝试的 ssh stderr（Start-Process 每次启动都会截断该文件，所以内容就是本次的）。
        只在判定失败之后调用；文件可能还没落盘，短暂重试几次再放弃。
    #>
    param([string]$TunnelName)
    $errFile = Join-Path $env:TEMP ("tunnel-{0}.err" -f $TunnelName)
    for ($i = 1; $i -le 6; $i++) {
        try {
            if (Test-Path -LiteralPath $errFile) {
                $text = [System.IO.File]::ReadAllText($errFile)
                if (-not [string]::IsNullOrWhiteSpace($text)) { return $text.Trim() }
            }
        } catch { }
        Start-Sleep -Milliseconds 100
    }
    return ''
}

function Test-PortBusyFailure {
    <#
        失败原因是否属于「远端监听端口还没释放」：sshd 会回
        Error: remote port forwarding failed for listen port 18443
        这类失败端口通常几十秒内就释放，值得用更短的退避去抢。
    #>
    param([string]$Reason)
    if ([string]::IsNullOrWhiteSpace($Reason)) { return $false }
    return ($Reason -match $portBusyPattern)
}

function Get-AttemptDelaySeconds {
    <#
        两次启动尝试之间至少等多久：
        - 远端端口未释放：前 $portBusyFreeRetries 次固定 $portBusyRetrySec（20s），之后封顶
          $portBusyMaxBackoffSec（60s）。端口几十秒内就释放，长阶梯会把抖动放大成十几分钟停机；
        - 其它失败原因：60s 起步按 2 的幂退避，上限 120s。
    #>
    param([int]$FailureCount, [string]$Reason = '')
    if ($FailureCount -le 0) { return $minAttemptIntervalSec }
    if (Test-PortBusyFailure $Reason) {
        if ($FailureCount -le $portBusyFreeRetries) { return $portBusyRetrySec }
        return $portBusyMaxBackoffSec
    }
    $delay = $minAttemptIntervalSec * [Math]::Pow(2, [Math]::Min($FailureCount - 1, 8))
    if ($delay -gt $maxBackoffSec) { return $maxBackoffSec }
    return [int]$delay
}

if (-not (Test-Path -LiteralPath $registryPath)) {
    Write-Output "找不到登记表：$registryPath"
    exit 1
}

$registry = Get-Content -LiteralPath $registryPath -Raw -Encoding utf8 | ConvertFrom-Json
$entries = @($registry.tunnels)

# ── 地址引用解析（2026-11-29）────────────────────────────────────────────────
# 登记表要能安全入库，所以它只描述结构（名称/归属/启用/端口/说明），
# 真实主机、用户名、内网目标全写成 `$VAR` 引用，值放 ~/.agents/local/ops/tunnels.local.json（git 外）。
# 这样「哪条隧道转发到哪」可以版本化追溯，而「是哪台机器」不出仓库。
#
# 失败必须 fail-closed：解析不出地址就标记该隧道未解析，ensure 跳过、restart 拒绝，
# 绝不用空 host/user 去连——空 host 会连到本机、空 user 会用当前账号，比不连更危险。
$script:varErrors = @{}
$script:tunnelVars = @{}
$script:varLoadError = $null
$varsFilePath = Join-Path $env:USERPROFILE '.agents\local\ops\tunnels.local.json'

if (-not (Test-Path -LiteralPath $varsFilePath)) {
    $examplePath = Join-Path $PSScriptRoot 'tunnels.local.example.json'
    $script:varLoadError = "找不到地址变量表：$varsFilePath`n  建文件：复制 $examplePath 到上面这个路径，再把 <...> 换成真实值。"
} else {
    try {
        $varsDoc = Get-Content -LiteralPath $varsFilePath -Raw -Encoding utf8 | ConvertFrom-Json
        foreach ($prop in $varsDoc.vars.PSObject.Properties) { $script:tunnelVars[$prop.Name] = [string]$prop.Value }
    } catch {
        $script:varLoadError = "地址变量表解析失败：$varsFilePath`n  $($_.Exception.Message)"
    }
}

function Resolve-TunnelRef {
    # 只认 $UPPER_SNAKE 形态。替换用 String.Replace 做字面量（-replace 会把 $ 当正则替换符出意外）；
    # 长的变量名先替换，避免短前缀把长变量名截成残值。
    param([string]$Text, [string]$Field, [string]$TunnelName)
    if (-not $Text) { return $Text }
    $names = @([regex]::Matches($Text, '\$([A-Z_][A-Z0-9_]*)') | ForEach-Object { $_.Groups[1].Value })
    if ($names.Count -eq 0) { return $Text }
    $missing = @($names | Where-Object { -not $script:tunnelVars.ContainsKey($_) } | Select-Object -Unique)
    if ($missing.Count -gt 0) {
        if (-not $script:varErrors.ContainsKey($TunnelName)) {
            $script:varErrors[$TunnelName] = [System.Collections.Generic.List[string]]::new()
        }
        $script:varErrors[$TunnelName].Add(('{0} 的 {1} 引用未定义变量：{2}' -f $TunnelName, $Field, ($missing -join ', '))) | Out-Null
    }
    $out = $Text
    foreach ($n in ($names | Select-Object -Unique | Sort-Object -Property Length -Descending)) {
        if ($script:tunnelVars.ContainsKey($n)) { $out = $out.Replace('$' + $n, $script:tunnelVars[$n]) }
    }
    return $out
}

$resolvedEntries = @()
foreach ($e in $entries) {
    $e | Add-Member -NotePropertyName _unresolved      -NotePropertyValue $false -Force
    $e | Add-Member -NotePropertyName _declaredHost    -NotePropertyValue ([string]$e.host) -Force
    $e | Add-Member -NotePropertyName _declaredForwards -NotePropertyValue ((@($e.forwards)) -join ' ') -Force
    $e.host = Resolve-TunnelRef ([string]$e.host) 'host' $e.name
    $e.user = Resolve-TunnelRef ([string]$e.user) 'user' $e.name
    $e.key  = Resolve-TunnelRef ([string]$e.key)  'key'  $e.name
    $e.forwards = @($e.forwards | ForEach-Object { Resolve-TunnelRef ([string]$_) 'forwards' $e.name })
    $resolvedEntries += $e
# 残留 $ 说明是拼错形态（如小写 $remote_prod），同样按未解析处理
    if ($script:varErrors.ContainsKey($e.name) -or $e.host -match '^\$' -or $e.user -match '^\$') {
        $e._unresolved = $true
    }
}
$entries = $resolvedEntries

function Get-Normalized {
    param([string]$Text)
    if (-not $Text) { return '' }
    return ($Text -replace '[\s"'']', '')
}

function Find-TunnelProcess {
    param($Entry)
    $hostPart = Get-Normalized $Entry.host
    $forwards = @($Entry.forwards | ForEach-Object { Get-Normalized $_ })
    $procs = Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
        $cl = Get-Normalized $p.CommandLine
        if (-not $cl.Contains($hostPart)) { continue }
        $all = $true
        foreach ($f in $forwards) {
            # 转发参数可能带 127.0.0.1: 前缀差异，两侧都做宽松匹配
            if (-not ($cl.Contains($f) -or $cl.Contains(($f -replace '^127\.0\.0\.1:', '')))) { $all = $false; break }
        }
        if ($all) { return $p }
    }
    return $null
}

function Start-Tunnel {
    param($Entry)
    # 返回 @{ Started; AlreadyRunning; Pid }：调用方据此判定本次尝试成功还是失败（失败要累加退避）
    # 二次确认（防重复的最后一道）：进锁后、真正拉起进程之前再查一次，
    # 已存在就什么都不做，绝不重复 Start-Process。
    if (Find-TunnelProcess $Entry) { return @{ Started = $false; AlreadyRunning = $true; Pid = 0 } }
    $keyPath = Join-Path $env:USERPROFILE ('.ssh\' + $Entry.key)
    if (-not (Test-Path -LiteralPath $keyPath)) {
        Write-TunnelLog ("[ERR] {0}: 私钥不存在 {1}" -f $Entry.name, $keyPath)
        return @{ Started = $false; AlreadyRunning = $false; Pid = 0 }
    }
    $sshArgs = @(
        '-N',
        '-o', 'BatchMode=yes',
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=20',
        '-o', 'ServerAliveCountMax=3',
        '-o', 'StrictHostKeyChecking=accept-new',
        '-i', $keyPath
    )
    foreach ($f in @($Entry.forwards)) { $sshArgs += @('-R', $f) }
    $sshArgs += ('{0}@{1}' -f $Entry.user, $Entry.host)

    $outFile = Join-Path $env:TEMP ("tunnel-{0}.out" -f $Entry.name)
    $errFile = Join-Path $env:TEMP ("tunnel-{0}.err" -f $Entry.name)
    $p = Start-Process -FilePath 'ssh.exe' -ArgumentList $sshArgs -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    Write-TunnelLog ("[FIX] {0}: 重建隧道 -> {1}（转发 {2} 条），pid={3}" -f $Entry.name, $Entry.host, @($Entry.forwards).Count, $p.Id)
    return @{ Started = $true; AlreadyRunning = $false; Pid = [int]$p.Id }
}

function Invoke-Ensure {
    # 调用方必须已持有跨进程互斥
    foreach ($entry in $entries) {
        if (-not $entry.enabled) { continue }
        if ($entry._unresolved) {
            # fail-closed：地址没解析出来就地停手，不拿空值去连。守护会持续重试，
            # 所以这里不必自己退避，只要每次把缺哪个变量写进日志，人能照着补。
            $why = if ($script:varErrors.ContainsKey($entry.name)) { $script:varErrors[$entry.name] -join '；' } else { "声明值 $($entry._declaredHost) 未被解析" }
            Write-TunnelLog ("[ERR] {0}: 地址未解析，跳过重建（{1}）" -f $entry.name, $why)
            continue
        }

        # 每条隧道单独「读→判定→改→写」，写之前重读整份状态：
        # 一次 ensure 可能跑十几秒（每条约 5 秒观察窗），中间被守护超时杀掉也不会丢已经记下的计数。
        $st = Read-TunnelStateEntry $entry.name

        $proc = Find-TunnelProcess $entry
        if ($proc) {
            # 命中即视为恢复：failureCount 归零，下次再断只等最小间隔，不叠加退避
            if ($st.failureCount -ne 0 -or $st.lastResult -ne 'running' -or $st.lastReason) {
                $st.failureCount = 0
                $st.lastResult = 'running'
                $st.lastReason = ''
                Write-TunnelStateEntry $entry.name $st
            }
            continue
        }
        if ($entry.owner -ne 'dsh') {
            # 外部归属：只报告，不接管
            continue
        }

        # ---- 退避判定：退避期内直接跳过，不写 [FIX]，最多每 2 分钟记一行 [SKIP]
        $now = Get-Date
        $delaySec = Get-AttemptDelaySeconds $st.failureCount $st.lastReason
        $lastAttempt = ConvertTo-StateTime $st.lastAttemptAt
        if ($lastAttempt) {
            $dueAt = $lastAttempt.AddSeconds($delaySec)
            if ($now -lt $dueAt) {
                $lastSkip = ConvertTo-StateTime $st.lastSkipLogAt
                if ((-not $lastSkip) -or (($now - $lastSkip).TotalSeconds -ge $skipLogIntervalSec)) {
                    Write-TunnelLog ("[SKIP] {0}: 退避中（距上次尝试 {1}s，下次 {2}s 后）" -f `
                            $entry.name, [int]($now - $lastAttempt).TotalSeconds, [int][Math]::Ceiling(($dueAt - $now).TotalSeconds))
                    $st.lastSkipLogAt = $now.ToString('o')
                    Write-TunnelStateEntry $entry.name $st
                }
                continue
            }
        }

        # ---- 允许尝试：先把「尝试时间 + 进行中」落盘，再启动，最后按观察窗口判定成败
        $st.lastAttemptAt = $now.ToString('o')
        $st.lastResult = 'starting'
        Write-TunnelStateEntry $entry.name $st
        $launch = Start-Tunnel $entry

        if ($launch.AlreadyRunning) {
            $st.failureCount = 0
            $st.lastResult = 'running'
            $st.lastReason = ''
            Write-TunnelStateEntry $entry.name $st
            continue
        }
        if (-not $launch.Started) {
            $reason = Get-TunnelErrorText $entry.name
            $st.failureCount = [int]$st.failureCount + 1
            $st.lastResult = 'failed'
            $st.lastReason = $reason
            Write-TunnelStateEntry $entry.name $st
            Write-TunnelLog ("[ERR] {0}: 未能启动（连续失败 {1} 次，原因：{2}），下次退避 {3}s" -f `
                    $entry.name, $st.failureCount, ($(if ($reason) { $reason } else { '未取到 ssh stderr' })), (Get-AttemptDelaySeconds $st.failureCount $reason))
            continue
        }

        $deadline = (Get-Date).AddMilliseconds($startVerifyMs)
        while ((Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 250
            if (-not (Get-Process -Id $launch.Pid -ErrorAction SilentlyContinue)) { break }
        }
        if (Get-Process -Id $launch.Pid -ErrorAction SilentlyContinue) {
            $st.failureCount = 0
            $st.lastResult = 'started'
            $st.lastReason = ''
        } else {
            $reason = Get-TunnelErrorText $entry.name
            $st.failureCount = [int]$st.failureCount + 1
            $st.lastResult = 'failed'
            $st.lastReason = $reason
            $nextDelay = Get-AttemptDelaySeconds $st.failureCount $reason
            if (Test-PortBusyFailure $reason) {
                Write-TunnelLog ("[ERR] {0}: 远端端口未释放（{1}，连续失败 {2} 次），下次退避 {3}s（端口通常几十秒内释放，封顶 {4}s）" -f `
                        $entry.name, $reason, $st.failureCount, $nextDelay, $portBusyMaxBackoffSec)
            } else {
                Write-TunnelLog ("[ERR] {0}: 启动后立即退出（连续失败 {1} 次，原因：{2}），下次退避 {3}s" -f `
                        $entry.name, $st.failureCount, ($(if ($reason) { $reason } else { '未取到 ssh stderr' })), $nextDelay)
            }
        }
        Write-TunnelStateEntry $entry.name $st
    }
}

function Invoke-Restart {
    param($Entry)
    # 调用方必须已持有跨进程互斥
    # 人工/探针 restart 不受退避限制，但必须和 ensure 一样过 5 秒观察窗：
    # 「ssh 进程起来了」不等于「隧道绑上了」——远端端口被旧会话占住时 ssh 会在 1 秒内退出，
    # 旧写法当场记 restarting/running 并清零 failureCount，等于把假成功写进状态，
    # 下一轮 ensure 又从 0 重新叠加，日志里就出现反复重建与计数跳变。
    $st = Read-TunnelStateEntry $Entry.name

    $proc = Find-TunnelProcess $Entry
    if ($proc) {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        Write-TunnelLog ("[FIX] {0}: 按要求重启，已停 pid={1}" -f $Entry.name, $proc.ProcessId)
        Start-Sleep -Seconds 2
    }

    $st.lastAttemptAt = (Get-Date).ToString('o')
    $st.lastResult = 'restarting'
    $st.lastSkipLogAt = ''
    Write-TunnelStateEntry $Entry.name $st
    $launch = Start-Tunnel $Entry

    if ($launch.AlreadyRunning) {
        $st.failureCount = 0
        $st.lastResult = 'running'
        $st.lastReason = ''
        Write-TunnelStateEntry $Entry.name $st
        return $true
    }
    if (-not $launch.Started) {
        $reason = Get-TunnelErrorText $Entry.name
        $st.failureCount = [int]$st.failureCount + 1
        $st.lastResult = 'failed'
        $st.lastReason = $reason
        Write-TunnelStateEntry $Entry.name $st
        Write-TunnelLog ("[ERR] {0}: 重启未能启动（连续失败 {1} 次，原因：{2}），下次退避 {3}s" -f `
                $Entry.name, $st.failureCount, ($(if ($reason) { $reason } else { '未取到 ssh stderr' })), (Get-AttemptDelaySeconds $st.failureCount $reason))
        return $false
    }

    # 5 秒观察窗（与 ensure 的 $startVerifyMs 一致）：远端端口冲突导致的退出通常 1 秒内发生
    $deadline = (Get-Date).AddMilliseconds($startVerifyMs)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 250
        if (-not (Get-Process -Id $launch.Pid -ErrorAction SilentlyContinue)) { break }
    }
    if (Get-Process -Id $launch.Pid -ErrorAction SilentlyContinue) {
        $st.failureCount = 0
        $st.lastResult = 'started'
        $st.lastReason = ''
        Write-TunnelStateEntry $Entry.name $st
        Write-TunnelLog ("[OK] {0}: 重启后 {1} 秒内存活，pid={2}" -f $Entry.name, [int]($startVerifyMs / 1000), $launch.Pid)
        return $true
    }

    $reason = Get-TunnelErrorText $Entry.name
    $st.failureCount = [int]$st.failureCount + 1
    $st.lastResult = 'failed'
    $st.lastReason = $reason
    Write-TunnelStateEntry $Entry.name $st
    $nextDelay = Get-AttemptDelaySeconds $st.failureCount $reason
    if (Test-PortBusyFailure $reason) {
        Write-TunnelLog ("[ERR] {0}: 重启后立即退出，远端端口未释放（{1}，连续失败 {2} 次），下次退避 {3}s（封顶 {4}s）" -f `
                $Entry.name, $reason, $st.failureCount, $nextDelay, $portBusyMaxBackoffSec)
    } else {
        Write-TunnelLog ("[ERR] {0}: 重启后立即退出（连续失败 {1} 次，原因：{2}），下次退避 {3}s" -f `
                $Entry.name, $st.failureCount, ($(if ($reason) { $reason } else { '未取到 ssh stderr' })), $nextDelay)
    }
    return $false
}

function Invoke-Stop {
    param($Entry)
    # 调用方必须已持有跨进程互斥
    $proc = Find-TunnelProcess $Entry
    if ($proc) {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        Write-TunnelLog ("[FIX] {0}: 按要求停止 pid={1}" -f $Entry.name, $proc.ProcessId)
        Write-Output "已停止 $($Entry.name)"
    } else {
        Write-Output "$($Entry.name) 本来就没在跑"
    }
}

function Format-Uptime {
    param($StartTime)
    if (-not $StartTime) { return '-' }
    $span = (Get-Date) - $StartTime
    if ($span.TotalHours -ge 1) { return ('{0}h{1}m' -f [int]$span.TotalHours, $span.Minutes) }
    return ('{0}m' -f [int]$span.TotalMinutes)
}

switch ($Command) {
    'status' {
        $rows = @()
        foreach ($entry in $entries) {
            $proc = Find-TunnelProcess $entry
            $state = if (-not $entry.enabled) { 'RETIRED' } elseif ($proc) { 'RUNNING' } else { 'DOWN' }
            $startTime = $null
            if ($proc) { $startTime = (Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue).StartTime }
            $rows += [pscustomobject]@{
                名称   = $entry.name
                归属   = $entry.owner
                启用   = $entry.enabled
                状态   = $state
                目标   = if ($entry._unresolved) { 'UNRESOLVED' } else { ('{0}@{1}' -f $entry.user, $entry.host) }
                转发数 = @($entry.forwards).Count
                PID    = if ($proc) { $proc.ProcessId } else { '-' }
                存活   = Format-Uptime $startTime
            }
        }
        $rows | Format-Table -AutoSize | Out-String -Width 200 | Write-Output
        if ($script:varLoadError) {
            Write-Output ''
            Write-Output '[地址变量表无法使用]'
            Write-Output ('  ' + $script:varLoadError)
            Write-Output '  受影响的隧道：' + ((@($entries | Where-Object { $_.enabled -and $_.owner -eq 'dsh' } | ForEach-Object { $_.name })) -join ', ')
        } elseif ($script:varErrors.Count -gt 0) {
            Write-Output ''
            Write-Output '[存在未解析的地址引用]'
            foreach ($k in ($script:varErrors.Keys | Sort-Object)) {
                foreach ($line in $script:varErrors[$k]) { Write-Output ('  ' + $line) }
            }
            Write-Output ('  补齐后重跑：' + $varsFilePath)
        }
        Write-Output ('日志：' + $logPath)
    }
    'ensure' {
        # 只读的 status/logs 不进锁；ensure 属于写操作，整段在互斥内
        Invoke-UnderManagerLock { Invoke-Ensure }
    }
    'restart' {
        if (-not $Name) { Write-Output '用法：restart <名称>'; exit 1 }
        $entry = $entries | Where-Object { $_.name -eq $Name } | Select-Object -First 1
        if (-not $entry) { Write-Output "没有这个隧道：$Name"; exit 1 }
        if ($entry.owner -ne 'dsh') { Write-Output "拒绝：$Name 归属 $($entry.owner)，由外部管理"; exit 1 }
        if ($entry._unresolved) {
            $why = if ($script:varErrors.ContainsKey($Name)) { $script:varErrors[$Name] -join '；' } else { "声明值未被解析" }
            Write-Output "拒绝：$Name 地址未解析（$why）；请在 $varsFilePath 补齐变量后重试"
            exit 1
        }
        # 「停旧 + 起新 + 5 秒观察窗」整体在互斥内，避免与守护的 ensure 交错；
        # 观察窗内死掉就返回非 0，守护的探针重建能据此判断这次重建是否真的成功。
        # $null 表示没拿到互斥（另一个 tunnel-manager 正在操作），既不是成功也不是失败，用退出码 2 区分。
        $ok = Invoke-UnderManagerLock { Invoke-Restart -Entry $entry }
        if ($null -eq $ok) { Write-Output "$Name 未执行（另一个 tunnel-manager 正在操作，本轮跳过）"; exit 2 }
        if ($ok -eq $false) { exit 1 }
        Write-Output "$Name 重启成功"
    }
    'stop' {
        if (-not $Name) { Write-Output '用法：stop <名称>'; exit 1 }
        $entry = $entries | Where-Object { $_.name -eq $Name } | Select-Object -First 1
        if (-not $entry) { Write-Output "没有这个隧道：$Name"; exit 1 }
        if ($entry.owner -ne 'dsh') { Write-Output "拒绝：$Name 归属 $($entry.owner)，由外部管理"; exit 1 }
        Invoke-UnderManagerLock { Invoke-Stop -Entry $entry }
    }
    'logs' {
        Get-Content -LiteralPath $logPath -Encoding utf8 -ErrorAction SilentlyContinue | Select-Object -Last $Tail
    }
}
