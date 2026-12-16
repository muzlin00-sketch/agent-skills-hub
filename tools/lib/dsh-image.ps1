<#
.SYNOPSIS
    图片展示与公网直链的共享实现：端口探测、远控在线状态、直链发布、展示模式判定。

.DESCRIPTION
    本文件只定义函数，dot-source 后使用，不产生任何副作用：

        . "$env:USERPROFILE\.agents\tools\lib\dsh-image.ps1"

    调用方：
      - share-image.ps1          只用 Publish-ImageToShare（行为与旧脚本逐字一致）
      - show-image.ps1           用 Get-DshDeviceActivity / Get-DshLivePort / Get-DshPairStatus /
                                 Resolve-ShowImageMode / Publish-ImageToShare
      - lan-relay-supervisor.ps1 只用 Get-DshLivePort

    auto 判据（两级）：
      1. 远控插件的配对设备表（`$DSH_HOME/remote-web-ui-devices.json`）里每台设备的
         `lastSeenAt`（epoch 毫秒）：任一台在最近 -WindowMinutes 分钟（默认 10）内活动过 → remote。
         这是「最近有没有人看过」，不会被 onlineCount 的瞬时抖动误导。
      2. 设备表读不到 / 字段缺失 → 回退旧的瞬时 onlineCount 判据（第二判据，行为不变）。
      两级都拿不到 → 降级 local 并 stderr 警告（保守：宁可不显示也不外泄）。

    公网直链链路：~/.dsh/share/img/<名> → image-share-server.mjs（127.0.0.1:28500）
→ SSH 反向隧道 img-share → 远程中转 nginx /img/ → 公网入口根地址 + /img/<名>

    公网入口根地址不写死在本文件：见 Get-PublicSiteBaseUrl（环境变量 DSH_PUBLIC_SITE →
    本机配置 endpoints.publicSite.url → 报错退出）。私有域名只存在于本机配置（不进共享仓库），
    脚本同步进共享仓库后仍可用，不再依赖脱敏规则去替换字面量。
#>

# 公网直链目录与扩展名白名单的唯一真源
function Get-ImageShareConfig {
    [CmdletBinding()]
    param()

    return [pscustomobject]@{
        ShareDir          = Join-Path $env:USERPROFILE '.dsh\share\img'
        AllowedExtensions = @('.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg')
    }
}

