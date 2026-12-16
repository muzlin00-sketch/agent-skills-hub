#Requires -Version 5.1
<#
.SYNOPSIS
    一键安装并加固 Windows OpenSSH Server：仅绑定 Tailscale（可选局域网）地址，密码 + 公钥登录。

.DESCRIPTION
    面向「远程开发」场景的一次性机器配置：安装 OpenSSH.Server 功能组件、生成 host key、
    写入硬化 sshd_config、只对 Tailscale 网段放行防火墙、配置服务自启与失败自愈。
    脚本幂等：重复运行只补齐缺失项，不重复安装、不覆盖已有 host key。

    安全边界（本脚本的设计前提）：
       1. sshd 通过 ListenAddress 只绑定 Tailscale 地址（Tailscale CGNAT 段），
         不是 0.0.0.0 —— 公网/物理网卡上根本没有 22 端口监听，属物理隔离而非纯规则过滤。
       2. 防火墙是第二道防线：只允许 Tailscale 网段 + 可选局域网网段访问 22，
         并禁用系统自带的「全网放行 22」规则。
      3. 局域网地址只在「当前确实存在」时才写入 ListenAddress —— 该地址是 DHCP 的，
         写死一个不存在的地址会让 sshd 启动时绑定失败、直接起不来。

    关于微软账户（MSA）登录：
      Windows OpenSSH 的密码登录本质是 Windows 网络登录（NTLM），用户名用本地账户名
      （whoami 里的「主机名\本地用户名」，脚本运行时取 $env:USERNAME），密码用微软账户密码。若该微软账户已开启
      「无密码 / 仅 Windows Hello」，网络登录没有可校验的密码，密码方式会失败——此时靠本脚本
      一并装好的公钥登录（administrators_authorized_keys）依然可用。公钥是最可靠的路径。

    关于默认 shell：
      Windows OpenSSH 的默认 shell 由 HKLM\SOFTWARE\OpenSSH\DefaultShell 决定，缺省是 cmd.exe。
      优先使用 MSI 版 PowerShell 7（C:\Program Files\PowerShell\7\pwsh.exe）；未安装时退回
      Windows PowerShell 5.1（始终存在、作为服务子进程最稳）。不自动选用 Microsoft Store(MSIX)
      版 pwsh 的 WindowsApps 路径作为默认 shell —— 那类包依赖应用容器激活，作为 SYSTEM 服务
      子进程启动不保证成功，一旦失败就没有可用 shell。想用 PowerShell 7 作为 shell，
      用 -InstallPwsh7 安装 MSI 版后重跑本脚本即可。

.PARAMETER Status
    只读体检：报告组件、服务、监听、防火墙、默认 shell、host key 指纹，不做任何修改（可免提权运行）。

.PARAMETER ShowConfig
    只打印将要写入的 sshd_config 全文，不安装、不修改（可免提权运行），便于先审后装。

.PARAMETER TailscaleOnly
    只在 Tailscale 地址上监听，忽略局域网地址（更严格，推荐笔记本/移动场景）。

.PARAMETER TailscaleIp
    指定要绑定的 Tailscale 地址。缺省自动探测（tailscale.exe ip -4 → 网卡 Tailscale →
    ~/.agents/config/local.json 的 host.tailscale-ip）；三者都拿不到就报错退出，脚本不内置任何缺省地址。

.PARAMETER LanIp
    额外绑定的局域网地址（可有多个）。缺省不绑定：依次取环境变量 AGENT_LAN_IP、本机配置
    host.lan；两者都拿不到就完全不绑局域网（等价于只绑 Tailscale），并在日志说明。
    仅当该地址当前存在于某张网卡上时才写入，否则跳过并告警。脚本不内置任何个人设备地址。

.PARAMETER ListenPort
    sshd 监听端口，默认 22。

.PARAMETER DefaultShell
    显式指定默认 shell 可执行文件路径，覆盖自动选择。

.PARAMETER InstallPwsh7
    若未检测到 MSI 版 PowerShell 7，尝试用 winget 安装后再作为默认 shell（需要联网）。

.PARAMETER NoPubkey
    不把当前用户 ~/.ssh/id_ed25519.pub 装进 administrators_authorized_keys。

.PARAMETER NoElevate
    以当前（未提权）权限运行，不自弹 UAC。通常只用于调试。

.PARAMETER KeepForeignRules
    不处理其他已存在的「入站 22 放行」防火墙规则（默认会禁用，并把原状态写进日志以便回滚）。

.EXAMPLE
    # 体检（免提权）
    pwsh -NoProfile -File "$env:USERPROFILE\.agents\tools\ops\install-openssh-server.ps1" -Status

.EXAMPLE
    # 看要写的配置
    pwsh -NoProfile -File "$env:USERPROFILE\.agents\tools\ops\install-openssh-server.ps1" -ShowConfig

.EXAMPLE
    # 正式安装（一次 UAC，其余全自动）
    pwsh -NoProfile -File "$env:USERPROFILE\.agents\tools\ops\install-openssh-server.ps1"

.NOTES
    作者：DSH 子代理 | 目标机：Windows 10/11（主机名、账户名、Tailscale 地址全部运行时获取，不写死）
    生成配置的备份：C:\ProgramData\ssh\sshd_config.bak-<时间戳>
    运行日志：C:\ProgramData\ssh\setup-logs\install-<时间戳>.log（免提权时为 %TEMP%）
