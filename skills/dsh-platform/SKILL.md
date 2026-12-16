---
name: dsh-platform
description: >
  配置 DSH（DeepSeek Harness）桌面版、跨设备同步自定义插件、调整 profile 补丁或 preset 人设、
  排查工具缺失、执行安全重启与自动回滚时使用。同步整个经验仓走 skill-sync。
scope: universal
---

# DSH 平台配置与重启
> **共享路径约定**：本文件内相对路径均相对技能的真实源目录，不能直接相对 ~/.agents 或 ~/.codex 链接路径拼接。先解析 Junction/symlink（Node：`fs.realpathSync`），再定位共享源。

## 入口

| 用途 | 路径 |
|---|---|
| 补丁层（要改的就是它） | `~/.dsh/profiles/desktop/cordis.patch.yml` |
| 基础层（通常 `[]`，别改） | `~/.dsh/profiles/desktop/cordis.yml` |
| 重启脚本（Windows） | 本技能 `scripts/restart-dsh.ps1` |
| 重启脚本（macOS） | 本技能 `scripts/restart-dsh.sh` |
| 可选本地增强插件 | 本技能 `plugins/dsh-safety-guard`、`plugins/dsh-web-search-duckduckgo` |
| 重启日志 | `~/.dsh/restart.log` |
| 应用主程序 | Windows：`$env:LOCALAPPDATA\Programs\DeepSeek Harness\DeepSeek Harness.exe`；macOS：`/Applications/DeepSeek Harness.app` |
| 运行中的核心包（判当前契约） | `<安装目录>/resources/app.asar`（解包见「边界」）；桌面启动时实际使用的 profile 依赖在 `~/.dsh/profiles/desktop/node_modules` |

## 官方资料（先对照再动手）

DSH 迭代快，**本机任何写死的版本号、字段值都可能已经过时**。改配置或排查插件兼容前，先按机制取证，缺信息再查官方：

| 资料 | 地址 |
|---|---|
| 官方开源仓库（monorepo，MIT） | <https://github.com/deepseek-ai/deepseek-harness> |
| 官方文档站 | <https://deepseek-harness.github.io/deepseek-harness/> |
| 官方 Web 域名 | <https://harness.deepseek.com> |
| Cordis（插件运行时） | <https://github.com/cordiverse/cordis> |

用法：仓库里 `docs/subsystems/*.md` 是各子系统的权威说明，`website/docs.ts` 是文档站发布清单（页面 → 仓库内 `.md` 源文件的映射）。**查官方配置样例优先读仓库 Markdown 源**（比渲染页干净），本机插件兼容性则以「运行中 asar 的实际代码 + profile 里实际安装的包」为准，不以版本号推断。

**版本无关的判据**：判断一个插件能否在当前宿主上跑，看它是否满足宿主当前的契约（如 prompt section 的必填字段、事件结构、工具注册方式），而不是看它声明的 peer 版本区间——区间常滞后于实际破坏性变更，例外一律以运行代码为准。

平台边界：Windows 一律用 **pwsh 7**，不用 `powershell.exe` 5.1；macOS 用原生 `zsh`/`bash`，不装不调 `pwsh`。两平台的补丁路径均为 `~/.dsh/profiles/desktop/cordis.patch.yml`，内容由各机独立维护。

## 心智模型

`cordis.patch.yml` 是顶层 YAML **数组**，每项一条 loader 记录：

- `- id: X` + 字段 → 打补丁（覆盖该条目的字段）
- `- insert: [{id, name, config}]` → 新增条目（**preset 只能这样加**，注册表不扫目录）
- `disabled: !!js <表达式>` → 平台条件开关

**preset 即会话身份。** preset 内的 `persona` 会遮蔽部署级 `system-prompt` 的 persona；`plugins` 是数组，无法只覆盖其中一行 —— 改人设必须新增 preset，不要改部署 persona。**人设只对新会话生效**，旧会话保留原 preset。

**同名工具只注册一次**，预设层遮蔽宿主层。

## 流程一：新增 preset