# 公网入口根地址的唯一读取入口：环境变量 DSH_PUBLIC_SITE → 本机配置 endpoints.publicSite.url → 报错退出。
# 为什么不给默认值：域名属于本机事实，写进脚本后同步共享仓库时会被脱敏规则替换成占位符字面量，
# 功能直接坏（「脱敏即崩」）。配置源是 config/tool-paths.json，整目录不进共享仓库，脚本侧保持通用。
# 支持 tool-paths 的 ${env:VAR|缺省值} 写法，语义与 tools/lib/tool-paths.mjs 的 resolveValue 一致。
function Get-PublicSiteBaseUrl {
    [CmdletBinding()]
    param([string]$Override = '')

    if (-not [string]::IsNullOrWhiteSpace($Override)) { return $Override.TrimEnd('/') }

    $fromEnv = $env:DSH_PUBLIC_SITE
    if (-not [string]::IsNullOrWhiteSpace($fromEnv)) { return $fromEnv.TrimEnd('/') }

    $configPath = $env:AGENT_TOOL_PATHS
    if ([string]::IsNullOrWhiteSpace($configPath)) {
        $agentHome = $env:AGENT_HOME
        if ([string]::IsNullOrWhiteSpace($agentHome)) { $agentHome = Join-Path $env:USERPROFILE '.agents' }
        $configPath = Join-Path $agentHome 'config\tool-paths.json'
    }

    $value = $null
    if (Test-Path -LiteralPath $configPath) {
        try {
            $config = Get-Content -LiteralPath $configPath -Raw -Encoding utf8 | ConvertFrom-Json -ErrorAction Stop
            $value = $config.endpoints.publicSite.url
        } catch {
            $value = $null
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($value)) {
        $m = [regex]::Match($value, '^\$\{env:([A-Za-z_][A-Za-z0-9_]*)(?:\|(.*))?\}$')
        if ($m.Success) {
            $envValue = [Environment]::GetEnvironmentVariable($m.Groups[1].Value)
            if (-not [string]::IsNullOrWhiteSpace($envValue)) { $value = $envValue }
            elseif ($m.Groups[2].Success) { $value = $m.Groups[2].Value }
            else { $value = $null }
        }
        if (-not [string]::IsNullOrWhiteSpace($value)) { return $value.TrimEnd('/') }
    }

    throw ('未配置公网入口地址：请设环境变量 DSH_PUBLIC_SITE，或在 {0} 写 endpoints.publicSite.url' -f $configPath)
}

# DSH 桌面版每次启动端口都变：枚举进程的回环监听端口，逐个探测根路径，非 000 即它。
# 注意：必须走真实回环端口；经 28459 代理访问 /api/pair/status 会被 403。
function Get-DshLivePort {
    [CmdletBinding()]
    param([int]$TimeoutSec = 3)

    $candidates = @()
    $procIds = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
    if ($procIds.Count -gt 0) {
        # 一次快照再按进程过滤：逐个进程调 Get-NetTCPConnection 每次约 1.5s，DSH 有 7 个进程
        # 时就是 10s 级等待（-WhatIfMode 每隔几秒一采就会串成长龙）；整表快照只要 1.6s，语义相同。
        $candidates = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
                Where-Object { $procIds -contains $_.OwningProcess -and $_.LocalAddress -eq '127.0.0.1' } |
                Select-Object -ExpandProperty LocalPort)
    }
    foreach ($port in ($candidates | Sort-Object -Unique)) {
        $code = curl.exe -s -o NUL -w '%{http_code}' --max-time $TimeoutSec ('http://127.0.0.1:{0}/' -f $port) 2>$null
        if ($code -and "$code".Trim() -ne '000') { return [int]$port }
    }
    return 0
}

# 远控插件状态：onlineCount > 0 表示当前有远程设备正在看这个会话。
# 取不到返回 $null，由调用方决定降级策略（本仓一律降级 local，不外泄图片）。
function Get-DshPairStatus {
    [CmdletBinding()]
    param(
        [int]$Port = 0,
        [int]$TimeoutSec = 3
    )

    $livePort = if ($Port -gt 0) { $Port } else { Get-DshLivePort -TimeoutSec $TimeoutSec }
    if ($livePort -le 0) { return $null }

    $url = 'http://127.0.0.1:{0}/api/pair/status' -f $livePort
    $raw = & curl.exe -s -f --max-time $TimeoutSec $url 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($raw)) { return $null }

    try {
        $payload = ($raw | Out-String) | ConvertFrom-Json -ErrorAction Stop
    } catch {
        return $null
    }

    $online = -1
    if (-not [int]::TryParse([string]$payload.onlineCount, [ref]$online)) { return $null }

    return [pscustomobject]@{
        Port        = $livePort
        OnlineCount = $online
        Phase       = [string]$payload.phase
        Paired      = [bool]$payload.paired
        DeviceCount = [int]$payload.deviceCount
    }
}

# 远控插件配对设备表的绝对路径（唯一真源）。
# 插件源码 `src/index.ts` 的 defaultDevicesFile() = join(DSH_HOME, 'remote-web-ui-devices.json')，
# 即 `~/.dsh/remote-web-ui-devices.json`：它跟着 DSH_HOME 走，**不**在 profiles/<名>/ 下
# （实测 profiles\desktop\ 中没有任何 devices 文件，只有 DSH_HOME 根上这一份，设备在
#  profile 之间共享）。插件配置里的 `devicesFile` 可覆盖，本机实测未覆盖。
function Get-DshDeviceStorePath {
    [CmdletBinding()]
    param()

    $dshHomeDir = $env:DSH_HOME
    if ([string]::IsNullOrWhiteSpace($dshHomeDir)) { $dshHomeDir = Join-Path $env:USERPROFILE '.dsh' }
    return (Join-Path $dshHomeDir 'remote-web-ui-devices.json')
}

