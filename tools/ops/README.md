# 本机 SSH 隧道工具（tools/ops）

管理这台机器发起的反向隧道：登记表是唯一真源，`tunnel-manager.ps1` 只做对账（读表 → 看进程 → 缺了就重建）。

## 权威位置是仓库，`~/.agents/tools` 只是入口

```
~/.agents/tools   →  Junction  →  <仓库>/tools
~/.agents/tools/ops/           =  <仓库>/tools/ops/     （同一份文件，改一处即可）
```

**这就是 2026-11-29 那次事故的成因**：一次迁移把 `tools/ops/` 拷进本机备份目录 后就没了下文，仓库里从此没有这套脚本。隧道进程当时还活着，所以没人察觉；等它因网络闪断退出（4 天后），守护每次重建都因为脚本路径为空失败（退出码 64），连续失败 212 次，公网入口 502 了一个多小时。

**换机 / 迁移的正确顺序**：

1. `git clone`（或 `git pull`）拿到仓库 —— **脚本以仓库为准**
2. 重建 Junction：`mklink /J %USERPROFILE%\.agents\tools <仓库>\tools`
3. 复制本地变量表：`%USERPROFILE%\.agents\local\ops\tunnels.local.json`（见下节）
4. 跑一次巡检确认：`pwsh -NoProfile -File tools/ops/tunnel-manager.ps1 status`

**不要**只把目录拷到 `~/.agents/local/` 备份就当作迁移完成——备份不是部署，Junction 断了或仓库里缺文件，守护会一直失败而没人知道。迁移完必须跑第 4 步。

## 地址不入库：登记表存结构，变量表存地址

`tunnels.json` 只描述**结构**（名称、归属、启用、端口、说明），所有真实主机、用户名、内网目标都写成 `$VAR` 引用：

```json
{ "name": "<隧道名>", "host": "$REMOTE_HOST", "user": "$SSH_USER", "key": "$SSH_KEY_DEFAULT",
  "forwards": ["127.0.0.1:18443:127.0.0.1:28459"] }
```

真实值在 `~/.agents/local/ops/tunnels.local.json`（**git 外**，已被本目录 `.gitignore` 排除）：

```json
{ "vars": { "REMOTE_HOST": "<服务器地址>", "SSH_USER": "<用户名>", "SSH_KEY_DEFAULT": "id_ed25519" } }
```

模板是 `tunnels.local.example.json`（只有变量名与占位说明，可安全入库）；新机器上复制过去填真实值即可。

**引用语法**：`$UPPER_SNAKE`（只认大写蛇形）。为什么不用 `${VAR}`：没有嵌套/拼接需求，少一层语法就少一处出错的可能；也不读环境变量——那会经子进程泄漏给 `ssh.exe` 之外的所有东西，而变量表只应被本工具读。

**解析失败即停手**：`tunnel-manager.ps1` 读表 → 读变量表 → 解析引用。任何引用解析不出来（缺变量、拼错大小写、变量表不存在或 JSON 坏），该隧道标记为 `UNRESOLVED`：`status` 把目标列显示成 `UNRESOLVED` 并点名缺哪个变量，`ensure` 跳过不重建，`restart` 直接拒绝。**绝不拿空 host/user 去连**——空 host 会连到本机、空 user 会退化成当前账号，比不连更危险。

## 巡检脚本

原来的 `check-tunnel-health.mjs` 依赖本机私有信息，未随本仓库分发；需要时按这三点自行核对：

1. **关键文件在不在**（`tunnel-manager.ps1` / `tunnels.json` / `lan-relay-supervisor.ps1`）——比「进程死了」更早一步的信号
2. **变量表可不可用**，登记表里的引用能不能解析
3. **隧道活不活**（`tunnel-manager.ps1 status` 即可，它已经把 `UNRESOLVED` 标出来）

它当初没有并进 `tools/check-system.mjs`，理由今天仍然成立：`check-system` 校验的是仓库资产自洽（技能/知识/索引/链接），纯静态、换台机器结论一样；隧道健康依赖本机运行态，混进去会让没隧道的机器假红。

## 常用命令

```powershell
pwsh -NoProfile -File tools/ops/tunnel-manager.ps1 status     # 只读，看状态
pwsh -NoProfile -File tools/ops/tunnel-manager.ps1 ensure     # 补齐所有 enabled 的 dsh 隧道（守护每分钟也在做）
pwsh -NoProfile -File tools/ops/tunnel-manager.ps1 restart <名称>
pwsh -NoProfile -File tools/ops/tunnel-manager.ps1 stop <名称>
pwsh -NoProfile -File tools/ops/tunnel-manager.ps1 logs [--tail N]
```

`Command` 的合法集是 `status,ensure,restart,stop,logs`（**没有 `up`**）。

`owner=project` 的条目由项目侧自己的 `tunnel-daemon.ps1` 管，本工具只观察，`stop`/`restart` 会直接拒绝。

## 守护

`lan-relay-supervisor.ps1` 每分钟巡检一次，隧道断了就调 `tunnel-manager.ps1` 重建，并把连续失败次数写进 `~/.dsh/logs/tunnels-state.json`（退避用）。日志在 `~/.dsh/logs/`：

- `lan-relay-supervisor.log` —— 巡检心跳与重建失败原因（**排障先看这个**）
- `tunnels.log` —— 单条隧道的启动/失败明细
- `LINK-DEGRADED.flag` —— 端到端链路判定为死时的标记（恢复后自动清除）

## 文件清单

| 文件 | 作用 | 入库 |
|---|---|---|
| `tunnels.json` | 隧道登记表（结构 + `$VAR` 引用） | 是 |
| `tunnels.local.example.json` | 变量表模板（只有变量名） | 是 |
| `tunnels.local.json` | 变量表真实值 | **否**（`.gitignore`） |
| `tunnel-manager.ps1` | 对账脚本 | 是 |
| `lan-relay-supervisor.ps1` | 每分钟巡检守护 | 是 |
| `check-tunnel-health.mjs` | 依赖本机私有信息，未随仓库分发 | 否 |
| `dsh-remote-*.ps1` / `share-image.ps1` 等 | 周边运维脚本 | 是 |
| `install-openssh-server.*` | 另一台机器装 SSH 服务的说明 | 是（只含通用私钥文件名，无真实地址） |