1. 先取当前定义，别凭记忆写：

   ```bash
   cd "<DSH安装目录>/resources/runtime/cli/bin"
   ./dsh.cmd --profile web --patch ~/.dsh/profiles/desktop/cordis.patch.yml --dump-config
   ```

   `--profile desktop` 被 Electron 独占会报错，用 `web`。

2. 从 `standard` 复制插件清单（`@deepseek-ai/dsh-web-app/presets/standard.patch.yml`，可从 `app.asar` 取出），只改 `persona`。手抄必漏项。
3. `order` 全局唯一。**现场取现有取值再定新值**，不要照抄文档里的数字：

   ```bash
   cd "<DSH安装目录>/resources/runtime/cli/bin"
   ./dsh.cmd --profile web --dump-config | grep -iE '^\s*order:'
   ```

   取现有最大值加一，新增 preset 的 `order` 用它。
4. 追加：

   ```yaml
   - insert:
       - id: preset-<name>
         name: '@deepseek-ai/dsh-agent-preset'
         config:
           id: <name>
           order: 5
           plugins: [ ... ]
   - id: agent-preset-registry
     config:
       default: <name>
   ```

5. dump 验证：preset 在列表里、order 无重复、`default` 正确。

### 人设里的提示词变量只能用宿主实际注册的那些

`@deepseek-ai/dsh-system-prompt` 的插值是**严格模式**：任何未注册的 `{{名字}}` 会让
**整个回合在组装系统提示词时抛错，模型根本没被调用**。

宿主注册了哪些变量随版本变化，**不要按记忆写死名单**——报错信息本身就会列出当时
注册的全部变量（`registered variables: provider, model` 这类），以它为准。

表现不是崩溃，是「发什么都说不了一句」：

```
unknown prompt variable "{{cwd}}" in section "deployment:persona-prefix";
registered variables: provider, model
```

- **不要臆造 `{{cwd}}` / `{{session}}` / `{{date}}` / `{{time}}`**。工作目录已由
  `@deepseek-ai/dsh-working-directory` 每轮注入运行时上下文，重复注入没有收益。
- 要确认某个变量真存在，别猜，直接查**运行中**那份代码的注册表。桌面版的代码在
  `app.asar` 里，普通 `node` 的 `fs` 读不了 asar 内部路径（那是 Electron 的补丁能力），
  所以先按下面的方式取出文件再 grep：

  ```bash
  # 从 asar 取出目标文件到临时目录（格式见「边界」），再 grep 出注册的变量名
  node -e "const fs=require('fs');const [asar,inner,out]=process.argv.slice(1);const b=fs.readFileSync(asar);const hs=b.readUInt32LE(12);const hdr=JSON.parse(b.subarray(16,16+hs).toString());const base=16+hs;let c=hdr;for(const k of inner.split('/')){c=c.files?.[k];if(!c){console.error('not in asar: '+inner);process.exit(1)}}fs.writeFileSync(out,b.subarray(base+Number(c.offset),base+Number(c.offset)+c.size))" \
    "$LOCALAPPDATA/Programs/DeepSeek Harness/resources/app.asar" \
    "dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js" \
    /tmp/agent-loop.js
  grep -oE 'variable\("[a-z][a-z0-9_]*"' /tmp/agent-loop.js | sort -u
  ```

  路径随版本变化时，先列出 asar 内的包再定位；`~/.dsh/profiles/node_modules` 下的同名包
  可能是**别的版本**，不能拿来判断当前宿主。

- **最阴的一点**：人设写错不会在改配置时发作，而是在**会话真的切到该 preset 那一刻**
  才炸。旧的 `standard` 会话不读那段 persona，所以能一直带着雷跑很久。
  改完人设后务必用一次真实会话说一句话验证。
- **人设文本有两份**，改一处必须同步另一处：`cordis.patch.yml` 里生效的 preset 块，
  与 `~/.dsh/feiyu-block.yml`（当初插入用的块文件）。只改一份，下次谁再贴一遍块文件就会复发。

## 流程二：工具在宿主层启用

