<#
.SYNOPSIS
    给用户看图：按「最近有没有远程设备活动」自动选公网直链或本地路径，输出 Markdown。

.DESCRIPTION
    同一个命令覆盖两种看图场景，不用人/agent 每次选：

    - 有远程观看者（手机 / 外网经公网入口根地址访问）→ remote 分支：
      复用 share-image.ps1 的直链发布（复制到 ~/.dsh/share/img + 输出 /img/<名>）。
      原因：远程访问走 /remote 配对通道，`/api/file` 要 harness 鉴权，远程拿到 403 → 破图。
    - 桌面本地 → local 分支：直接输出本机绝对路径，桌面端能原生渲染，且不把图暴露到公网。

    判据一（首选）：远控插件的配对设备表 `~/.dsh/remote-web-ui-devices.json` 里每台设备的
    `lastSeenAt`。任一台在最近 `-WindowMinutes` 分钟（默认 10）内活动过 → remote。
    为什么不看瞬时 `onlineCount`：它只把 lastSeenAt 落在 offlineAfterMs（插件默认 25 秒）内的
    设备算「在线」，手机心跳一有空档就会 1 → 0 → 1 抖动，脚本恰好落在 0 的那几秒就会输出本地
    路径，手机上就是破图。设备表判的是「最近一段时间有没有人看过」，抖动被宽限窗口吸收。

    判据二（回退）：设备表读不到 / 字段缺失时，沿用旧逻辑看 `/api/pair/status` 的
    `onlineCount`（当前在线远控设备数）。必须用 DSH 真实回环端口调用（端口每次启动都变，
    经 28459 代理会被 403），见 tools/lib/dsh-image.ps1 的 Get-DshLivePort。
    两级都拿不到时**降级 local** 并在 stderr 打一行警告：保守，宁可不显示也不外泄。

    标准输出只有 Markdown 行（顺序与入参一致），错误与降级警告走 stderr；任一文件失败 exit 1。

.PARAMETER Path
    一个或多个图片路径；扩展名限 .png/.jpg/.jpeg/.webp/.gif/.svg。支持位置参数与管道
    （管道需在 PowerShell 内调用，如 `'C:\tmp\a.png' | & show-image.ps1`；`pwsh -File` 外面
    的管道进的是 stdin，不参与参数绑定）。除 -WhatIfMode 外必填。
    `-Path a.png b.png`、`a.png b.png` 两种多文件写法都收（后者是位置参数），顺序即输出顺序。

.PARAMETER Mode
    auto（默认，按「最近有没有远程设备活动」判定）| remote（强制直链）| local（强制本地路径）。

.PARAMETER WindowMinutes
    仅 auto 生效：设备表里任一台设备在最近这么多分钟内活动过就判 remote，默认 10。
    调大 = 更保守地留在 remote（宁可用公网直链也不掉本地）；0 = 只有此刻正在活动才算。

.PARAMETER BaseUrl
    公网站点根地址。留空（默认）时按「环境变量 DSH_PUBLIC_SITE → 本机配置 endpoints.publicSite.url
    → 报错退出」解析；脚本不内置域名默认值。仅 remote 分支需要，local 分支完全不读。

.PARAMETER WhatIfMode
    只打印判定结果与依据（用的是哪条判据、依据的具体值），不校验文件、不产出链接、不复制图片。

.EXAMPLE
    pwsh -NoProfile -File show-image.ps1 -Path 'C:\tmp\shot.png'

.EXAMPLE
    pwsh -NoProfile -File show-image.ps1 -WhatIfMode

.EXAMPLE
    'C:\tmp\a.png' | & "$env:USERPROFILE\.agents\tools\ops\show-image.ps1" -Mode local
#>
[CmdletBinding()]
param(
    # 不用 Mandatory：-WhatIfMode 只排障时不需要图片路径；有路径时在 end 里统一校验
    [Parameter(Position = 0, ValueFromPipeline = $true)]
    [string[]]$Path,
    # 收 -Path 之后的裸位置参数（PowerShell 不会把多出来的位置参数回填给已按名绑定的 -Path），
    # 这样 `-Path a.png b.png` 与 `a.png b.png` 都能一次传多个文件
    [Parameter(Position = 1, ValueFromRemainingArguments = $true)]
    [string[]]$Rest,
    [ValidateSet('auto', 'remote', 'local')]
    [string]$Mode = 'auto',
    # auto 判据窗口：设备表里最近这么多分钟内有活动就判 remote
    [ValidateRange(0, 1000000)]
    [double]$WindowMinutes = 10,
    [string]$BaseUrl = '',
    [switch]$WhatIfMode
)

begin {
    $ErrorActionPreference = 'Stop'
    . (Join-Path $PSScriptRoot '..\lib\dsh-image.ps1')
    $pending = [System.Collections.Generic.List[string]]::new()
    $restMerged = $false
}

process {
    if ($null -ne $Path) {
        foreach ($item in $Path) {
            if (-not [string]::IsNullOrWhiteSpace($item)) { $pending.Add($item) }
        }
    }
    # 裸位置参数（Position 1）在 Path 之后，只在第一轮合并一次；管道输入后续逐条追加
    if (-not $restMerged) {
        $restMerged = $true
        if ($Rest) {
            foreach ($extra in $Rest) {
                if (-not [string]::IsNullOrWhiteSpace($extra)) { $pending.Add($extra) }
            }
        }
    }
}