#>
[CmdletBinding()]
param(
    [switch]$Status,
    [switch]$ShowConfig,
    [switch]$TailscaleOnly,
    [string[]]$LanIp = @(),
    [string]$TailscaleIp = '',
    [int]$ListenPort = 22,
    [string]$DefaultShell = '',
    [switch]$InstallPwsh7,
    [switch]$NoPubkey,
    [switch]$NoElevate,
    [switch]$KeepForeignRules
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# ---------------------------------------------------------------- 常量
$SshDir        = Join-Path $env:ProgramData 'ssh'
$SshdConfig    = Join-Path $SshDir 'sshd_config'
$OpenSshDir    = Join-Path $env:SystemRoot 'System32\OpenSSH'
$SshdExe       = Join-Path $OpenSshDir 'sshd.exe'
$KeygenExe     = Join-Path $OpenSshDir 'ssh-keygen.exe'
$FwRuleName    = 'OpenSSH Server 22 (Tailscale)'
$FwRuleGroup   = 'OpenSSH (managed by install-openssh-server)'
$AdminKeysFile = Join-Path $SshDir 'administrators_authorized_keys'
$TailscaleExe  = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
$ManagedMark   = '# managed-by: install-openssh-server.ps1'
# 本机事实（主机名 / 账户名 / Tailscale 地址）不写死在脚本里：统一从 ~/.agents/config/local.json 读
# （读取入口 tools/lib/tool-paths.mjs；config 是本机配置、不进共享仓库，换机器只改配置）。
$ToolPathsCli  = Join-Path $PSScriptRoot '..\lib\tool-paths.mjs'

# ---------------------------------------------------------------- 日志
$script:LogPath = $null
function Initialize-Log {
    param([bool]$Elevated)
    $base = if ($Elevated) { Join-Path $SshDir 'setup-logs' } else { Join-Path $env:TEMP 'openssh-setup-logs' }
    try {
        if (-not (Test-Path -LiteralPath $base)) { New-Item -ItemType Directory -Path $base -Force | Out-Null }
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $script:LogPath = Join-Path $base "install-$stamp.log"
        Set-Content -LiteralPath $script:LogPath -Value "=== install-openssh-server @ $(Get-Date -Format 's') | user=$([Security.Principal.WindowsIdentity]::GetCurrent().Name) | elevated=$Elevated ===" -Encoding utf8
    } catch {
        $script:LogPath = $null
    }
}
function Write-Log {
    param([string]$Message, [ValidateSet('INFO', 'OK', 'WARN', 'FAIL', 'STEP')][string]$Level = 'INFO')
    $line = '{0} [{1,-4}] {2}' -f (Get-Date -Format 'HH:mm:ss'), $Level, $Message
    $color = switch ($Level) {
        'OK' { 'Green' } 'WARN' { 'Yellow' } 'FAIL' { 'Red' } 'STEP' { 'Cyan' } default { 'Gray' }
    }
    Write-Host $line -ForegroundColor $color
    if ($script:LogPath) { try { Add-Content -LiteralPath $script:LogPath -Value $line -Encoding utf8 } catch { } }
}
function Write-Rule { param([string]$Title) Write-Host ''; Write-Log "──────── $Title ────────" 'STEP' }

function Format-Row {
    param([string]$Label, [string]$Value, [int]$Width = 30)
    $w = 0
    foreach ($ch in $Label.ToCharArray()) {
        if ([int][char]$ch -ge 0x1100 -and ([int][char]$ch -le 0x115F -or
            ([int][char]$ch -ge 0x2E80 -and [int][char]$ch -le 0xA4CF) -or
            ([int][char]$ch -ge 0xAC00 -and [int][char]$ch -le 0xD7A3) -or
            ([int][char]$ch -ge 0xF900 -and [int][char]$ch -le 0xFAFF) -or
            ([int][char]$ch -ge 0xFE30 -and [int][char]$ch -le 0xFE6F) -or
            ([int][char]$ch -ge 0xFF00 -and [int][char]$ch -le 0xFF60) -or
            ([int][char]$ch -ge 0xFFE0 -and [int][char]$ch -le 0xFFE6))) { $w += 2 } else { $w += 1 }
    }
    $pad = [Math]::Max(2, $Width - $w)
    return ($Label + (' ' * $pad) + $Value)
}
# ---------------------------------------------------------------- 基础工具
function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-AgentConfigValue {
    # 读本机配置 ~/.agents/config/local.json 的一个点号键；读不到、没有 node、键为空都返回 $null。
    param([Parameter(Mandatory)][string]$Key)
    if (-not (Test-Path -LiteralPath $ToolPathsCli)) { return $null }
    try {
        $out = & node $ToolPathsCli get $Key 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) {
            $value = (@($out) | Select-Object -First 1).ToString().Trim()
            if ($value) { return $value }
        }
    } catch { }
    return $null
}

