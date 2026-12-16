# Windows OpenSSH Server 一键安装与加固（Tailscale 远程开发 · 方案 A）

> 目标：让本机（`<主机名>` / `<本地用户名>`）能通过 Tailscale `<Tailscale 地址>:22` 被远程 SSH 进来做开发，
> 同时**物理隔离**：物理网卡上不监听 22，公网/局域网也只在明确放行时才可达。
> 复用本机微软账户（MSA）凭据登录，无需新建账户。

- 安装脚本：[install-openssh-server.ps1](./install-openssh-server.ps1)
- 实测环境（Windows 11 专业版上验证）：账户为微软账户（`PrincipalSource = MicrosoftAccount`，属 Administrators / Remote Desktop Users）· Tailscale 已连（地址形如 `100.x.y.z`，网卡名 `Tailscale`）· 局域网地址由 **DHCP** 分配（缺省取 `AGENT_LAN_IP` / `host.lan`，也可用 `-LanIp` 显式指定；都没配就只绑 Tailscale）· 安装前**未**装 OpenSSH.Server（无 `sshd.exe`、无 `sshd` 服务、无 `C:\ProgramData\ssh\sshd_config`）· 22 端口无监听 · 三个防火墙配置文件均启用且入站默认拒绝。

> 本机具体的主机名、账户名、Tailscale 地址不写进文档：脚本运行时用 `[Environment]::MachineName` / `$env:USERNAME` 取，地址用 `tailscale.exe ip -4` 探测或读 `~/.agents/config/local.json` 的 `host.tailscale-ip`。

---

## 1. 一键执行（点一次「是」）

在**普通（非提权）**的 PowerShell 7 / Windows Terminal 里粘这一行：

```powershell
Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-NoExit','-File',"$env:USERPROFILE\.agents\tools\ops\install-openssh-server.ps1"
```

- `-Verb RunAs` 触发 UAC；若本机 `ConsentPromptBehaviorAdmin = 0`（管理员「不提示直接提升」），很可能**连弹窗都没有**，窗口直接以管理员身份出现。
- `-NoExit` 让窗口跑完不关，方便看完整汇总（看完手动关掉）。
- 提权宿主故意用 `System32\Windows PowerShell\v1.0\powershell.exe`：若本机 `pwsh` 是 **Microsoft Store(MSIX) 版**，其 `WindowsApps` 路径在提权场景不可靠；脚本本身兼容 PowerShell 5.1 与 7，跑在 5.1 里没有功能损失。

脚本自己也带自提权：即使直接 `pwsh -File` 或右键运行，它也会再拉一个提权窗口，不会半途失败。

### 建议的两步走

```powershell
# 第一步：只读体检（免提权，不修改任何东西）
pwsh -NoProfile -File "$env:USERPROFILE\.agents\tools\ops\install-openssh-server.ps1" -Status

# 第二步（可选）：先看要被写入的 sshd_config 全文，确认无误再装
pwsh -NoProfile -File "$env:USERPROFILE\.agents\tools\ops\install-openssh-server.ps1" -ShowConfig

# 第三步：正式安装（上面那条 Start-Process 一行）
```

---

## 2. 脚本做了什么（8 个幂等步骤）

| # | 步骤 | 关键实现 |
|---|---|---|
| 1 | 解析监听地址 | `tailscale.exe ip -4` → 网卡 `Tailscale` → `~/.agents/config/local.json` 的 `host.tailscale-ip`；三者都拿不到就**报错退出并提示怎么填**（脚本不内置任何缺省地址——那是个人设备 IP，不该随共享代码分发）；校验地址落在 Tailscale CGNAT 地址段内（防手滑把公网地址写进去）；**局域网地址只在当前真实存在时才写入**（DHCP 地址写死一个不存在的值会让 sshd 启动时绑定失败） |
| 2 | 装组件 | `Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0`，失败自动 `dism.exe /Add-Capability` 兜底；已是 Installed 则跳过 |
| 3 | host key | 缺哪个生成哪个：`ed25519` / `rsa 3072` / `ecdsa 256`，`ssh-keygen -N ""`；生成后 ACL 收紧为 **仅 `SYSTEM` + `Administrators`**（按 SID 操作，不受中文系统影响；已实测：其他主体读取会被拒） |
| 4 | 写 `sshd_config` | 整份生成，先写 `.new` 再 `sshd -t` 校验，**通过才落盘**；旧文件自动备份为 `sshd_config.bak-<时间戳>`；若本机 sshd 不接受某些可选指令，自动去掉「可选段」重试（不会把服务配成起不来） |
| 5 | 默认 shell | MSI 版 `C:\Program Files\PowerShell\7\pwsh.exe` 优先，否则 Windows PowerShell 5.1；写 `HKLM:\SOFTWARE\OpenSSH\DefaultShell`。**不选 Store 版 pwsh 的 WindowsApps 路径**——包应用在 SYSTEM 服务子进程里启动不保证成功，一旦失败就没有可用 shell |
| 6 | 防火墙 | 新建 `OpenSSH Server 22 (Tailscale)`：入站 TCP 22，来源仅 Tailscale CGNAT 地址段 + `127.0.0.1`（可选再加局域网 `/24`）；并把装组件时可能自带的「全网放行 22」规则逐条禁用（**只动和 22/SSH 有关的规则**，共享/RDP 等一概不碰，回滚命令写在日志里） |
| 7 | 服务 | `sshd` 设 Automatic、依赖 `Tcpip/Tailscale`（保证 Tailscale 就绪后再起）、失败自愈 `5s/15s/60s` 三次重启；`ssh-agent` 设为自启（便于本机 `ssh-add`） |
| 8 | 公钥免密 | 把 `~\.ssh\id_ed25519.pub` 追加到 `C:\ProgramData\ssh\administrators_authorized_keys`（当前用户属管理员组时，Win32-OpenSSH 走这个文件），并收紧 ACL；已存在则不重复写 |