# 把秒数格式化成「4 分 2 秒」这种人读时长。
function Format-DshAge {
    [CmdletBinding()]
    param([object]$Seconds)

    $value = 0.0
    if ($null -ne $Seconds) {
        try { $value = [double]$Seconds } catch { $value = 0.0 }
    }
    if ($value -lt 0) { $value = 0 }
    if ($value -lt 60) { return ('{0} 秒' -f [math]::Round($value)) }
    if ($value -lt 3600) { return ('{0} 分 {1} 秒' -f [math]::Floor($value / 60), [math]::Round($value % 60)) }
    if ($value -lt 86400) { return ('{0} 小时 {1} 分' -f [math]::Floor($value / 3600), [math]::Round(($value % 3600) / 60)) }
    return ('{0} 天 {1} 小时' -f [math]::Floor($value / 86400), [math]::Round(($value % 86400) / 3600))
}

# 读远控插件的配对设备表，取「最近一次设备活动」。
# 设备表是 { <deviceId>: { createdAt, lastSeenAt, userAgent?, name? }, ... }（epoch 毫秒）。
# 返回值：@{ Available; Path; DeviceCount; Devices; LastActiveAt; AgeSeconds; Error }
#   Available=$false 表示读不到/解析不了/字段全缺，由 Resolve-ShowImageMode 回退第二判据。
# 只读：不写、不锁、不请求网络。
function Get-DshDeviceActivity {
    [CmdletBinding()]
    param(
        [string]$StorePath = '',
        [datetimeoffset]$Now = [datetimeoffset]::Now
    )

    if ([string]::IsNullOrWhiteSpace($StorePath)) { $StorePath = Get-DshDeviceStorePath }

    $activity = [pscustomobject]@{
        Available    = $false
        Path         = $StorePath
        DeviceCount  = 0
        Devices      = @()
        LastActiveAt = $null
        AgeSeconds   = $null
        Error        = $null
    }

    if (-not (Test-Path -LiteralPath $StorePath)) {
        $activity.Error = '文件不存在：' + $StorePath
        return $activity
    }

    # 插件用「临时文件 + 原子改名」落盘，读到一半的概率极低；仍给一次重试兜住瞬时占用
    $raw = $null
    $readError = $null
    for ($attempt = 1; $attempt -le 2; $attempt++) {
        try {
            $raw = Get-Content -LiteralPath $StorePath -Raw -ErrorAction Stop
            $readError = $null
            break
        } catch {
            $readError = $_.Exception.Message
            if ($attempt -lt 2) { Start-Sleep -Milliseconds 120 }
        }
    }
    if ($null -ne $readError) {
        $activity.Error = '读取失败：' + $readError
        return $activity
    }
    if ([string]::IsNullOrWhiteSpace($raw)) {
        $activity.Error = '文件为空：' + $StorePath
        return $activity
    }

    try {
        $payload = $raw | ConvertFrom-Json -ErrorAction Stop
    } catch {
        $activity.Error = 'JSON 解析失败：' + $_.Exception.Message
        return $activity
    }
    if ($null -eq $payload -or $payload -isnot [pscustomobject]) {
        $activity.Error = '内容不是设备对象（期望 { <deviceId>: {...} }）'
        return $activity
    }

    # 字段名以插件实现为准：lastSeenAt。其余候选名只是容错，防止插件改字段后判据整体失效。
    $timeFields = @('lastSeenAt', 'lastActiveAt', 'lastActive', 'lastSeen', 'lastUsedAt', 'updatedAt')

    $devices = [System.Collections.Generic.List[object]]::new()
    $latest = $null
    foreach ($property in $payload.PSObject.Properties) {
        $record = $property.Value
        if ($null -eq $record -or $record -isnot [pscustomobject]) { continue }

        $lastMs = $null
        $fieldUsed = $null
        foreach ($field in $timeFields) {
            $candidate = $record.PSObject.Properties[$field]
            if ($null -eq $candidate -or $null -eq $candidate.Value) { continue }
            $number = 0.0
            $text = [string]$candidate.Value
            if (-not [double]::TryParse($text, [ref]$number)) { continue }
            # 秒 / 毫秒自适应：epoch 秒约 1.79e9，毫秒约 1.79e12
            if ($number -lt 100000000000) { $number = $number * 1000 }
            $lastMs = [double]$number
            $fieldUsed = $field
            break
        }
        if ($null -eq $lastMs) { continue }

        $lastAt = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$lastMs)
        $devices.Add([pscustomobject]@{
                Id         = [string]$property.Name
                Field      = $fieldUsed
                CreatedAt  = $record.createdAt
                LastActive = $lastAt
                UserAgent  = [string]$record.userAgent
                Name       = [string]$record.name
            })
        if ($null -eq $latest -or $lastAt -gt $latest) { $latest = $lastAt }
    }

    $activity.Available = $true
    $activity.Devices = $devices.ToArray()
    $activity.DeviceCount = $devices.Count
    if ($null -ne $latest) {
        $age = ($Now - $latest).TotalSeconds
        if ($age -lt 0) { $age = 0 }
        $activity.LastActiveAt = $latest
        $activity.AgeSeconds = $age
    } else {
        # 文件可解析但一台设备都没取到 lastSeenAt：字段缺失，交给回退判据
        $activity.Available = $false
        $activity.Error = ('设备表里没有可用的活跃时间字段（期望 {0}）' -f ($timeFields -join '/'))
    }

    return $activity
}

