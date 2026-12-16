<#
.SYNOPSIS
    修复「远控插件被 DSH 更新/市场操作清掉」的配置漂移（幂等，可反复执行）。

.DESCRIPTION
    2026-11-13 的真实故障：DSH 更新后 profile 的 package.json 被换成默认依赖集，
    `@linxin666/dsh-remote-web-ui` 从 dependencies 和 bundles 里同时消失，但
    cordis.patch.yml 里的配置块还在——表现就是「插件看着还在、配对接口 404」。

    本脚本每次检查三处，缺什么补什么（不重装已经完整的部分）：

    1. `node_modules/@linxin666/dsh-remote-web-ui` 是否存在（不在就用 pnpm 11 装）
    2. `dependencies` 里是否有声明
    3. `dsh.profile.bundles` 里是否有条目（缺这条插件根本不会被加载）

    修完给出 `REPAIRED` / `OK` 结论；带 -RestartIfRepaired 时会触发一次安全重启，
    并用按天的标记文件防止反复重启。

.PARAMETER RestartIfRepaired
    修好配置后触发一次 DSH 安全重启（每个自然日最多一次）。

.EXAMPLE
    pwsh -NoProfile -File dsh-remote-repair.ps1
#>
[CmdletBinding()]
param([switch]$RestartIfRepaired)

$ErrorActionPreference = 'Stop'
$prof = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'
$pkgPath = Join-Path $prof 'package.json'
$pkgName = '@linxin666/dsh-remote-web-ui'
$wantVersion = '0.4.18'
$pkgDir = Join-Path $prof "node_modules\$pkgName"
$logPath = Join-Path $env:USERPROFILE '.dsh\logs\dsh-remote-repair.log'

$logDir = Split-Path -Parent $logPath
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

# 共享的 pwsh 路径解析：不在各脚本里再写一遍，避免同一问题多处给出不同答案。
. (Join-Path $PSScriptRoot 'lib\resolve-pwsh.ps1')

function Write-RepairLog {
    param([string]$Message)
    $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Add-Content -LiteralPath $logPath -Value $line -Encoding utf8
    Write-Output $line
}

if (-not (Test-Path -LiteralPath $pkgPath)) {
    Write-RepairLog "严重：找不到 $pkgPath"
    return
}

$repaired = $false
$notes = @()

# 1) 包体
if (-not (Test-Path -LiteralPath (Join-Path $pkgDir 'package.json'))) {
    Write-RepairLog "包体缺失，开始安装 $pkgName@$wantVersion"
    Push-Location $prof
    try {
        $out = npx -y pnpm@11.28.5 add "$pkgName@$wantVersion" 2>&1 | Out-String
        if (Test-Path -LiteralPath (Join-Path $pkgDir 'package.json')) {
            $notes += 'package reinstalled'
            $repaired = $true
        } else {
            Write-RepairLog ('安装失败：' + ($out.Trim() -split "`r?`n" | Select-Object -Last 3) -join ' ')
        }
    } finally { Pop-Location }
}

# 2)+3) 声明与 bundle 条目（用 node 改 JSON，避免手写 JSON 出错）
$script = @'
const fs = require('fs');
const p = process.argv[2], name = process.argv[3], version = process.argv[4];
const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
let changed = [];
pkg.dependencies = pkg.dependencies || {};
if (!pkg.dependencies[name]) { pkg.dependencies[name] = version; changed.push('dependencies'); }
pkg.dsh = pkg.dsh || {}; pkg.dsh.profile = pkg.dsh.profile || {};
const bundles = pkg.dsh.profile.bundles || [];
if (!bundles.includes(name)) { bundles.push(name); changed.push('bundles'); }
pkg.dsh.profile.bundles = bundles;
if (changed.length > 0) fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
console.log(changed.length ? 'CHANGED:' + changed.join(',') : 'NOCHANGE');
'@
$tmp = Join-Path $env:TEMP 'dsh-remote-repair-json.cjs'
Set-Content -LiteralPath $tmp -Value $script -Encoding utf8
$jsonResult = (node $tmp $pkgPath $pkgName $wantVersion 2>&1 | Out-String).Trim()
if ($jsonResult -like 'CHANGED:*') {
    $notes += $jsonResult.Substring(8)
    $repaired = $true
} elseif ($jsonResult -ne 'NOCHANGE') {
    Write-RepairLog "配置修复异常：$jsonResult"
}

if ($repaired) {
    Write-RepairLog ("REPAIRED  " + ($notes -join ', ') + "  —— 需要重启 DSH 才生效")
} else {
    Write-RepairLog 'OK  插件包体、依赖声明、bundle 条目均完整'
}

if ($repaired -and $RestartIfRepaired) {
    $marker = Join-Path $env:TEMP ('dsh-remote-restart-' + (Get-Date -Format 'yyyyMMdd') + '.marker')
    if (Test-Path -LiteralPath $marker) {
        Write-RepairLog '今天已经自动重启过一次，跳过（避免重启循环）'
    } else {
        Set-Content -LiteralPath $marker -Value (Get-Date).ToString('o') -Encoding utf8
        $restartScript = Join-Path $env:USERPROFILE '.agents\skills\dsh-platform\scripts\restart-dsh.ps1'
        if (Test-Path -LiteralPath $restartScript) {
            Write-RepairLog '触发安全重启（WMI 脱离启动）'
            # pwsh 路径统一由共享库解析：原先这里写死了 Store 版带版本号的路径并当首选，
            # 而本仓库 install-openssh-server.ps1 的结论是 Store 版在服务子进程里不可靠。
            $pwshPath = Resolve-PwshPath
            $cmd = '""' + $pwshPath + '" -NoProfile -WindowStyle Hidden -File "' + $restartScript + '""'
            $null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
        } else {
            Write-RepairLog "找不到重启脚本：$restartScript"
        }
    }
}