产物与回滚点：

- 配置 `C:\ProgramData\ssh\sshd_config`（备份 `sshd_config.bak-*`）
- 日志 `C:\ProgramData\ssh\setup-logs\install-<时间戳>.log`（免提权体检时落在 `%TEMP%\openssh-setup-logs\`）
- 服务 `sshd`、防火墙规则组 `OpenSSH (managed by install-openssh-server)`

---

## 3. 关键参数

| 参数 | 作用 |
|---|---|
| `-Status` | 只读体检（可免提权）：组件/服务/监听/防火墙/默认 shell/host key 指纹/公钥 |
| `-ShowConfig` | 只打印将要写入的 sshd_config（可免提权），先审后装 |
| `-TailscaleOnly` | **推荐**：只绑 Tailscale，不绑局域网 |
| `-LanIp 192.0.2.50,10.0.0.5` | 额外绑定的局域网地址（存在才生效；示例地址按本机实际网段替换）。缺省不绑定：依次取 `AGENT_LAN_IP`、本机配置 `host.lan`，都没有就只绑 Tailscale 并告警 |
| `-TailscaleIp 100.x.y.z` | 手工指定 Tailscale 地址（默认自动探测；探测不到且配置里也没有 `host.tailscale-ip` 时报错退出） |
| `-ListenPort 22` | 换端口 |
| `-DefaultShell <path>` | 显式指定默认 shell |
| `-InstallPwsh7` | 没有 MSI 版 PowerShell 7 时用 `winget` 装一个再作为 shell |
| `-NoPubkey` | 不自动装公钥 |
| `-KeepForeignRules` | 不禁用其他已有的 22 入站规则 |
| `-NoElevate` | 不提权直接跑（调试用） |

---

## 4. 登录（微软账户的特殊性）

```powershell
ssh <本机本地用户名>@<Tailscale 地址>
```

- **用户名用本机本地账户名**（`whoami` 里的 `<主机名>\<本地用户名>`、`Get-LocalUser` 里的 `Name`），**不要用微软邮箱**。Windows OpenSSH 的密码登录本质是 NTLM 网络登录，账户名就是本地 SAM 名；填邮箱基本会 `Permission denied`。不知道账户名就跑 `$env:USERNAME`。
- **密码用那个微软账户的密码**。账户属性需满足 `PasswordRequired = True`、`PasswordExpires` 未过期、`LastLogon` 正常，才具备密码登录条件。
- **例外**：如果这个微软账户开了「无密码账号 / 仅 Windows Hello」，网络登录就没有可校验的密码，密码方式会失败。这不是配置错，是 MSA 无密码化的固有行为 —— 此时**公钥登录照常可用**（脚本已把 `id_ed25519.pub` 装好），这也是为什么默认同时开启 `PubkeyAuthentication`。
- 首次连接会提示确认 host key 指纹，对着脚本汇总里的 `SHA256:...` 核对即可。
- **权限提醒**：只要登录账户在 Administrators 组，Windows OpenSSH 给管理员组的会话就是**完整提权令牌**（没有 UAC 分割），也就是远程 SSH 进去直接是管理员。这是 Win32-OpenSSH 的既定行为，`sshd_config` 关不掉。需要日常降权就在远端用 `runas`，或另建一个非管理员账户专门登录。

想用公钥免密（推荐，跨网络最稳）：把本机 `$env:USERPROFILE\.ssh\id_ed25519` 拷到客户端 `~/.ssh/` 即可，无需再改服务端。

---

## 5. 验证清单

```powershell
# 服务与监听：应只见 <Tailscale 地址>:22（-TailscaleOnly 时）与 <局域网地址>:22
Get-Service sshd | Select-Object Status,StartType
Get-NetTCPConnection -State Listen -LocalPort 22 | Select-Object LocalAddress,LocalPort

# 生效配置（sshd 自己解析的结果）
& "$env:SystemRoot\System32\OpenSSH\sshd.exe" -T 2>$null | Select-String '^(listenaddress|passwordauthentication|pubkeyauthentication|port)'

# 防火墙来源限定
Get-NetFirewallRule -DisplayName 'OpenSSH Server 22 (Tailscale)' | Get-NetFirewallAddressFilter | Select-Object RemoteAddress

# 从对端机器（装了 Tailscale）：
ssh -v <本机本地用户名>@<Tailscale 地址>
```

常见故障定位：事件查看器 → `应用程序和服务日志` → `OpenSSH` → `Operational`。

---

## 6. 回滚

```powershell
# 防火墙
Remove-NetFirewallRule -DisplayName 'OpenSSH Server 22 (Tailscale)'
# 配置回退（用最近的备份覆盖后重启）
Copy-Item 'C:\ProgramData\ssh\sshd_config.bak-*' 'C:\ProgramData\ssh\sshd_config' -Force
Restart-Service sshd
# 彻底卸载组件
Remove-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
```

被脚本禁用的第三方 22 规则，日志里有原始规则名，用 `Enable-NetFirewallRule -Name '<Name>'` 恢复。

---

## 7. 备选路径（组件装不上时）

若 `Add-WindowsCapability` 被 WSUS/组策略拦截或镜像离线：从 Win32-OpenSSH 的 GitHub Release 下 zip，解压到 `C:\Program Files\OpenSSH`，在该目录以管理员身份跑 `.\Install-sshd.ps1`，然后重跑本脚本（步骤 2 会跳过安装、继续做 3–8 的加固）。