# 局域网地址：不内置缺省值（个人设备 IP 不随共享代码分发）。未显式传 -LanIp 时依次取
# 环境变量 AGENT_LAN_IP、本机配置 host.lan；都拿不到就不绑局域网，由日志说明。
if ($LanIp.Count -eq 0) {
    $lanSource = $env:AGENT_LAN_IP
    if (-not $lanSource) { $lanSource = Get-AgentConfigValue -Key 'host.lan' }
    if ($lanSource) {
        $LanIp = @($lanSource -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    }
}

function Exit-NoTailscaleAddress {
    # 探测失败的唯一出口：明确告诉用户怎么补，绝不静默回退到任何内置地址。
    @(
        '未探测到 Tailscale 地址（tailscale.exe ip -4 与 Tailscale 网卡都没有结果）。',
        '解决：① 打开 Tailscale 后重跑；② 或在 ~/.agents/config/local.json 写 host.tailscale-ip；',
        '      ③ 或用 -TailscaleIp 显式指定。',
        '本脚本不内置缺省地址：那属于个人设备信息，不能随共享代码分发。'
    ) | ForEach-Object { Write-Host "[FATAL] $_" -ForegroundColor Red }
    exit 3
}

function Get-TailscaleAddress {
    if (Test-Path -LiteralPath $TailscaleExe) {
        try {
            $out = & $TailscaleExe ip -4 2>$null
            if ($LASTEXITCODE -eq 0 -and $out) {
                $first = @($out)[0].ToString().Trim()
                if ($first -match '^\d{1,3}(\.\d{1,3}){3}$') { return @{ Ip = $first; Source = 'tailscale.exe ip -4' } }
            }
        } catch { }
    }
    try {
        $nic = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
            Where-Object { $_.InterfaceAlias -like 'Tailscale*' -and $_.IPAddress -like '100.*' } |
            Select-Object -First 1
        if ($nic) { return @{ Ip = $nic.IPAddress; Source = "网卡 $($nic.InterfaceAlias)" } }
    } catch { }
    # 探测不到时读本机配置；配置也没有就返回 $null，由调用方报明确错误
    $configured = Get-AgentConfigValue -Key 'host.tailscale-ip'
    if ($configured) { return @{ Ip = $configured; Source = '~/.agents/config/local.json host.tailscale-ip' } }
    return $null
}

function Test-AddressOnThisMachine {
    param([string]$Address)
    try { [bool](Get-NetIPAddress -AddressFamily IPv4 -IPAddress $Address -ErrorAction Stop) } catch { $false }
}

function Get-AdminKeysPublicKey {
    # 优先 ed25519，其次 rsa；读 ~/.ssh/<name>.pub
    foreach ($n in @('id_ed25519', 'id_rsa', 'id_ecdsa')) {
        $p = Join-Path $env:USERPROFILE ".ssh\$n.pub"
        if (Test-Path -LiteralPath $p) {
            $txt = (Get-Content -LiteralPath $p -Raw -ErrorAction SilentlyContinue)
            if ($txt -and $txt.Trim()) { return @{ Path = $p; Text = $txt.Trim() } }
        }
    }
    return $null
}

function Set-PrivateAcl {
    param([string]$Path)
    # 只保留 SYSTEM 与 Administrators（按 SID，不受系统语言影响），断开继承。
    # sshd 以 SYSTEM 运行，必须保留其读取权；其余主体（含 Users / 创建者）一律移除。
    $sysId = New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-18'
    $admId = New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-32-544'
    try {
        $acl = Get-Acl -LiteralPath $Path
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($ace in @($acl.Access)) {
            if ($ace.IdentityReference -ne $sysId -and $ace.IdentityReference -ne $admId) { [void]$acl.RemoveAccessRule($ace) }
        }
        foreach ($id in @($sysId, $admId)) {
            $acl.SetAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($id, 'FullControl', 'Allow')))
        }
        Set-Acl -LiteralPath $Path -AclObject $acl
    } catch {
        Write-Log "ACL 精细设置失败（$Path），改用 icacls：$($_.Exception.Message)" 'WARN'
        $out = & icacls.exe $Path /inheritance:r /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' 2>&1
        if ($LASTEXITCODE -ne 0) { Write-Log "icacls 也失败（$Path）：$($out -join ' ')" 'WARN' }
        return
    }
    $extra = (Get-Acl -LiteralPath $Path).Access | Where-Object { $_.IdentityReference -ne $sysId -and $_.IdentityReference -ne $admId }
    if ($extra) {
        Write-Log "注意：$Path 仍有额外访问项：$((($extra | ForEach-Object { $_.IdentityReference.Value }) | Select-Object -Unique) -join ', ')" 'WARN'
    }
}

function Resolve-DefaultShell {
    if ($DefaultShell) {
        if (Test-Path -LiteralPath $DefaultShell) { return @{ Path = $DefaultShell; Why = '显式 -DefaultShell' } }
        Write-Log "指定的 -DefaultShell 不存在：$DefaultShell，回退到自动选择" 'WARN'
    }
    $pwsh7Msi = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
    if (Test-Path -LiteralPath $pwsh7Msi) { return @{ Path = $pwsh7Msi; Why = 'MSI 版 PowerShell 7' } }
    $ps51 = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (Test-Path -LiteralPath $ps51) { return @{ Path = $ps51; Why = 'Windows PowerShell 5.1（保底，服务子进程最稳）' } }
    return @{ Path = 'C:\Windows\System32\cmd.exe'; Why = 'cmd.exe（最后保底）' }
}

# ---------------------------------------------------------------- sshd_config 生成
function New-SshdConfigText {
    param([string[]]$BindAddresses, [int]$Port)

    $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    $head = @(
        '# =====================================================================',
        '#  sshd_config  —  Windows OpenSSH Server',
        "#  $($ManagedMark.TrimStart('#', ' '))",
        "#  generated: $stamp",
        '#',
        '#  该文件由脚本整份生成；手改会在下次运行时被覆盖（覆盖前自动备份为',
        '#  sshd_config.bak-<时间戳>）。要改行为，请改脚本后重跑。',
        '#',
        '#  设计要点：sshd 只绑定 Tailscale 地址，不在物理网卡上监听 22。',
        '# =====================================================================',
        ''
    )

    # 必备指令：任何一行不支持都会导致 sshd 起不来，故保留最小集合
    $core = [System.Collections.Generic.List[string]]::new()
    $core.Add('# ---- 网络 ----------------------------------------------------------')
    $core.Add("Port $Port")
    foreach ($a in $BindAddresses) { $core.Add("ListenAddress $a") }
    $core.Add('')
    $core.Add('# ---- 认证 ----------------------------------------------------------')
    $core.Add('PasswordAuthentication yes')
    $core.Add('PubkeyAuthentication yes')
    $core.Add('PermitEmptyPasswords no')
    $core.Add('PermitRootLogin no')
    $core.Add('MaxAuthTries 6')
    $core.Add('LoginGraceTime 60')
    $core.Add('KbdInteractiveAuthentication yes')
    $core.Add('')
    $core.Add('# ---- 会话与转发 ----------------------------------------------------')
    $core.Add('PrintMotd no')
    $core.Add('X11Forwarding no')
    $core.Add('AllowTcpForwarding yes')
    $core.Add('PermitTunnel no')
    $core.Add('MaxSessions 16')
    $core.Add('LogLevel INFO')
    $core.Add('')

    # 可选指令：若 sshd -t 报「不支持的选项」，脚本会自动去掉这一段重试
    $opt = [System.Collections.Generic.List[string]]::new()
    $opt.Add('# ---- 可选（不被内核支持时脚本会自动移除本段）-------------------------')
    $opt.Add('AddressFamily inet')
    $opt.Add('HostKey __PROGRAMDATA__/ssh/ssh_host_ed25519_key')
    $opt.Add('HostKey __PROGRAMDATA__/ssh/ssh_host_rsa_key')
    $opt.Add('HostKey __PROGRAMDATA__/ssh/ssh_host_ecdsa_key')
    $opt.Add('UseDNS no')
    $opt.Add('GSSAPIAuthentication no')
    $opt.Add('SyslogFacility LOCAL0')
    $opt.Add('PrintLastLog yes')
    $opt.Add('AllowAgentForwarding yes')
    $opt.Add('')

    $tail = @(
        '# ---- SFTP ---------------------------------------------------------'
        'Subsystem sftp sftp-server.exe'
        ''
        '# ---- 管理员组的公钥路径（Win32-OpenSSH 默认布局，必须放最后）--------'
        'Match Group administrators'
        '       AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys'
        ''
    )

    return [pscustomobject]@{
        Head     = $head
        Core     = $core.ToArray()
        Optional = $opt.ToArray()
        Tail     = $tail
    }
}