不要赌 preset 是否挂载成功，直接在宿主层开：

```yaml
- id: tool-pwsh
  name: '@deepseek-ai/dsh-tool-pwsh'
  disabled: !!js process.platform !== 'win32'
```

dump 里该条目上方注释变成
`# == @deepseek-ai/dsh-base, patched by @deepseek-ai/dsh-web-app, <补丁文件>` 即生效。

### OPS 文件工具报 unknown tool

`dsh-ops` 只常驻发布 `ops_bash` 和 `ops_read_files`；其余（`write_file`/`edit_file`/`replace`/`glob`/`grep`/`inspect_local_file`）默认要先 `ops_discover_tools` 选中、**下一步**才可用。新会话从空集开始，直接调用就报 `unknown tool`。

常驻化：

```yaml
- id: dsh-ops-discovery
  config:
    enabled: true
    maxResults: 5
    alwaysLoaded:
      - write_file
      - edit_file
      - replace
      - inspect_local_file
      - glob
      - grep
    required: false
    denyCredentialReads: true
```

配置**没有文件监听**（`fs.watch` 计数为 0），改完必须重启。

## 流程二（续）：多机同步与插件基线

只同步用户额外安装或自定义的插件。官方内置插件和 bundle 随 DSH 更新，不纳入同步清单。新设备按 [dsh/README.md](../../dsh/README.md) 接入：

首次挂载经验仓的设备，工作前先用 `list_subagent_models` 核对官方「子智能体」插件的模型选择授权池，并确认本机所需第三方/自定义插件已就绪，确保多模型子代理派发、搜索等核心链路正常工作。

- [dsh/plugins.manifest.json](../../dsh/plugins.manifest.json) 只登记用户额外安装的第三方或社区插件的包名、参考版本或 Git 仓库地址，不复制 `node_modules` 或独立仓库。
- `dsh/plugins/` 只收录无独立上游托管的用户自研或自定义改动插件的干净源码，如 `subagent-model-gate`（默认 `disabled: true`）。
- 对照 [dsh/cordis.patch.template.yml](../../dsh/cordis.patch.template.yml) 脱敏模板，按需合并到已备份的本机补丁。凭据、本机路径、内外网域名、权限策略和个人模型白名单只在本地配置，不入库。

`subagent-model-selection-settings` 的模型列表由用户在 DSH 桌面端设置页维护，Agent 不擅自改写 `allowedModels`；12AI 中转上 Gemini 系模型的 provider 协议要求见 [DSH 模型 provider 与协议](../../knowledge/知识库/运维类/DSH模型provider与协议.md)。具体启用状态以各机实际配置为准。

### 本技能自带的可选本地增强插件

以下源码随技能目录同步，按需挂载。当前桌面使用 `modsearch` 和 `fs-quality-fetch`，启用 DuckDuckGo 前先核对搜索与抓取 provider，避免冲突。

| 插件包 | 中文显示名 | 职责与适用条件 |
|---|---|---|
| `plugins/dsh-safety-guard` | 安全禁区护栏 | 经公开 `ctx.tools.guard()` 统一拦截高危凭据文件访问（`~/.ssh` 私钥、`~/.dsh/.credentials.yaml`、`~/.codex/auth.json`、`~/.agents/local/credentials` 等）、`.git/config\|hooks` 写入，以及 `bash`/`pwsh` 中的 `git reset --hard`、`git clean -f`、整仓 `checkout`/`restore` 与根目录/盘符根/主目录/工作区根递归删除（含 `rm -rf` 与 `Remove-Item -Recurse`）。可选本地增强插件。 |
| `plugins/dsh-web-search-duckduckgo` | DuckDuckGo 免费联网搜索 | 注册免密钥 DuckDuckGo Lite 搜索后端（provider id `duckduckgo`）并钉住 `fetchProvider: http`、禁用官方 `web-search-deepseek`。同一 profile 只应挂载一个搜索 provider；如与 `modsearch` 等现役搜索插件同时启用，先核对 provider 冲突。可选本地增强插件。 |

**安装/更新步骤**：

