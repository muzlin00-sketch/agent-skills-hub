<#
.SYNOPSIS
    生成一条「手机能直接打开」的配对链接（可选同时出二维码 PNG）。

.DESCRIPTION
    插件的配对链接由 /api/pair/issue 生成，但它的 authority 取的是插件自己绑定的
    局域网地址——本机第一个候选是 WireGuard 网卡 <VPN 隧道地址>，手机连不上，而且插件
    没有指定网卡的配置项。

    本脚本的做法：向回环接口要一个配对令牌，再把链接的 authority 换成默认路由网卡的
    真实局域网地址 + 守护维护的入口端口（默认 28460）。令牌本身与 authority 无关，
    实测同一令牌在 <VPN 隧道地址> 与 <本机局域网地址> 上都能换到配对授权。这两个地址
    都是占位符：局域网地址取本机配置 `host.lan`（`AGENT_LAN_IP` 同效），VPN 隧道地址用
    `Get-NetIPAddress -InterfaceAlias 'wg-UID-VPN-*'` 现查；共享文档与脚本不写死具体值。

.PARAMETER EdgePort
    局域网入口端口，默认 28460（与 lan-relay-supervisor.ps1 一致）。

.PARAMETER QrPath
    指定则把链接渲染成二维码 PNG 写到该路径。

.EXAMPLE
    pwsh -NoProfile -File dsh-lan-pair.ps1 -QrPath "$env:TEMP\pair.png"
#>
[CmdletBinding()]
param(
    [int]$EdgePort = 28460,
    [string]$QrPath
)

$ErrorActionPreference = 'Stop'

function Get-DshLivePort {
    $candidates = @()
    foreach ($procId in (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)) {
        $candidates += Get-NetTCPConnection -State Listen -OwningProcess $procId -ErrorAction SilentlyContinue |
            Where-Object { $_.LocalAddress -eq '127.0.0.1' } | Select-Object -ExpandProperty LocalPort
    }
    foreach ($port in ($candidates | Sort-Object -Unique)) {
        $code = curl.exe -s -o NUL -w '%{http_code}' --max-time 3 "http://127.0.0.1:$port/" 2>$null
        if ($code -and "$code".Trim() -ne '000') { return [int]$port }
    }
    return 0
}

function Get-LanAddress {
    $route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
        Sort-Object RouteMetric | Select-Object -First 1
    if (-not $route) { return $null }
    $ip = Get-NetIPAddress -InterfaceIndex $route.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notlike '169.254.*' -and $_.IPAddress -ne '127.0.0.1' } |
        Select-Object -First 1
    if ($ip) { return $ip.IPAddress }
    return $null
}

$dshPort = Get-DshLivePort
if ($dshPort -le 0) { Write-Output 'FAILED: 探测不到 DSH 的 Web 端口'; exit 1 }

$lanIp = Get-LanAddress
if (-not $lanIp) { Write-Output 'FAILED: 找不到默认路由网卡的局域网地址'; exit 1 }

# 入口代理没在跑就先拉起来（正常情况下守护会保持它）
$edge = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like '*vpn-lan-forward.mjs*' -and $_.CommandLine -like "*$EdgePort*" } |
    Select-Object -First 1
if (-not $edge) {
    $proxyScript = Join-Path $env:USERPROFILE '.dsh\tools\vpn-lan-forward.mjs'
    $null = Start-Process -FilePath 'node' -ArgumentList @($proxyScript, $lanIp, "$EdgePort", "$dshPort") `
        -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $env:TEMP 'lan-edge-pair.out') `
        -RedirectStandardError (Join-Path $env:TEMP 'lan-edge-pair.err')
    Start-Sleep -Seconds 3
}

$issued = curl.exe -s -X POST -H 'Content-Type: application/json' -d '{}' --max-time 8 "http://127.0.0.1:$dshPort/api/pair/issue" 2>$null
$token = ([regex]::Match("$issued", '"token":"([a-f0-9]+)"')).Groups[1].Value
if (-not $token) { Write-Output ('FAILED: 配对令牌申请失败：' + "$issued"); exit 1 }

$url = "http://{0}:{1}/pair-accept?pair={2}" -f $lanIp, $EdgePort, $token
$expires = ([regex]::Match("$issued", '"expiresAt":(\d+)')).Groups[1].Value

Write-Output ('URL: ' + $url)
if ($expires) {
    $exp = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$expires).ToLocalTime()
    Write-Output ('EXPIRES: ' + $exp.ToString('yyyy-MM-dd HH:mm:ss'))
}

if ($QrPath) {
    $qr = npx -y qrcode -o $QrPath -w 512 "$url" 2>&1 | Out-String
    if (Test-Path -LiteralPath $QrPath) {
        Write-Output ('QR: ' + $QrPath)
    } else {
        Write-Output ('QR_FAILED: ' + ($qr.Trim() -split "`r?`n" | Select-Object -Last 2) -join ' ')
    }
}