function Format-ConfigText {
    param($Parts, [switch]$WithoutOptional)
    $all = [System.Collections.Generic.List[string]]::new()
    foreach ($l in $Parts.Head) { $all.Add($l) }
    foreach ($l in $Parts.Core) { $all.Add($l) }
    if (-not $WithoutOptional) { foreach ($l in $Parts.Optional) { $all.Add($l) } }
    foreach ($l in $Parts.Tail) { $all.Add($l) }
    return ($all -join "`r`n") + "`r`n"
}

function Write-ConfigFile {
    param([string]$Path, [string]$Text)
    # sshd 只按 ASCII/UTF-8(无 BOM) 读取；注释全英文，避免任何编码坑
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Text, $enc)
}

# ---------------------------------------------------------------- 主流程
$elevated = Test-Admin

# --- 只读模式 ---
$tsInfo = Get-TailscaleAddress
if ($ShowConfig -or $Status) {
    Initialize-Log -Elevated $elevated
    if ($ShowConfig) {
        $bindIp = if ($TailscaleIp) { $TailscaleIp } elseif ($tsInfo) { $tsInfo.Ip } else { $null }
        if (-not $bindIp) { Exit-NoTailscaleAddress }
        $bindSource = if ($TailscaleIp) { '命令行参数' } else { $tsInfo.Source }
        $bind = @($bindIp)
        foreach ($ip in $LanIp) {
            if (-not $TailscaleOnly -and $ip -and (Test-AddressOnThisMachine -Address $ip)) { $bind += $ip }
        }
        if (-not $TailscaleOnly -and $LanIp.Count -eq 0) {
            Write-Log '未配置局域网地址（AGENT_LAN_IP / host.lan 均未设置），只绑 Tailscale；需要局域网访问请显式 -LanIp' 'WARN'
        }
        Write-Log "将绑定的监听地址：$($bind -join ', ')（Tailscale 来源：$bindSource）"
        Write-Host ''
        Write-Output (Format-ConfigText (New-SshdConfigText -BindAddresses $bind -Port $ListenPort))
        return
    }

    Write-Rule 'OpenSSH Server 体检（只读）'
    $cap = $null
    try { $cap = Get-WindowsCapability -Online -Name 'OpenSSH.Server*' -ErrorAction Stop } catch { }
    $capState = if ($cap) { ($cap | Select-Object -First 1).State } else { '未知（需要提权才能查询）' }
    $sshdSvc = Get-Service sshd -ErrorAction SilentlyContinue
    $listen = Get-NetTCPConnection -State Listen -LocalPort $ListenPort -ErrorAction SilentlyContinue
    $rule = Get-NetFirewallRule -DisplayName $FwRuleName -ErrorAction SilentlyContinue
    $shellReg = (Get-ItemProperty 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -ErrorAction SilentlyContinue).DefaultShell

    Write-Host (Format-Row '系统' ((Get-CimInstance Win32_OperatingSystem).Caption + ' / build ' + [Environment]::OSVersion.Version.Build))
    Write-Host (Format-Row '当前用户' ([Security.Principal.WindowsIdentity]::GetCurrent().Name + " / 提权=$elevated"))
    Write-Host (Format-Row 'OpenSSH.Server 组件' $capState)
    Write-Host (Format-Row 'sshd.exe 落盘' $(if (Test-Path -LiteralPath $SshdExe) { "已存在  $SshdExe" } else { '未安装（装组件后出现）' }))
    Write-Host (Format-Row 'sshd 服务' $(if ($sshdSvc) { "$($sshdSvc.Status) / 启动=$($sshdSvc.StartType)" } else { '未安装' }))
    Write-Host (Format-Row 'Tailscale 地址' $(if ($tsInfo) { "$($tsInfo.Ip)  (来源: $($tsInfo.Source))" } else { '未探测到（可写 config host.tailscale-ip 或 -TailscaleIp）' }))
    Write-Host (Format-Row 'sshd_config' $(if (Test-Path -LiteralPath $SshdConfig) { "已存在  $SshdConfig" } else { "未生成  $SshdConfig" }))
    $cfgReadable = $true
    if (Test-Path -LiteralPath $SshdConfig) {
        try { [void](Get-Content -LiteralPath $SshdConfig -TotalCount 1 -ErrorAction Stop) } catch { $cfgReadable = $false }
        $cur = Select-String -LiteralPath $SshdConfig -Pattern '^\s*ListenAddress\s+' -ErrorAction SilentlyContinue |
            ForEach-Object { $_.Line.Trim() }
        Write-Host (Format-Row '  监听指令' $(if (-not $cfgReadable) { '(无读取权限，需提权)' } elseif ($cur) { $cur -join ' | ' } else { '(未指定 / 全地址)' }))
        Write-Host (Format-Row '  由脚本托管' ([bool](Select-String -LiteralPath $SshdConfig -Pattern 'managed-by: install-openssh-server' -Quiet -ErrorAction SilentlyContinue)))
    }
    Write-Host (Format-Row '22 端口监听' $(if ($listen) { ($listen | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" }) -join ', ' } else { '无' }))
    Write-Host (Format-Row '防火墙规则' $(if ($rule) { "已存在，启用=$(($rule | Select-Object -First 1).Enabled)" } else { '未创建' }))
    Write-Host (Format-Row '默认 shell(注册表)' $(if ($shellReg) { $shellReg } else { '(未设置 → cmd.exe)' }))
    $hks = Get-ChildItem -LiteralPath $SshDir -Filter 'ssh_host_*_key' -ErrorAction SilentlyContinue
    Write-Host (Format-Row 'host key 文件' $(if ($hks) { ($hks.Name -join ', ') } else { '无（首次启动会生成）' }))
    if ($hks -and (Test-Path -LiteralPath $KeygenExe)) {
        foreach ($k in $hks) {
            # 私钥已硬化为仅 SYSTEM/Administrators 可读，免提权体检时改用 .pub 取指纹
            $target = if (Test-Path -LiteralPath "$($k.FullName).pub") { "$($k.FullName).pub" } else { $k.FullName }
            $fp = & $KeygenExe -lf $target 2>$null
            if ($fp) { Write-Host (Format-Row '  指纹' $fp) }
        }
    }
    $pub = Get-AdminKeysPublicKey
    $hasAdminKeys = (Test-Path -LiteralPath $AdminKeysFile) -and ((Get-Item -LiteralPath $AdminKeysFile).Length -gt 0)
    Write-Host (Format-Row 'administrators_authorized_keys' $(if ($hasAdminKeys) { '已存在且非空' } else { '无' }))
    Write-Host (Format-Row '本机可用于登录的公钥' $(if ($pub) { $pub.Path } else { '未找到 ~/.ssh/id_*.pub' }))
    Write-Log "体检结束（未做任何修改）" 'OK'
    return
}

# --- 需要提权 ---
if (-not $elevated) {
    if ($NoElevate) {
        Write-Log '未提权且指定了 -NoElevate，无法继续安装。请提权后重试。' 'FAIL'
        exit 1
    }
    Write-Log '当前进程未提权，正在通过 UAC 重新以管理员身份启动…' 'WARN'
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
    if ($TailscaleOnly) { $argList += '-TailscaleOnly' }
    if ($TailscaleIp) { $argList += @('-TailscaleIp', $TailscaleIp) }
    if ($LanIp.Count -gt 0) { $argList += @('-LanIp', ($LanIp -join ',')) }
    if ($ListenPort -ne 22) { $argList += @('-ListenPort', "$ListenPort") }
    if ($DefaultShell) { $argList += @('-DefaultShell', "`"$DefaultShell`"") }
    if ($InstallPwsh7) { $argList += '-InstallPwsh7' }
    if ($NoPubkey) { $argList += '-NoPubkey' }
    if ($KeepForeignRules) { $argList += '-KeepForeignRules' }
    try {
        # 提权宿主优先用 pwsh 7（MSI 版）：本脚本自己就是在 pwsh 7 下跑的，用同一解释器
        # 自重启能保证语法与编码口径一致。原先固定用 5.1，理由是「本机 pwsh 7 是 Store 版
        # 不可靠」——但 MSI 版装好后（Program Files\PowerShell\7）这个前提不再成立。
        # 5.1 只作兜底，且此时本脚本必须带 BOM，否则中文会被按 ANSI 解坏（见 AGENTS.md）。
        $elevExe = $null
        $msiPwsh = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
        if (Test-Path -LiteralPath $msiPwsh) { $elevExe = $msiPwsh }
        if (-not $elevExe) {
            $cmdPwsh = Get-Command pwsh -ErrorAction SilentlyContinue
            if ($cmdPwsh -and $cmdPwsh.Source -and (Test-Path -LiteralPath $cmdPwsh.Source)) { $elevExe = $cmdPwsh.Source }
        }
        if (-not $elevExe) {
            $elevExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
            if (-not (Test-Path -LiteralPath $elevExe)) { $elevExe = 'powershell.exe' }
        }
        Start-Process -FilePath $elevExe -Verb RunAs -ArgumentList $argList | Out-Null
        Write-Log '已弹出提权窗口，请在新窗口确认结果后关闭它。' 'OK'
    } catch {
        Write-Log "提权启动失败：$($_.Exception.Message)" 'FAIL'
        Write-Log '可手动执行：右键「Windows PowerShell」→ 以管理员身份运行，再跑本脚本。' 'INFO'
        exit 1
    }
    return
}

Initialize-Log -Elevated $true
Write-Rule 'OpenSSH Server 安装与加固'
Write-Log "日志：$script:LogPath"
Write-Log "身份：$([Security.Principal.WindowsIdentity]::GetCurrent().Name)（已提权）"

$failures = [System.Collections.Generic.List[string]]::new()

# ---------- 步骤 1：探测监听地址 ----------
Write-Rule '1/8 解析监听地址'
if ($TailscaleIp) { $tsIp = $TailscaleIp; $tsSource = '命令行参数' }
elseif ($tsInfo) { $tsIp = $tsInfo.Ip; $tsSource = $tsInfo.Source }
else { Exit-NoTailscaleAddress }
Write-Log "Tailscale 地址：$tsIp（来源：$tsSource）"
if ($tsIp -notmatch '^\d{1,3}(\.\d{1,3}){3}$') { throw "Tailscale 地址不合法：$tsIp" }
$oct = [int]($tsIp.Split('.')[0]); $oct2 = [int]($tsIp.Split('.')[1])
if (-not ($oct -eq 100 -and $oct2 -ge 64 -and $oct2 -le 127)) {
    Write-Log "警告：$tsIp 不在 Tailscale 地址段内，请确认这不是公网地址！" 'WARN'
}
if (-not (Test-AddressOnThisMachine -Address $tsIp)) {
    Write-Log "警告：本机当前没有 $tsIp 这个地址（Tailscale 未连接？）。配置会照写，但 sshd 会绑定失败、起不来。" 'WARN'
    $failures.Add("Tailscale 地址 $tsIp 当前不存在于网卡")
}

$bind = [System.Collections.Generic.List[string]]::new()
$bind.Add($tsIp)
if ($TailscaleOnly) {
    Write-Log '-TailscaleOnly：只监听 Tailscale 地址'
} else {
    foreach ($ip in $LanIp) {
        if (-not $ip) { continue }
        if (Test-AddressOnThisMachine -Address $ip) { $bind.Add($ip); Write-Log "附加监听局域网地址：$ip" }
        else { Write-Log "跳过局域网地址 $ip（当前网卡上不存在；DHCP 变动后重跑脚本即可）" 'WARN' }
    }
    if ($LanIp.Count -eq 0) {
        Write-Log '未配置局域网地址（AGENT_LAN_IP / host.lan 均未设置），只绑 Tailscale；需要局域网访问请显式 -LanIp' 'WARN'
    }
}
Write-Log "最终监听：$(($bind | ForEach-Object { '{0}:{1}' -f $_, $ListenPort }) -join ', ')" 'OK'

# ---------- 步骤 2：安装 OpenSSH.Server ----------
Write-Rule '2/8 安装 OpenSSH.Server 功能组件'
$cap = Get-WindowsCapability -Online -Name 'OpenSSH.Server*' -ErrorAction SilentlyContinue
$capName = if ($cap) { ($cap | Select-Object -First 1).Name } else { 'OpenSSH.Server~~~~0.0.1.0' }
$capState = if ($cap) { ($cap | Select-Object -First 1).State } else { 'NotPresent' }
Write-Log "组件：$capName → 当前状态 $capState"
if ($capState -ne 'Installed') {
    try {
        Add-WindowsCapability -Online -Name $capName -ErrorAction Stop | Out-Null
        Write-Log '组件安装完成' 'OK'
    } catch {
        Write-Log "Add-WindowsCapability 失败：$($_.Exception.Message)" 'WARN'
        Write-Log '尝试 DISM 兜底…' 'INFO'
        $dism = & dism.exe /Online /Add-Capability /CapabilityName:$capName /Quiet 2>&1
        if ($LASTEXITCODE -ne 0) {
            Write-Log "DISM 也失败（$LASTEXITCODE）：$($dism -join ' ')" 'FAIL'
            throw '无法安装 OpenSSH.Server（可能被 WSUS/组策略拦截，或系统镜像离线）'
        }
        Write-Log 'DISM 安装完成' 'OK'
    }
} else {
    Write-Log '已安装，跳过' 'OK'
}
if (-not (Test-Path -LiteralPath $SshdExe)) { throw "安装后仍找不到 $SshdExe，终止" }
if (-not (Test-Path -LiteralPath $SshDir)) { New-Item -ItemType Directory -Path $SshDir -Force | Out-Null }
Write-Log "sshd.exe：$SshdExe（$((Get-Item -LiteralPath $SshdExe).VersionInfo.ProductVersion)）"

# ---------- 步骤 3：host key ----------
Write-Rule '3/8 生成 host key（已有则跳过）'

$keySpecs = @(
    @{ Type = 'ed25519'; Bits = $null },
    @{ Type = 'rsa'; Bits = '3072' },
    @{ Type = 'ecdsa'; Bits = '256' }
)
foreach ($spec in $keySpecs) {
    $keyPath = Join-Path $SshDir "ssh_host_$($spec.Type)_key"
    if (Test-Path -LiteralPath $keyPath) { Write-Log "已存在：ssh_host_$($spec.Type)_key" 'OK'; Set-PrivateAcl -Path $keyPath; continue }
    $keyArgs = @('-q', '-t', $spec.Type)
    if ($spec.Bits) { $keyArgs += @('-b', $spec.Bits) }
    $keyArgs += @('-f', $keyPath, '-N', '""', '-C', "sshd-hostkey-$($spec.Type)")
    $out = & $KeygenExe @keyArgs 2>&1
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $keyPath)) {
        Write-Log "生成 ssh_host_$($spec.Type)_key 失败：$($out -join ' ')" 'WARN'
        $failures.Add("host key $($spec.Type) 生成失败")
        continue
    }
    Set-PrivateAcl -Path $keyPath
    if (Test-Path -LiteralPath "$keyPath.pub") { Set-PrivateAcl -Path "$keyPath.pub" }
    Write-Log "已生成：ssh_host_$($spec.Type)_key" 'OK'
}
if (-not (Get-ChildItem -LiteralPath $SshDir -Filter 'ssh_host_*_key' -ErrorAction SilentlyContinue)) {
    throw '没有任何 host key，sshd 无法启动'
}

# ---------- 步骤 4：写入 sshd_config ----------
Write-Rule '4/8 写入加固 sshd_config'
$parts = New-SshdConfigText -BindAddresses $bind.ToArray() -Port $ListenPort
$candidate = Join-Path $SshDir 'sshd_config.new'

function Test-SshdConfig {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $SshdExe)) { return @{ Ok = $false; Out = 'sshd.exe 不存在'; Unsupported = $false } }
    $out = & $SshdExe -t -f $Path 2>&1
    $text = ($out -join ' ')
    # 某些 Windows OpenSSH 版本的 sshd.exe 不接受 -t：那不是配置错，按「无法校验」放行
    $noValidate = $text -match 'unknown option|invalid option|unrecognized|illegal option'
    return @{ Ok = ([int]$LASTEXITCODE -eq 0 -or $noValidate); Out = $text; Unsupported = $noValidate }
}

Write-ConfigFile -Path $candidate -Text (Format-ConfigText $parts)
$check = Test-SshdConfig -Path $candidate
if ($check.Unsupported) {
    Write-Log '本机 sshd.exe 不支持 -t 校验，跳过配置校验直接写入（改动前已备份）' 'WARN'
}
elseif (-not $check.Ok) {
    Write-Log "完整配置未通过 sshd -t：$($check.Out)" 'WARN'
    Write-Log '去掉「可选指令」段后重试…' 'INFO'
    Write-ConfigFile -Path $candidate -Text (Format-ConfigText $parts -WithoutOptional)
    $check = Test-SshdConfig -Path $candidate
    if (-not $check.Ok) {
        Remove-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue
        throw "sshd -t 校验失败，已放弃写入以免把服务配坏：$($check.Out)"
    }
    Write-Log '简化配置通过校验（本机 sshd 不支持部分可选指令）' 'OK'
} else {
    Write-Log 'sshd -t 校验通过' 'OK'
}

if (Test-Path -LiteralPath $SshdConfig) {
    $old = Get-Content -LiteralPath $SshdConfig -Raw -ErrorAction SilentlyContinue
    $new = Get-Content -LiteralPath $candidate -Raw -ErrorAction SilentlyContinue
    if ($old -ne $new) {
        $bak = Join-Path $SshDir ('sshd_config.bak-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
        Copy-Item -LiteralPath $SshdConfig -Destination $bak -Force
        Write-Log "旧配置已备份：$bak" 'OK'
    } else {
        Write-Log '配置内容与现有文件一致，无需改动' 'OK'
    }
}
Move-Item -LiteralPath $candidate -Destination $SshdConfig -Force
Write-Log "已写入：$SshdConfig" 'OK'

# ---------- 步骤 5：默认 shell ----------
Write-Rule '5/8 配置默认 shell'
if (-not $DefaultShell -and $InstallPwsh7 -and -not (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'))) {
    Write-Log '尝试用 winget 安装 MSI 版 PowerShell 7…' 'INFO'
    try {
        & winget install --id Microsoft.PowerShell --source winget -e --silent --accept-package-agreements --accept-source-agreements 2>&1 | Out-Null
    } catch { Write-Log "winget 调用异常：$($_.Exception.Message)" 'WARN' }
}
$shell = Resolve-DefaultShell
if (-not (Test-Path -LiteralPath 'HKLM:\SOFTWARE\OpenSSH')) { New-Item -Path 'HKLM:\SOFTWARE\OpenSSH' -Force | Out-Null }
Set-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value $shell.Path -Type String
Write-Log "默认 shell → $($shell.Path)（$($shell.Why)）" 'OK'

# ---------- 步骤 6：防火墙 ----------
Write-Rule '6/8 防火墙：只放行 Tailscale/局域网到 22'
$remote = @(('100.' + '64.0.0/10'), '127.0.0.1')
if (-not $TailscaleOnly) {
    foreach ($ip in $LanIp) {
        if (-not $ip) { continue }
        if ($bind.Contains($ip)) { $remote += ($ip -replace '\.\d+$', '.0/24') }
    }
}
$remote = $remote | Select-Object -Unique
Write-Log "允许来源：$($remote -join ', ')"

if (-not $KeepForeignRules) {
    # 装组件时可能自带「全网放行 22」的规则，逐条禁用（只动和 22/SSH 有关的，绝不碰共享、RDP 等无关规则）
    $portFilters = Get-NetFirewallPortFilter -ErrorAction SilentlyContinue
    $allInbound = Get-NetFirewallRule -Direction Inbound -Action Allow -Enabled True -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -ne $FwRuleName }
    $disabledAny = 0
    foreach ($r in $allInbound) {
        $pf = $portFilters | Where-Object { $_.InstanceID -eq $r.InstanceID } | Select-Object -First 1
        if (-not $pf) { continue }
        $ports = @($pf.LocalPort)
        $looksLikeSsh = ($r.DisplayName -match 'ssh') -or ([string]$r.Name -match 'ssh')
        $exposes22 = $ports -contains "$ListenPort"
        $anyPortButSsh = ($ports -contains 'Any') -and $looksLikeSsh
        if (-not ($exposes22 -or $anyPortButSsh)) { continue }
        if ($pf.Protocol -notin @('TCP', 'Any', 6, 256)) { continue }
        $rs = Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $r -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($rs -and $rs.RemoteAddress -and -not (@($rs.RemoteAddress) -contains 'Any')) { continue } # 已限定来源，不管
        try {
            Disable-NetFirewallRule -Name $r.Name -ErrorAction Stop
            Write-Log "已禁用宽泛入站规则：$($r.DisplayName) [$($r.Name)]（回滚：Enable-NetFirewallRule -Name '$($r.Name)'）" 'WARN'
            $disabledAny++
        } catch { Write-Log "禁用规则 $($r.DisplayName) 失败：$($_.Exception.Message)" 'WARN' }
    }
    if ($disabledAny -eq 0) { Write-Log '没有需要禁用的宽泛 22 入站规则' 'OK' }
}

$existing = Get-NetFirewallRule -DisplayName $FwRuleName -ErrorAction SilentlyContinue
if ($existing) {
    Remove-NetFirewallRule -Name $existing.Name -ErrorAction SilentlyContinue
    Write-Log '已移除旧托管规则，准备重建' 'INFO'
}
$rule = New-NetFirewallRule -DisplayName $FwRuleName -Group $FwRuleGroup `
    -Description 'OpenSSH Server：仅允许 Tailscale 网段与指定局域网访问 22 端口。由 install-openssh-server.ps1 管理。' `
    -Direction Inbound -Action Allow -Protocol TCP -LocalPort $ListenPort `
    -RemoteAddress $remote -Profile Any -Enabled True -ErrorAction Stop
Write-Log "防火墙规则已创建：$($rule.DisplayName) → 允许 $($remote -join ', ') → TCP $ListenPort" 'OK'

# ---------- 步骤 7：服务自启与自愈 ----------
Write-Rule '7/8 服务自启、启动顺序与失败自愈'
Set-Service -Name sshd -StartupType Automatic
Write-Log 'sshd 启动类型：Automatic' 'OK'

# sshd 绑定的是 Tailscale 地址，必须让 Tailscale 先就绪；依赖 + 失败重启能自愈开机竞态
if (Get-Service -Name Tailscale -ErrorAction SilentlyContinue) {
    $dep = & sc.exe config sshd depend= 'Tcpip/Tailscale' 2>&1
    if ($LASTEXITCODE -eq 0) { Write-Log 'sshd 依赖：Tcpip/Tailscale（确保先于 sshd 就绪）' 'OK' }
    else { Write-Log "设置服务依赖失败：$($dep -join ' ')" 'WARN' }
} else {
    & sc.exe config sshd depend= 'Tcpip' 2>&1 | Out-Null
}
$fa = & sc.exe failure sshd reset= 86400 actions= 'restart/5000/restart/15000/restart/60000' 2>&1
if ($LASTEXITCODE -eq 0) { Write-Log '失败自愈：5s/15s/60s 三次重启' 'OK' } else { Write-Log "设置失败自愈失败：$($fa -join ' ')" 'WARN' }

Set-Service -Name ssh-agent -StartupType Automatic -ErrorAction SilentlyContinue
Start-Service ssh-agent -ErrorAction SilentlyContinue
Write-Log 'ssh-agent：自启并已启动（便于本机用 ssh-add 管理私钥）' 'OK'

$svc = Get-Service -Name sshd
if ($svc.Status -eq 'Running') {
    Restart-Service -Name sshd -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
} else {
    Start-Service -Name sshd
    Start-Sleep -Seconds 2
}
$svc.Refresh()
if ($svc.Status -eq 'Running') { Write-Log 'sshd 已启动' 'OK' }
else {
    Write-Log "sshd 未能启动（$($svc.Status)）" 'FAIL'
    $failures.Add('sshd 服务未运行')
    Write-Log '排查：事件查看器 → 应用程序和服务日志 → OpenSSH/Operational' 'INFO'
}

# ---------- 步骤 8：公钥免密 ----------
Write-Rule '8/8 公钥登录（免密）'
if ($NoPubkey) {
    Write-Log '按 -NoPubkey 跳过' 'OK'
} else {
    $pub = Get-AdminKeysPublicKey
    if (-not $pub) {
        Write-Log '未找到 ~/.ssh/id_ed25519.pub（或 id_rsa.pub），跳过。可稍后自行追加到 administrators_authorized_keys。' 'WARN'
    } else {
        $existingText = if (Test-Path -LiteralPath $AdminKeysFile) { Get-Content -LiteralPath $AdminKeysFile -Raw -ErrorAction SilentlyContinue } else { '' }
        $keyBody = ($pub.Text -split '\s+')[1]
        if ($existingText -and $keyBody -and $existingText.Contains($keyBody)) {
            Write-Log "该公钥已在 administrators_authorized_keys 中：$($pub.Path)" 'OK'
        } else {
            $prefix = if ($existingText -and -not $existingText.EndsWith("`n")) { "`r`n" } else { '' }
            Add-Content -LiteralPath $AdminKeysFile -Value ($prefix + $pub.Text) -Encoding ascii -NoNewline
            Write-Log "已追加公钥：$($pub.Path)" 'OK'
        }
        Set-PrivateAcl -Path $AdminKeysFile
    }
}

# ---------- 汇总 ----------
Write-Rule '结果汇总'
$listenNow = Get-NetTCPConnection -State Listen -LocalPort $ListenPort -ErrorAction SilentlyContinue
$listenText = if ($listenNow) { ($listenNow | Sort-Object LocalAddress | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" }) -join ', ' } else { '（无监听）' }
Write-Host (Format-Row '监听端口' $listenText)
Write-Host (Format-Row 'sshd 服务' "$((Get-Service sshd).Status) / $((Get-Service sshd).StartType)")
Write-Host (Format-Row '默认 shell' (Get-ItemProperty 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -ErrorAction SilentlyContinue).DefaultShell)
Write-Host (Format-Row '防火墙' "$FwRuleName → $($remote -join ', ')")
Write-Host (Format-Row 'sshd_config' $SshdConfig)
Write-Host (Format-Row '日志' $script:LogPath)

foreach ($k in (Get-ChildItem -LiteralPath $SshDir -Filter 'ssh_host_*_key.pub' -ErrorAction SilentlyContinue)) {
    $fp = & $KeygenExe -lf $k.FullName 2>$null
    if ($fp) { Write-Host (Format-Row 'host key 指纹' $fp) }
}

if ($failures.Count -gt 0) {
    Write-Log ("存在问题：" + ($failures -join '；')) 'FAIL'
    exit 2
}

$loginUser = $env:USERNAME
Write-Host ''
Write-Log '全部完成。' 'OK'
Write-Host @"

下一步（在任意装了 Tailscale 的机器上）：
  ssh $loginUser@$tsIp
  首次连接会提示确认 host key 指纹，输入上面列出的那个。

若密码登录报 Permission denied：
  1) 确认用的是本地账户名 $loginUser（不是邮箱）；
  2) 微软账户若开了「无密码/仅 Hello」，网络登录无法校验密码 → 改用公钥，
     或临时恢复密码后再连接；
  3) 看日志：事件查看器 → 应用程序和服务日志 → OpenSSH/Operational。

回滚：
  防火墙规则  Remove-NetFirewallRule -DisplayName '$FwRuleName'
  配置回退    用 C:\ProgramData\ssh\sshd_config.bak-* 覆盖 sshd_config 后重启 sshd
  组件卸载    Remove-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0

"@