1. 若安装护栏，先运行离线单测：`node <本技能真实目录>/plugins/dsh-safety-guard/test.mjs`。
2. 用 `plugin_manager` 查询已装 bundle，按需选择下列命令。是否需要重启以返回的 `application` 和 `nextStep` 为准：
   - `plugin_manager({ action: "install_bundle", target: "link:<本技能真实目录>/plugins/dsh-safety-guard", enabled: true })`
   - `plugin_manager({ action: "install_bundle", target: "link:<本技能真实目录>/plugins/dsh-web-search-duckduckgo", enabled: true })`

## 流程三：安全重启

脚本零参数，两个平台各一份：[Windows](scripts/restart-dsh.ps1) / [macOS](scripts/restart-dsh.sh)。设置（宽限期、期望配置关键字、健康超时）都写在脚本 settings 块里，不传参数。

### Windows：从脱离的启动器发起

父进程是 `WmiPrvSE.exe`，只传脚本路径：

```powershell
$pwshExe = (Get-Command pwsh).Source   # 商店版；MSI 装在 "$env:ProgramFiles\PowerShell\7\pwsh.exe" 时也可直接用该路径
$script = '<本技能目录>\scripts\restart-dsh.ps1'
$cmd = '"' + $pwshExe + '" -NoProfile -WindowStyle Hidden -File "' + $script + '"'
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
```

四条硬规则：

1. **零参数**。WMI 的 CommandLine 传参不可靠：165 字符的命令静默不创建进程，92 字符正常。所有设置写在脚本里。
2. **必须脱离**。脚本会杀掉所有 `DeepSeek Harness` 进程，前台运行会把自己和宿主一起杀掉，日志停在 `force kill` 而应用其实已起来。
3. **不用 `-ExecutionPolicy Bypass`**。WMI 下 `powershell.exe` 会静默失败、日志为空，`ReturnValue` 仍是 0。
4. **不查端口判健康**。DSH Web 端口每次启动都变（12993/10990/9904/3611/7130/14853…）。Windows 判据用「进程存在 + `MainWindowHandle != 0`」；macOS 判据用「`dsh-desktop-host/lib/index.js` 进程存在」（主进程壳在但宿主没起，等于没起来）。

脚本流程：宽限期 → 优雅关闭 → 强杀兜底 → 拉起 → 健康检查 → 回读配置校验 → 成功后用刚启动的配置刷新回滚快照；失败则回滚备份再拉起。

**回滚目标必须「上一次启动成功的配置」，不是某个老备份。** 脚本在验证通过后自动把当前配置快照到 `cordis.patch.yml.rollback`，这条是 2026-10-22 补的：当时快照还停在 `alwaysLoaded` 之前，一回滚就会把「工具报 unknown tool」重新带回来。

`ReturnValue=0` 只表示进程创建成功，必须回读日志确认出现 `restart requested` 以及末尾的 `RESULT:` 行。

### macOS：用 os.setsid 脱离会话

macOS 没有 `setsid`，`nohup ... &` 也不够——子进程仍在同一进程组，会被一起收走。用 python 建新会话：

```bash
python3 -c "import os,subprocess; os.setsid(); subprocess.Popen(
    ['bash', '$HOME/.agents/skills/dsh-platform/scripts/restart-dsh.sh'],
    stdout=open('$HOME/.dsh/restart.log','a'), stderr=subprocess.STDOUT)"
```

- 脚本先等 45 秒宽限期，再 `osascript` 优雅退出，10 秒不退就强杀 `Contents/` 下全部进程。
- 起不来时自动把 `cordis.patch.yml.rollback` 还原回去再拉一次；两轮都失败写 `RESULT: FAILED BOTH`，需要人工启动。
- AppleScript 的「辅助访问」权限未授予时脚本不依赖它：健康判断只看进程，避免因权限弹窗把好配置误回滚。
- 桌面版升级要退出 App 时同理：**不要从会话里直接 kill App**，否则发起升级的 agent 自己一起死，见[运维类笔记](../../knowledge/知识库/运维类/DSH提示词与桌面版升级.md)。

