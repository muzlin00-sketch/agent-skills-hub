# Windows 输出编码与终端（机器专属）

> 权威等级：implementation——跟着系统区域设置与 shell 版本走。
> 适用范围：**仅 Windows 机器**（开发主机、算力主机、个人机）。macOS / Linux 终端全程 UTF-8，直接用原生 shell 输出中文，不要调用 `pwsh`，也不要做 `iconv` 转码。

## 现象与成因

- 本机命令结果按 GBK（cp936）解码。**Git Bash 的 `echo` / `printf` 输出 UTF-8 中文会被误读成乱码**（如「鐩存帴杈撳嚭」），而 `pwsh` 默认按 GBK 输出反而显示正常。
- Windows PowerShell 5.1 把无 BOM 的 UTF-8 当 ANSI 读，`.ps1` 里的中文会乱成乱字。实测同一份文件：PS7 输出「中文输出正常」，5.1 输出「涓枃杈撳嚭姝ｅ父」。中文路径还会直接导致解析失败。

## 从 macOS 调用 Windows：三种写法与各自的坑

实战里出问题的多数不是编码，而是**引号**。三条铁律先记住：

1. **ssh 命令外层用单引号**，Windows 侧内部只用双引号。**永远不要在一层里用 `\"` 嵌套**——引号会被 SSH 吃掉，命令变成裸词，与中文无关。
2. **规范是 `pwsh` 7**。`powershell.exe`（5.1）只在提权宿主等无法避免处用，且那类文件必须带 BOM。
3. **中文参数走 argv 而不是拼字符串**，实测 `中文参数`、`a b`、`x&y` 都能原样到达。

三种写法，按场景选：

| 场景 | 写法 | 说明 |
|---|---|---|
| 跑仓库里已提交的脚本（日常首选） | `ssh host 'pwsh -NoProfile -File "C:\path\to\x.ps1" status'` | 单引号包整条，内部用双引号 |
| 跑临时脚本 | `ssh host 'pwsh -NoProfile -Command -' < /tmp/x.ps1` | 走 stdin，不经过引号拼接，中文与特殊字符都安全 |
| 完全不想碰引号 | 见下方 `-EncodedCommand` | 必须 UTF-16LE 再 base64 |

`-EncodedCommand` 的正确做法（**macOS 的 `base64 -i` 编的是 UTF-8，传过去会变成乱码**）：

```bash
B64=$(node -e 'const fs=require("fs");process.stdout.write(Buffer.from(fs.readFileSync(process.argv[1],"utf8"),"utf16le").toString("base64"))' /tmp/x.ps1)
ssh host "pwsh -NoProfile -EncodedCommand $B64"
```

注：5.1 走这条路输出会混 `#< CLIXML` 进度对象，解析时要滤掉。

## BOM 到底要不要加

**规范是「Windows 一律 pwsh 7」，BOM 不是编码政策，是给无法摆脱 5.1 的那几个入口兜底的。**

- pwsh 7 读 UTF-8 无 BOM 的中文脚本完全正常（实测），所以日常不需要 BOM。
- PowerShell 5.1 读无 BOM 文件会按系统 ANSI 解，中文乱码后**吞掉字符串的结束引号**，从「显示乱码」升级成「整份解析失败」。实测同一批脚本 5.1 下 220+ 语法错误、pwsh 7 下 0。
- 打开系统区域「Beta: 使用 Unicode UTF-8」**救不了** 5.1——它走的是硬编码 ANSI 回退路径，不跟随 ACP。
- 真要兼容 5.1，正确做法是**强制 pwsh 7**，而不是靠 BOM 保平安：BOM 只能让 5.1「能解析」，`??`、三目、`&&`、`-Parallel` 这些它照样不支持，等于留个「看起来能跑、跑起来出错」的口子。

`.ps1` 里另外两点：**一律用 ASCII 引号**（全角 `“”` 会被 GBK 解成半个字符，进而吞掉结束引号，这是「解析失败」的直接触发器）；换行符由 `.gitattributes` 的 `*.ps1 text eol=crlf` 管住，不用另外处理。

## 处置规则

1. 凡要输出中文的命令一律用 `pwsh` 执行（`Write-Output '中文'`）。
2. 不要在 Git Bash 里直接 `echo` 中文；确实要走 bash 时先 `iconv -f UTF-8 -t GBK` 转码再输出。
3. 写文件统一 UTF-8 无 BOM（`pwsh` 7 的 `Set-Content -Encoding utf8` 即无 BOM）；读未知编码文件先探测（UTF-8 无 BOM 或 GBK）。
4. Python 脚本输出中文：已设 `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8` 环境变量时不要重复配置。
5. 管道里中文乱码时改用 `--json` 输出，或先落文件再读。

## 根治（需重启）

系统区域设置启用「Beta: 使用 Unicode UTF-8 提供全球语言支持」。ACP 变为 65001 后 Git Bash 的 UTF-8 输出即可直显。

## 与 PowerShell 版本的关系

- 一律 PowerShell 7（`pwsh -NoProfile -File <脚本>`），不用 5.1（`powershell`）。
- 两个例外必须保留 5.1 并加注释说明原因：注册计划任务时作为 `-Execute` 目标的 `powershell.exe`；以「系统自带必然存在」为前提的探测脚本（PS7 是后装的，服务上下文里不保证存在）。
- 单行简单命令可 `pwsh -NoProfile -Command '<命令>'`；多行或含中文的命令一律写成 `.ps1` 文件再 `-File` 执行，不塞进 `-Command`。

## 变量名与破坏性命令（Windows 专用教训）

- **变量名禁用 `$home` / `$Home`** 等一切与 `$HOME` 同形的名字：PowerShell 变量名不区分大小写，`$home` 就是只读的用户目录变量，赋值失败并**保留原值**，随后任何 `Remove-Item -Recurse -Force $home` 都会指向整个用户目录（2026-09 真实事故，差点递归删除 `C:\Users\<用户>`）。改用 `$verifyHome` 这类具体名字。
- **破坏性命令三原则**：① 用字面量路径 `-LiteralPath 'C:\…'`，不拼变量；② 删除前先列出内容并校验「这些都是本脚本产物」，不符就中止；③ 不加 `-ErrorAction SilentlyContinue`——它会把致命错误一起吞掉，破坏性命令要让它报错。

## macOS / Linux 对照

同样的三条在 macOS/Linux 上用原生方式实现，不需要 pwsh：绝对路径字面量（`rm -rf -- '/abs/path'`）、删前 `ls` 核对内容、不拼接可能为空的变量（`"${VAR:?}"` 兜底）。