# 判定该用哪种展示方式。纯函数：不探测、不联网，便于单独验证。
# 返回 @{ Mode = 'remote'|'local'; Source = 'explicit'|'device-table'|'onlineCount'|'none';
#        Criterion = <用的是哪条判据+具体值>; Reason = <人读依据>; WindowMinutes }
function Resolve-ShowImageMode {
    [CmdletBinding()]
    param(
        [ValidateSet('auto', 'remote', 'local')][string]$Mode = 'auto',
        [object]$Status,
        [string]$StatusError = '',
        [object]$DeviceActivity,
        # 只要「最近这么久内有过远程设备活动」就算 remote；0 表示只有此刻正在活动才算
        [double]$WindowMinutes = 10
    )

    $windowText = '{0:0.##}' -f $WindowMinutes

    # 显式模式：不看任何判据，行为与旧版一致
    switch ($Mode) {
        'remote' {
            return [pscustomobject]@{
                Mode = 'remote'; Source = 'explicit'
                Criterion = '显式 -Mode remote（不查询远控状态）'
                Reason = '显式 -Mode remote（不查询远控状态）'
                WindowMinutes = $WindowMinutes
            }
        }
        'local' {
            return [pscustomobject]@{
                Mode = 'local'; Source = 'explicit'
                Criterion = '显式 -Mode local（不查询远控状态）'
                Reason = '显式 -Mode local（不查询远控状态）'
                WindowMinutes = $WindowMinutes
            }
        }
    }

    # ── 判据一：设备表的「最近活动时间」────────────────────────────
    # 为什么要它：/api/pair/status 的 onlineCount 只算 lastSeenAt 落在 offlineAfterMs（默认 25s）
    # 内的设备，心跳一有空档就掉到 0，属于瞬时值。设备表给的是「最近一次活动」，量的是
    # 「最近有没有人看过」，天然能把抖动抹平。
    if ($null -ne $DeviceActivity -and $DeviceActivity.Available) {
        if ([int]$DeviceActivity.DeviceCount -le 0 -or $null -eq $DeviceActivity.LastActiveAt) {
            return [pscustomobject]@{
                Mode = 'local'; Source = 'device-table'
                Criterion = ('设备表（{0}）：0 台设备' -f $DeviceActivity.Path)
                Reason = '设备表里没有任何远程设备记录 → 从来没有远端看过，用本地路径'
                WindowMinutes = $WindowMinutes
            }
        }

        $age = if ($null -eq $DeviceActivity.AgeSeconds) { 0.0 } else { [double]$DeviceActivity.AgeSeconds }
        $ageText = Format-DshAge $age
        $lastText = $DeviceActivity.LastActiveAt.ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss')
        $criterion = ('设备表（{0}）{1} 台设备，最近活动 {2}（{3}前），窗口 {4} 分钟' -f `
                $DeviceActivity.Path, $DeviceActivity.DeviceCount, $lastText, $ageText, $windowText)

        if ($age -le ($WindowMinutes * 60)) {
            return [pscustomobject]@{
                Mode = 'remote'; Source = 'device-table'
                Criterion = $criterion
                Reason = ('设备表最近活动 {0}前 ≤ 窗口 {1} 分钟 → 有远程设备在用，走公网直链' -f $ageText, $windowText)
                WindowMinutes = $WindowMinutes
            }
        }

        return [pscustomobject]@{
            Mode = 'local'; Source = 'device-table'
            Criterion = $criterion
            Reason = ('设备表最近活动 {0}前 > 窗口 {1} 分钟 → 窗口内没有远程设备活动，用本地路径' -f $ageText, $windowText)
            WindowMinutes = $WindowMinutes
        }
    }

    # ── 判据二（回退）：瞬时 onlineCount，行为与旧版逐字一致 ─────────
    $deviceWhy = if ($null -eq $DeviceActivity) {
        '设备表未读取'
    } elseif (-not [string]::IsNullOrWhiteSpace($DeviceActivity.Error)) {
        '设备表不可用（' + $DeviceActivity.Error + '）'
    } else {
        '设备表不可用'
    }

    if ($null -eq $Status) {
        $why = if ([string]::IsNullOrWhiteSpace($StatusError)) { '原因未知' } else { $StatusError }
        return [pscustomobject]@{
            Mode = 'local'; Source = 'none'
            Criterion = ('无判据可用：{0}；远控状态：{1}' -f $deviceWhy, $why)
            Reason = ('{0}，远控状态也不可用（{1}）→ 降级 local，不外泄图片' -f $deviceWhy, $why)
            WindowMinutes = $WindowMinutes
        }
    }

    $statusText = ('127.0.0.1:{0}/api/pair/status onlineCount={1}' -f $Status.Port, $Status.OnlineCount)

    if ($Status.OnlineCount -gt 0) {
        return [pscustomobject]@{
            Mode = 'remote'; Source = 'onlineCount'
            Criterion = ('{0}；{1}' -f $deviceWhy, $statusText)
            Reason = ('{0}，回退 onlineCount={1} > 0 → 有远程观看者，走公网直链' -f $deviceWhy, $Status.OnlineCount)
            WindowMinutes = $WindowMinutes
        }
    }

    return [pscustomobject]@{
        Mode = 'local'; Source = 'onlineCount'
        Criterion = ('{0}；{1}' -f $deviceWhy, $statusText)
        Reason = ('{0}，回退 onlineCount={1} = 0 → 无远程观看者，用本地路径' -f $deviceWhy, $Status.OnlineCount)
        WindowMinutes = $WindowMinutes
    }
}

# 校验单个图片文件：存在、非目录、扩展名在白名单。返回 @{ Ok; FullName; Name; Error }
function Resolve-ImageFile {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Path)

    $config = Get-ImageShareConfig
    try {
        $file = Get-Item -LiteralPath $Path -ErrorAction Stop
    } catch {
        return [pscustomobject]@{ Ok = $false; FullName = $null; Name = $null; Error = "跳过（不存在）：$Path" }
    }

    if ($file.PSIsContainer) {
        return [pscustomobject]@{ Ok = $false; FullName = $null; Name = $null; Error = "跳过（是目录）：$($file.FullName)" }
    }

    if ($config.AllowedExtensions -notcontains $file.Extension.ToLowerInvariant()) {
        return [pscustomobject]@{ Ok = $false; FullName = $null; Name = $null; Error = "跳过（扩展名不支持）：$($file.FullName)" }
    }

    return [pscustomobject]@{ Ok = $true; FullName = $file.FullName; Name = $file.Name; Error = $null }
}

function Get-ImageFileHashOrEmpty {
    param([string]$LiteralPath)
    try { return (Get-FileHash -LiteralPath $LiteralPath -Algorithm SHA256).Hash } catch { return $null }
}

function Get-ImagePublicName {
    param([string]$Name)
    # EscapeDataString 会保留 ( )，但 Markdown 链接里的右括号会提前截断 URL，补编码
    $encoded = [uri]::EscapeDataString($Name)
    $encoded = $encoded -replace '\(', '%28' -replace '\)', '%29'
    return $encoded
}

# 把图片复制到公网直链目录，返回每条的 @{ Source; Markdown; Error }（顺序与入参一致）。
# 规则：文件名保持原 basename；同名不同内容依次加 -2/-3，绝不覆盖；同内容则复用已有链接。
# -BaseUrl 留空时走 Get-PublicSiteBaseUrl（环境变量 → 本机配置 → 报错），不内置域名默认值。
function Publish-ImageToShare {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string[]]$Path,
        [string]$BaseUrl = ''
    )

    $config = Get-ImageShareConfig
    $shareDir = $config.ShareDir
    if (-not (Test-Path -LiteralPath $shareDir)) {
        New-Item -ItemType Directory -Path $shareDir -Force | Out-Null
    }

    $allowedExtensions = $config.AllowedExtensions
    $baseUrlNormalized = (Get-PublicSiteBaseUrl -Override $BaseUrl).TrimEnd('/')
    $results = [System.Collections.Generic.List[object]]::new()

    foreach ($item in $Path) {
        try {
            $file = Get-Item -LiteralPath $item -ErrorAction Stop
        } catch {
            $results.Add([pscustomobject]@{ Source = $item; Markdown = $null; Error = "跳过（不存在）：$item" })
            continue
        }

        if ($file.PSIsContainer) {
            $results.Add([pscustomobject]@{ Source = $item; Markdown = $null; Error = "跳过（是目录）：$($file.FullName)" })
            continue
        }

        $extension = $file.Extension.ToLowerInvariant()
        if ($allowedExtensions -notcontains $extension) {
            $results.Add([pscustomobject]@{ Source = $item; Markdown = $null; Error = "跳过（扩展名不支持）：$($file.FullName)" })
            continue
        }

        $sourceHash = Get-ImageFileHashOrEmpty $file.FullName
        $stem = [System.IO.Path]::GetFileNameWithoutExtension($file.Name)
        $suffix = 0
        $target = $null
        $needCopy = $true

        while ($true) {
            $candidateName = if ($suffix -eq 0) { $file.Name } else { "$stem-$suffix$extension" }
            $candidate = Join-Path $shareDir $candidateName
            if (-not (Test-Path -LiteralPath $candidate)) {
                $target = $candidate
                $needCopy = $true
                break
            }
            # 同名同内容：复用已有文件，不重复拷贝也不改链接
            if ($sourceHash -and (Get-ImageFileHashOrEmpty $candidate) -eq $sourceHash) {
                $target = $candidate
                $needCopy = $false
                break
            }
            # 第一次撞名给 -2（第二份），之后 -3、-4…
            $suffix = if ($suffix -eq 0) { 2 } else { $suffix + 1 }
        }

        $targetName = [System.IO.Path]::GetFileName($target)
        if ($needCopy) {
            try {
                Copy-Item -LiteralPath $file.FullName -Destination $target -ErrorAction Stop
            } catch {
                $results.Add([pscustomobject]@{ Source = $item; Markdown = $null; Error = "复制失败：$($file.FullName) -> $target ：$($_.Exception.Message)" })
                continue
            }
        }

        $alt = $targetName -replace '[\[\]]', '_'
        $markdown = '![{0}]({1}/img/{2})' -f $alt, $baseUrlNormalized, (Get-ImagePublicName $targetName)
        $results.Add([pscustomobject]@{ Source = $item; Markdown = $markdown; Error = $null })
    }

    return $results.ToArray()
}