## 流程四：给已有会话换 preset

人设固定在会话头里（`session.v4.jsonl.zstd` 第一行的 `agentPreset`），创建时定死。
没有 CLI 命令能改。IM 渠道（QQ 等）永远恢复同一个会话，**开新话题这条路不存在**，只能改表头。

```
~/.dsh/sessions/<工作目录键>/<session-id>/session.v4.jsonl.zstd
```

**别自己写压缩。** 会话文件不是"一个 zstd 文件"，而是**多帧拼接的容器**，有两条硬约束：

1. **第一帧必须恰好只包含一行表头**（`assertIndependentHeaderFrame`：
   `indexOf(10) === length - 1`）。
2. **末尾不能有残缺帧**。

用 `zstandard`/`zlib` 的 `compress()` 把整个日志压成一帧，**行数一样、内容也一样，
但文件已经废了**——之后每次读都会报：

```
corrupt Zstandard session log: first frame is not exactly one header line
```

**这不是假设。2026-10-22 就是这么坏掉的**：IM 会话被单帧重写后，`session.history`
立刻报错；QQ 机器人绑定的就是这个会话，于是**每条消息都在「提交前处理失败，
尚未提交执行」，看起来像 QQ 挂了**，其实 QQ、网络、机器人凭据全都正常。
排查花了整整一个上午，因为插件把真实异常吞在自己的 logger 里
（`this.#logger.error?.(...)` 是可选调用，没有 logger 就什么都不打印）。

**正确做法：用共享工具，不要手写。**

```bash
# 只读检查（目录也行，会递归找 session.v4.jsonl.zstd）
node <共享源>/tools/dsh-session-log.mjs check ~/.dsh/sessions

# 看表头
node <共享源>/tools/dsh-session-log.mjs header <session.v4.jsonl.zstd>

# 换 preset（自动备份 .bak-<时间戳>-preset，写前写后都回读校验）
node <共享源>/tools/dsh-session-log.mjs set-preset <file> feiyu

# 已经有坏文件就修回来（内容原样保留）
node <共享源>/tools/dsh-session-log.mjs repair <file>
```

`repair` 与 `set-preset` 都会**先在临时文件里写好、用读取器的同一套规则回读校验，
通过后才替换原文件**；校验不过就拒绝写入。

还有三条仍然适用：

- **必须先停应用再改**：应用在追加写，边跑边改会打架。
- **改完要重启**，preset 在启动时读入。
- 编解码细节：`decompress()` 只解第一帧（实测只读到 212 字节的表头就停），
  必须按帧定位后逐帧解——工具已经处理，这也是不要手写的原因。

> ⚠️ 这一步会真的重启 DSH，所以它也是最能暴露人设 bug 的一步：
> 切过去之前先确认人设里没有未注册的 `{{变量}}`（见流程一），否则重启完就是完全哑火。

参考键名：IM 会话目录是把会话路径里的分隔符换成 `-` 得到的，形如
`--<会话路径按 - 拼接>--/session-<uuid>/session.v4.jsonl.zstd`。

## 流程五：插件与宿主契约漂移（升级后整轮失败的第一嫌疑人）

DSH 桌面版会**自动静默升级**（`~/.dsh/logs/update-guard.log` 每次成功安装都会写一行），
而 profile 里的第三方插件停留在旧版本。宿主收紧内部契约后，旧插件不改代码就会在
**运行到那一步**时炸，表现是「发什么都没反应 / 本轮运行失败」，而不是崩溃或启动失败。

### 判定顺序

1. **先看升级记录**：`~/.dsh/logs/update-guard.log` 末尾的「安装成功」日期。如果失败
   发生在某次升级之后，优先怀疑契约漂移而不是配置写错。
2. **拿报错原文去运行中的 asar 里定位抛错点**（不要搜索节点目录里的旧副本，
   `~/.dsh/profiles/node_modules`、`~/.dsh/maintenance/*/test/runtime` 都可能是别的版本的影子）：

   ```bash
   # 在 asar 内按内容找文件（Node 直接读 asar：头 4 个 uint32 小端，第 4 个是 JSON 头长度，数据从 16+头长度 开始）
   node -e "..." "<安装目录>/resources/app.asar" "<报错里的关键片段>"
   ```

