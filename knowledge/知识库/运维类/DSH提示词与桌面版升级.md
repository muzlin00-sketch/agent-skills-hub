# DSH 提示词变量与桌面版升级（机器专属）

> 权威等级：implementation——跟着 DSH 版本走。本文事实记录于 2026-10 ~ 2026-11，升级后需重新核对。
>
> **机器归属**：提示词变量一节（`{{model}}` / `{{provider}}`）两个平台通用；「重启 `dsh web`」与「升级 DSH 桌面版」两节**只适用开发 Mac（macOS）**，Windows 开发主机的重启走技能 `dsh-platform` 的 `scripts/restart-dsh.ps1`。

## 提示词变量只有两个：`{{model}}` / `{{provider}}`

dsh 0.2.1-rc.2 的提示词变量由 `@deepseek-ai/dsh-agent-loop` 注册，**只注册了 `provider` 和 `model`**。
`@deepseek-ai/dsh-system-prompt` 的插值是**严格模式**：任何未注册的 `{{名字}}` 都会让整个回合在组装系统提示词时抛错，模型根本没被调用。表现不是崩溃，而是「发什么都说不了话」：

```
unknown prompt variable "{{cwd}}" in section "deployment:persona-prefix";
registered variables: provider, model
```

- **不要写 `{{cwd}}`**：工作目录每轮已由 `@deepseek-ai/dsh-working-directory` 以 `Current working directory: "..."` 注入运行时上下文。同理不要写 `{{session}}`、`{{date}}`、`{{time}}` 等想当然的名字。
- 写人设/系统提示词（`cordis.patch.yml` 的 `dsh-persona` 行、`dsh-system-prompt` 的 `personaPrefix`、agent preset 的 persona 行）**只能**用 `{{model}}` 与 `{{provider}}`。
- 想确认变量是否存在，别猜 —— 直接查注册表：

```bash
node -e "const s=require('fs').readFileSync(process.argv[1],'utf8');console.log([...s.matchAll(/variable\(\"([^\"]+)\"/g)].map(m=>m[1]))" \
  "<dsh>/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js"
```

- 人设文本**有两份**，改一处必须同步另一处：`~/.dsh/profiles/desktop/cordis.patch.yml` 里实际生效的 `preset-feiyu` 块，与 `~/.dsh/feiyu-block.yml`（当初插入用的块文件）。只改一份，下次谁再贴一遍块文件就会复发。
- 会话已烧掉的回合不会自愈：报错会话里那几轮永远是 error，**新开一个话题**即可。

## 重启 `dsh web`（macOS 踩坑，2026-09-24）

`dsh web`（默认 `127.0.0.1:3080`）**就是当前会话所在的进程**：杀掉它，发起重启的 agent 自己也一起死。
`nohup ... &` 不够 —— macOS 没有 `setsid`，子进程仍在同一进程组，会被连带收走。

要么把重启交给人，要么用真正能脱离会话的方式（`os.setsid()` 建新会话 = 自建进程组）：

```bash
python3 -c "import os,subprocess; os.setsid(); subprocess.Popen(['<HOME>/.local/node/bin/dsh','web','--no-open'], cwd='<HOME>/Documents/Codex', stdout=open('<HOME>/.dsh/dsh-web-dock.log','a'), stderr=subprocess.STDOUT)"
```

重启后刷新页面即可，会话记录会恢复。健康判断：`lsof -nP -iTCP:3080 -sTCP:LISTEN`；`curl /` 返回 401 属正常（它要求 token）。
装/卸/升级插件**不需要重启**（`dsh-hot-installer` 0.5.4 已实测可用），profile 清单变化会当场挂载。

## 升级 DSH 桌面版（macOS，2026-11-03）

- 更新源：`Contents/Resources/app-update.yml` → `https://download.deepseek.com/dsh-desk/feeds/mac-arm64/`，频道 `nightly`，清单 `nightly-mac.yml`（`latest-mac.yml` 不存在，404）。
- 下载包名形如 `deepseek-harness-<版本>-mac-arm64.zip`；**下载后用清单里的 sha512 校验**再替换。
- **签名团队 ID 固定为 `NAN929V4UM`**（Notarized Developer ID）。换 App 后必须复核签名仍是这个团队，
  不一致就停下问人——那是供应链风险的信号，不是「新版本换了证书」：
  ```bash
  codesign -dv --verbose=2 "/Applications/DeepSeek Harness.app" 2>&1 | grep -i "TeamIdentifier\|Authority"
  ```
- 桌面壳与 npm 全局 CLI 是**两套东西**，升级要分开做：App 内置一份 dsh CLI，`~/.local/node/bin/dsh` 是另一份。
  版本要分开查：App 看 `Contents/Resources/app.asar` 内 `dsh/package.json`（或 `Contents/Info.plist` 的 `CFBundleShortVersionString`），
  全局 CLI 看 `dsh --version`。
- **致命坑：不要从会话内部杀 App。** 会话就住在 App 里（`dsh-desktop-host` 是它的子进程），从会话里 `kill` 进程 / `osascript quit` 会连带杀掉发起升级的 agent 自己。
  正确做法：把 App 退出交给用户（Dock 右键 → 退出，或 `⌘Q`），退出后由用户在 Finder 里拖入新 App；或由 agent 在**用户确认 App 已退出**后再做 `ditto` 替换。
- 用户数据（`~/.dsh/`、`Library/Application Support/@deepseek-ai/dsh-desktop`）在 App 外，换 App 不会丢；插件在 `~/.dsh/profiles/desktop`（`package.json` / `cordis.patch.yml` / `pnpm-lock.yaml`），升级前先备份这三份。
- GUI 端口**不是固定 3080**，每次启动可能随机；以运行时上下文里的 Web GUI URL 为准，别硬编码端口。
- 升级前备份到 `~/dsh-backup/<时间戳>/`（旧 App 副本 + profile 三件套）。
