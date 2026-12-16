<#
.SYNOPSIS
    DSH 重启后自检远控链路：插件路由、局域网入口、配对页、隧道。

.DESCRIPTION
    由修复脚本或人工在重启后调用（脱离进程运行，不占会话）。检查顺序：

    1. 等 DSH 进程起来（最多 180 秒）
    2. 探测当前 Web 端口（DSH 每次启动都换端口）
    3. 通过入口代理用「可信 authority」请求 /pair-app —— 插件在则是 200，不在则 404
    4. 查局域网入口是否监听（lanBind 生效时插件会在 LAN IP 上开同端口监听）
    5. 插件路由缺席时自动跑一遍修复，并提示需要再重启一次

    结果写到 ~/.dsh/logs/dsh-remote-verify.log。

.EXAMPLE
    pwsh -NoProfile -File dsh-remote-verify.ps1
#>
[CmdletBinding()]
param([int]$WaitSeconds = 180)

$ErrorActionPreference = 'Continue'
$logPath = Join-Path $env:USERPROFILE '.dsh\logs\dsh-remote-verify.log'
$repairScript = Join-Path $env:USERPROFILE '.agents\tools\ops\dsh-remote-repair.ps1'
$logDir = Split-Path -Parent $logPath
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

function Write-VerifyLog {
    param([string]$Message)
    $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Add-Content -LiteralPath $logPath -Value $line -Encoding utf8
    Write-Output $line
}

function Get-ConfiguredLanIp {
    # 局域网地址不写死：个人设备 IP 只来自环境变量或本机配置（host.lan）。
    if ($env:AGENT_LAN_IP) { return $env:AGENT_LAN_IP.Trim() }
    $cli = Join-Path $PSScriptRoot '..\lib\tool-paths.mjs'
    if (-not (Test-Path -LiteralPath $cli)) { return $null }
    try {
        $out = & node $cli get host.lan 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) { return (@($out) | Select-Object -First 1).ToString().Trim() }
    } catch { }
    return $null
}

function Get-DshWebPort {
    $candidates = @()
    foreach ($procId in (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)) {
        $candidates += Get-NetTCPConnection -State Listen -OwningProcess $procId -ErrorAction SilentlyContinue |
            Where-Object { $_.LocalAddress -eq '127.0.0.1' } | Select-Object -ExpandProperty LocalPort
    }
    foreach ($port in ($candidates | Sort-Object -Unique)) {
        $ok = curl.exe -s -o NUL -w '%{http_code}' --max-time 3 "http://127.0.0.1:$port/" 2>$null
        if ($ok -and $ok -ne '000') { return $port }
    }
    return 0
}

function Test-HttpCode {
    param([string]$Url, [int]$TimeoutSec = 6)
    $code = curl.exe -s -o NUL -w '%{http_code}' --max-time $TimeoutSec $Url 2>$null
    if (-not $code) { return '000' }
    return "$code".Trim()
}

Write-VerifyLog '=== 重启后自检开始 ==='

# 1) 等进程
$deadline = (Get-Date).AddSeconds($WaitSeconds)
$port = 0
while ((Get-Date) -lt $deadline) {
    if (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue) {
        $port = Get-DshWebPort
        if ($port -gt 0) { break }
    }
    Start-Sleep -Seconds 5
}
if ($port -le 0) {
    Write-VerifyLog '结果: FAILED —— DSH 未在限定时间内提供 Web 服务'
    return
}
Write-VerifyLog ("DSH Web 端口: {0}" -f $port)

# 2) 入口代理是否跟上了新端口（守护负责，允许 30 秒）
$proxyOk = $false
for ($i = 0; $i -lt 6; $i++) {
    $proxy = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like '*vpn-lan-forward.mjs*' } | Select-Object -First 1
    if ($proxy -and $proxy.CommandLine -match ("\s" + $port + '\s*$')) { $proxyOk = $true; break }
    Start-Sleep -Seconds 5
}
Write-VerifyLog ("入口代理指向当前端口: " + $(if ($proxyOk) { '是' } else { '否（守护尚未跟上）' }))

# 3) 插件路由（用 trustedHosts 里的 authority 打代理）
# 局域网地址不写死：个人设备 IP 只来自本机配置/环境变量（host.lan / AGENT_LAN_IP），
# 拿不到就跳过经局域网地址的检查，不影响本机回环链路的结论。
$trustedHost = Get-ConfiguredLanIp
$pairPage = Test-HttpCode "http://127.0.0.1:28459/pair-app" 
$pairPageViaHost = if ($trustedHost) { Test-HttpCode "http://$trustedHost`:28459/pair-app" } else { 'skip' }
$lanPair = $null
Write-VerifyLog ("/pair-app 直连代理: HTTP {0}   经局域网地址: HTTP {1}" -f $pairPage, $pairPageViaHost)

# 4) 局域网入口（lanBind 生效时插件在 LAN IP 与 Web 同端口监听）
if ($trustedHost) {
    $lanListeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -eq $trustedHost -and $_.LocalPort -eq $port })
    Write-VerifyLog ("局域网入口 {0}:{1} 监听: {2}" -f $trustedHost, $port, $(if ($lanListeners.Count -gt 0) { '是' } else { '否' }))
    $lanPair = Test-HttpCode "http://$trustedHost`:$port/pair-app"
    Write-VerifyLog ("局域网配对页: HTTP {0}" -f $lanPair)
} else {
    Write-VerifyLog '局域网地址未配置（host.lan / AGENT_LAN_IP），跳过局域网入口检查'
}

# 5) 结论与补救
if ($pairPage -eq '404' -or $pairPageViaHost -eq '404') {
    Write-VerifyLog '插件路由缺席（404）——执行修复'
    if (Test-Path -LiteralPath $repairScript) {
        $out = & pwsh.exe -NoProfile -ExecutionPolicy Bypass -File $repairScript 2>&1 | Out-String
        Write-VerifyLog ('修复输出: ' + ($out.Trim() -split "`r?`n" | Select-Object -Last 2) -join ' | ')
        Write-VerifyLog '结果: NEED_RESTART —— 修复后需要再重启一次 DSH 才能加载插件'
    } else {
        Write-VerifyLog "结果: FAILED —— 找不到修复脚本 $repairScript"
    }
} elseif ($pairPageViaHost -eq '200' -or $lanPair -eq '200' -or (-not $trustedHost -and $pairPage -eq '200')) {
    Write-VerifyLog ('结果: OK —— 插件已加载，配对入口可用' + $(if (-not $trustedHost) { '（局域网检查已跳过）' } else { '' }))
} else {
    Write-VerifyLog ("结果: UNEXPECTED —— /pair-app 返回 {0}/{1}" -f $pairPage, $pairPageViaHost)
}