3. **读抛错点的校验规则**，反推旧插件违反了哪条。典型如会话事件在写入前要求
   「无损 JSON 可序列化」——`undefined` / `NaN` / 类实例 / 函数都会让整轮失败。
4. **确认是「插件过旧」而不是「本机配置写错」**：插件在 `system-prompt/assemble`
   一类瀑布流里 push 的对象，字段必须满足宿主当下的必填契约（例如 prompt section 必须带
   `order` 数字）。缺字段时宿主不会宽容填充，会直接拒绝。
5. **找官方修复版而不是本地打补丁**：先看插件 npm 上有没有新版本修了这条
   （`npm view <pkg> versions --json`、`npm view <pkg> time --json` 看时间线，
   必要时 `npm pack <pkg>@<ver>` 解开读源码确认修了再说）。**官方已修就升级，绝不改
   宿主代码、不 fork 插件**。

### 升级 profile 插件的正确姿势

profile 的 `node_modules` 是 **DSH 内置的那个 pnpm** 装的（`nodeLinker: hoisted`，
`virtualStoreDir` 在 `node_modules/.pnpm`）。用系统里另装的 pnpm 去装会判定布局不一致、
要求清空整个 `node_modules` 重建（`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`），
**那会动到你全部插件**。用应用自带的那个（版本随安装包变化，路径相对安装目录固定）：

```bash
cd ~/.dsh/profiles/desktop
node "$LOCALAPPDATA/Programs/DeepSeek Harness/resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs" install
```

- 先用 `--lockfile-only` 改锁文件、核对版本变了再真装，减少一次大改。
- `minimumReleaseAge`（pnpm 的「新包冷却期」，具体分钟数随 pnpm 版本与配置变化，
  用 `node <内置pnpm> config get minimum-release-age` 现查）会拦刚发布的包；
  确实要立刻用就在 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 里加该版本。
  注意 `dsh plugin add` 走的也是同一个冷却期。
- 装完必须核对：目标插件版本已变、**其余插件目录一个不少**（`pnpm` 只会增删受影响项）。

### 验证：用能证伪的方式，而不是「看着没报错」

- 对「字段缺失被拒」这类问题，**直接把插件产出的对象喂给宿主的同一个校验函数**，
  看它从 REJECTED 变 PASS。比跑一轮对话强：它证明的是机制，不是这一次的运气。
- 再补一轮真实会话（发一句话收到回复），因为有些契约只在真实组装时才走。
- 重启按流程三；重启后回读 `package.json` 与 `cordis.patch.yml` 确认没被回滚覆盖。

## 流程六：远程访问在升级后失效（Host 闸与路由 auth）

桌面版自带的公网/局域网访问是**两层闸串联**，任一层不满足都是 403：

1. **宿主 `/api` Host 闸**（`@deepseek-ai/dsh-client-connection`）：只放行回环、监听绑定地址、
   以及它自己配置里的 `trustedHosts`。桌面版启动参数固定为
   `--host 127.0.0.1 --port 0`，**不传 `--trusted-host`**，所以默认白名单为空，
   非回环 Host 一律 403（响应体恰好是 `forbidden`）。
2. **插件自己的路由闸**（`@linxin666/dsh-remote-web-ui` 一类）：它维护一套独立的
   `trustedHosts`，管配对入口页与 `/pair-ping` 等自己的路由，**管不到第 1 层**。

### 判据：先分清是哪一层

```bash
# 带公网 Host 直打本机端口：403 = 被闸拦；401 = 已过 Host 闸、卡在认证；204/200 = 通
curl -s -o /dev/null -w '%{http_code}\n' -H "Host: <公网域名>" http://127.0.0.1:<DSH端口>/pair-ping
```