end {
    # ── 判定展示模式（显式 -Mode 不查询任何东西） ────────────────────────
    $activity = $null
    $status = $null
    $statusError = ''
    if ($Mode -eq 'auto') {
        # 判据一：设备表（本地 JSON，只读）
        try {
            $activity = Get-DshDeviceActivity
        } catch {
            $activity = [pscustomobject]@{
                Available = $false; Path = (Get-DshDeviceStorePath); DeviceCount = 0; Devices = @()
                LastActiveAt = $null; AgeSeconds = $null
                Error = '读取异常：' + $_.Exception.Message
            }
        }

        # 判据二只在需要回退时才上网取；-WhatIfMode 总是取，便于一次看全两条判据的值
        if (-not $activity.Available -or $WhatIfMode) {
            $port = 0
            try {
                $port = Get-DshLivePort
            } catch {
                $statusError = 'DSH 端口探测异常：' + $_.Exception.Message
            }

            if ($port -le 0) {
                if ([string]::IsNullOrWhiteSpace($statusError)) {
                    $statusError = '未定位到 DSH 回环端口（DSH 未运行或端口探测超时）'
                }
            } else {
                try {
                    $status = Get-DshPairStatus -Port $port
                } catch {
                    $statusError = ('127.0.0.1:{0} 的 /api/pair/status 调用异常：{1}' -f $port, $_.Exception.Message)
                }
                if ($null -eq $status -and [string]::IsNullOrWhiteSpace($statusError)) {
                    $statusError = ('127.0.0.1:{0} 的 /api/pair/status 不可用（HTTP 非 2xx 或响应非 JSON）' -f $port)
                }
            }
        }
    }

    $decision = Resolve-ShowImageMode -Mode $Mode -Status $status -StatusError $statusError `
        -DeviceActivity $activity -WindowMinutes $WindowMinutes

    if ($WhatIfMode) {
        Write-Output ('模式：{0}' -f $decision.Mode)
        Write-Output ('依据：{0}' -f $decision.Reason)
        Write-Output ('判据：{0}' -f $(switch ($decision.Source) {
                    'explicit' { '显式参数（未查询判据）' }
                    'device-table' { '设备表最近活动时间' }
                    'onlineCount' { '回退 onlineCount（设备表不可用）' }
                    default { '无可用判据' }
                }))
        if ($null -ne $activity -and $Mode -eq 'auto') {
            if ($activity.Available) {
                $lastText = if ($null -ne $activity.LastActiveAt) {
                    $activity.LastActiveAt.ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss')
                } else {
                    '无设备活动'
                }
                # 字段名取自实际读到的记录，不写死
                $fieldText = if ($activity.Devices.Count -gt 0) { $activity.Devices[0].Field } else { 'lastSeenAt' }
                Write-Output ('设备表：{0}（设备数={1} 最近活动={2} 即 {3}前 字段={4}）' -f `
                        $activity.Path, $activity.DeviceCount, $lastText, (Format-DshAge $activity.AgeSeconds), $fieldText)
            } else {
                Write-Output ('设备表：不可用（{0}）：{1}' -f $activity.Path, $activity.Error)
            }
            Write-Output ('窗口：{0} 分钟（-WindowMinutes）' -f ('{0:0.##}' -f $WindowMinutes))
        }
        if ($null -ne $status) {
            Write-Output ('远控状态：onlineCount={0} phase={1} paired={2} deviceCount={3} port={4}' -f `
                    $status.OnlineCount, $status.Phase, $status.Paired, $status.DeviceCount, $status.Port)
        }
        exit 0
    }

    if ($pending.Count -eq 0) {
        [Console]::Error.WriteLine('没有输入任何图片路径（-Path 为空）。')
        exit 1
    }

    # 两级判据都拿不到才警告（设备表可用但判断是 local 是确信的结论，不该刷警告）
    if ($Mode -eq 'auto' -and $decision.Source -eq 'none') {
        [Console]::Error.WriteLine('警告：' + $decision.Reason)
    }

    $failed = $false

    if ($decision.Mode -eq 'local') {
        # 本地分支绝不触碰 share 目录：不复制、不外泄，只报本机绝对路径
        foreach ($item in $pending) {
            $file = Resolve-ImageFile -Path $item
            if (-not $file.Ok) {
                [Console]::Error.WriteLine($file.Error)
                $failed = $true
                continue
            }
            $alt = $file.Name -replace '[\[\]]', '_'
            Write-Output ('![{0}]({1})' -f $alt, $file.FullName)
        }
    } else {
        # 远程分支：复用 share-image.ps1 的实现（直链发布 + 去重 + 撞名加后缀）
        $validFiles = [System.Collections.Generic.List[string]]::new()
        foreach ($item in $pending) {
            $file = Resolve-ImageFile -Path $item
            if (-not $file.Ok) {
                [Console]::Error.WriteLine($file.Error)
                $failed = $true
                continue
            }
            $validFiles.Add($file.FullName)
        }

        if ($validFiles.Count -gt 0) {
            try {
                $siteBaseUrl = Get-PublicSiteBaseUrl -Override $BaseUrl
            } catch {
                [Console]::Error.WriteLine('错误：' + $_.Exception.Message)
                exit 1
            }
            foreach ($result in (Publish-ImageToShare -Path $validFiles.ToArray() -BaseUrl $siteBaseUrl)) {
                if ($result.Error) {
                    [Console]::Error.WriteLine($result.Error)
                    $failed = $true
                    continue
                }
                Write-Output $result.Markdown
            }
        }
    }

    if ($failed) { exit 1 }
}
