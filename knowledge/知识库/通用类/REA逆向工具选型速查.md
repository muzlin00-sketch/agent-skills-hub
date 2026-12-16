# REA（逆向一切）工具选型速查

> 记录日期：2026-10-21 · 状态：**未安装**，仅存档备查
> 用途：需要逆向分析时快速决策，不重复调研

## 一句话

**REA = Reverse Engineer Anything**，通过 MCP 服务把逆向工具链（170 个工具）接给 AI agent，分析原生二进制 / JS-Electron / .NET / APK，结果带证据链。**全程本机运行**，代码不出机器。

## 仓库

| 仓库 | 星 | 用途 | 判断 |
|---|---|---|---|
| [morluto/rea](https://github.com/morluto/rea) | 主仓 | 上游英文版 | 官方 |
| [bbylw/rea-cn](https://github.com/bbylw/rea-cn) | 516 | 中文 README，内容同上游 | 看文档用这个 |
| [Fanqi89/dsh-rea](https://github.com/Fanqi89/dsh-rea) | 44 | DSH 专用桥接 | ⚠️ **不建议装** |
| [songshikang0111/awesome-REA-cases](https://github.com/songshikang0111/awesome-REA-cases) | 299 | 案例集 | 找灵感用 |
| [ringozzt/rea-research](https://github.com/ringozzt/rea-research) | 68 | 技术调研 | 进阶阅读 |

## 为什么建议跳过 dsh-rea

它是 **configuration-only bundle，不写一行插件代码**——只是往 DSH 配置插一行 `dsh-mcp-client` 指向 `npx -y rea-agents`。

**这种纯配置包装层，能自己写就别装**（同 tencent-channel-community 的判断标准）：少一层第三方信任，多一层可控性。

自己接只需在 DSH 的 MCP 配置里加一个 stdio server：

```json
{
  "rea": {
    "command": "npx",
    "args": ["-y", "rea-agents"],
    "env": { "GHIDRA_INSTALL_DIR": "<如需原生分析>" }
  }
}
```

## 环境需求与当前状态

| 能力 | 前提 | 本机现状 |
|---|---|---|
| JS / Electron 静态分析 | 无 | ✅ 可用 |
| .NET 程序集分析 | 无 | ✅ 可用 |
| **原生二进制深度分析** | **Ghidra**（`GHIDRA_INSTALL_DIR`） | ❌ 未装 |
| APK 反编译 | JDK 17+ 含 jdk.compiler + jadx-headless-mcp + `REA_JADX_MCP_JAR` | ❌ 未装 |
| 运行环境 | Node ≥22.19/24.11，npx | ✅ v24.16.0 |
| DSH | ≥0.2.0-rc.2 | ✅ 0.2.0-rc.2 |

**结论：现在能白嫖的只有 JS/.NET 分析。** 原生二进制要装 Ghidra，APK 要装 JDK+jadx。

## 什么时候该用它

✅ 合理场景：
- 自己写的软件搞不明白，想看看底层怎么实现的
- 闭源库的行为分析、兼容性研究
- 做互操作性（让自己的软件跟别人的格式/协议互通）
- 老软件保存、教育研究
- 想知道某个功能"技术上怎么做到的"

❌ 不做：
- 逆向别人的商业软件抄功能
- 绕过授权/破解/破解付费

上游 [DISCLAIMER.md](https://github.com/morluto/rea/blob/main/DISCLAIMER.md) 划了红线：**只用于你拥有或已获授权分析的软件**。

## 真要用时的安装路径

```powershell
# 1. 试水（JS/.NET 分析，零额外依赖）
#    直接在 DSH MCP 配置里加 stdio server，重启 DSH

# 2. 认真做原生逆向
#    装 Ghidra → 设 GHIDRA_INSTALL_DIR → 再启动

# 3. 反编译 APK
#    JDK 17+ → jadx-headless-mcp → 设 REA_JADX_MCP_JAR
```

dsh-rea 仓库里有些现成脚本可以参考（不是要装它，是抄脚本）：
- `scripts/setup-rea-tools.ps1` — Windows 一键配 Ghidra/jadx
- `scripts/setup-wsl-linux-toolchain.ps1` — WSL 里装 pwntools/binwalk/mitmproxy

## 同类替代

| 工具 | 强项 | 备注 |
|---|---|---|
| **IDA Pro / Ghidra** | 原生二进制反编译 | REA 就是在它们之上做 MCP 封装 |
| **jADX** | APK 反编译 | |
| **mitmproxy** | 网络协议抓包 | REA 的 WSL 工具链里有 |
| **pwntools** | 二进制漏洞分析 | 同上 |

REA 的价值不在替代这些，在于**把它们的输出统一喂给 agent**，让模型能自己串联分析流程。