- **403 且响应体为空** → 插件路由闸（第 2 层）。
- **403 且响应体是 `forbidden`** → 宿主 Host 闸（第 1 层）。
- **401 且响应体是 `unauthorized`** → Host 已过，但路由被要求认证（见下）。

### 修第 1 层：补宿主白名单，不要改启动参数

宿主的 `connection` 行默认是
`config: { trustedHosts: !!js ctx.webStartup.trustedHosts }`，即只从 CLI 取。
在 profile patch 里直接覆盖这一行的 `config`，把公网/局域网授权名写进去：

```yaml
- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts:
      - "<公网域名>"
      - "<局域网 IP>"
      # 与 remote-web-ui 自己的 trustedHosts 保持一致
```

**两处都要写**：`connection.trustedHosts` 管宿主 `/api`，插件的 `trustedHosts`
管它自己的路由，职责不同，漏一处就有一半请求 403。

### 修第 2 层：路由默认 auth 随版本变过

宿主 webserver 早期版本没有 auth 概念（路由注册后直接匿名可达）；后来的版本给
路由加 `auth` 字段，**未声明时默认 `"required"`**，于是插件没写 `auth` 的公开路由
（配对页、探针、Service Worker）全部变成 401。

- 判据：401 + `unauthorized`，且该路由本该公开。
- 处理：升级插件到声明了 `auth: "anonymous"` 的版本；不要改宿主默认值。
- 自查：`grep -c 'auth: "anonymous"' <插件>/lib/index.js`，0 命中且宿主已引入 auth 字段，
  说明这个插件还没适配当前宿主。

### 升级后复验顺序

1. `curl` 带公网 Host 打本机端口 → 期望不是 403。
2. 从公网打 `https://<域名>/pair-ping` → 期望 204。
3. 隧道进程在位不代表链路可用（隧道通、DSH 拒，是这类故障的典型形态）——
   **必须做端到端探针**，别只看 `ssh.exe` 是否活着。

## 坑表

| 现象 | 原因 | 处理 |
|---|---|---|
| **发什么都没回应，像死了** | **人设里有未注册的 `{{变量}}`** | 用报错里列出的 registered variables，见流程一 |
| **升级后每轮都失败，报某个事件「carries non-JSON-serializable data」** | 第三方插件往宿主事件里塞了 `undefined`（常见于 prompt section 缺 `order`） | 升级该插件到官方修复版，见流程五 |
| 应用起来了却判失败并回滚 | 健康检查写死端口 | 用进程 + 主窗口 |
| 日志一个字没写，`ReturnValue=0` | WMI 带 `-ExecutionPolicy Bypass`，或 CommandLine 过长 | 去掉该参数；零参数 |
| 日志停在 `force kill`，应用实际起来了 | 前台运行，脚本被自己杀掉 | 必须 WMI 脱离启动 |
| 脚本在 5.1 下瞬间失败 | 含非 ASCII 字节，5.1 按 ANSI 读 | 脚本纯 ASCII，中文放 `.md` |
| preset 加了但人设没变 | 人设只对新会话生效 | 见流程四（可给已有会话换 preset） |
| `default` 改了不生效 | UI 手动选过，记成 `selectedDefault` | 它是 `.volatile()`，重启即清空回落 `default` |
| preset 加载不了 | `order` 撞车 | 查 dump 里的 order 列表 |
| 重启后改动没了 | DSH 启动重写配置，或触发了回滚 | 看 `restart.log` 末行 |
| 用系统 pnpm 装插件被要求清空 `node_modules` | 系统 pnpm 与 DSH 内置版本不同、布局判定不一致 | 改用应用自带的 pnpm，见流程五 |

## 边界

- 不把口令、令牌、模型注册数据写进技能或知识库，引用受控入口即可。
- 改 `cordis.patch.yml` 前必须备份，回滚目标用**已验证能跑**的版本，不是最早的空版本。
- `app.asar` 只读解包定位源码，不改包内文件。格式：头部 4 个 `uint32` 小端，第 4 个字是 JSON 头长度，JSON 在偏移 16，文件数据从 `16 + 头长度` 开始。
