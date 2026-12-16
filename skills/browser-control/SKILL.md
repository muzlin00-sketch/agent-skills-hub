---
name: browser-control
description: 用本机浏览器栈打开网页、读页面、点按填表、截图与复用登录态；按任务分流到 agent-browser CLI（读内容最省 token）或 Playwright MCP（交互、多标签、storage），并核对版本、产物目录与凭据落盘。需要驱动真实浏览器做抓取、自动化操作、登录态复用或性能排查时使用；只要网页正文用 web_fetch 就够。
scope: universal
---

# 浏览器控制【Windows】

本条命令、路径与 profile 位置都按本机 Windows + Edge 写；换系统或换浏览器要重新对本机事实，不要照抄。

## 铁律：后台静默，不抢焦点

用户可能正在用这台机器（打游戏、看视频、开会）。**任何浏览器调用都不许把窗口弹到他前台、抢走焦点。**

- **默认无头**。MCP 启动参数已带 `--headless`（定义在 `~/.dsh/cordis.patch.yml`，改后需重启 DSH）。自己起浏览器时**显式写** `chromium.launch({ headless: true })`；禁止 `headless: false`、`--headed`、`channel: 'msedge'` 的有头启动。
- **无头缺某能力时打桩，不要退有头**。最常撞的是真实 Fullscreen API（无头下 `requestFullscreen` 直接 "not granted"）：用 `page.addInitScript()` 自己实现 `document.fullscreenElement` / `requestFullscreen` / `exitFullscreen` 并维护状态，然后断言我们的代码是否按预期调用。报告里必须写明「这是桩，不是真实能力」，真机再验的部分单独列。
- **真必须有头时**（验证码、风控页、必须肉眼看的画面）：① 先在汇报里说明为什么无头不行；② `--window-position=-10000,-10000` 离屏 + `Start-Process -WindowStyle Minimized`；③ 跑完立刻 `browser.close()` 并清残留。默认不做，不要拿它当省事手段。
- **判据**：跑完一次浏览器验证，用户正在用的窗口不应失焦。

先分流，不要一律走最贵的那条路。同一页面（news.ycombinator.com）实测：`browser_snapshot` 约 4.8 万字符，agent-browser `snapshot` 2.7 万、`snapshot -i` 1.5 万、`read` 0.4 万。

| 任务 | 走哪条 |
| --- | --- |
| 读正文、列表、文章 | `agent-browser read`；需要元素定位再 `snapshot -i` |
| 点按、填表、多标签、上传、拖拽、等元素 | Playwright MCP `browser_*` |
| 已登录的抖音 / 小红书会话 | MCP 持久 profile；CLI 用 `--state` 或 `--profile` 桥接 |
| 性能、网络瀑布、console 源码映射 | `chrome-devtools` CLI，用完 `stop`（命令模板见对应 CLI 帮助与当前版本） |

## agent-browser（CLI，以读为主）

1. `agent-browser open <url>` 后按需取：`read`（正文纯文本）→ `snapshot -i`（可交互元素 + `@ref`）→ `snapshot`（完整 a11y 树）。
2. 动作按 ref：`click @e3`、`fill @e2 "..."`。导航或 DOM 变动后 ref 失效，重新 snapshot 再取。
3. 本机没装 Chrome，agent-browser **必须**知道 Edge 在哪，否则报 `Auto-launch failed: Chrome not found`。省事做法是走包装脚本（已固定 Edge 路径和默认 profile）：
   `pwsh -NoProfile -File ~/.agents/skills/browser-control/scripts/ab.ps1 open https://example.com`
   手写命令时，环境变量和命令**写在同一条** pwsh 里（每次 pwsh 都是新进程，上一条的 `$env:` 不继承）：
   `$env:AGENT_BROWSER_EXECUTABLE_PATH="${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"; agent-browser open <url>`
   也可以在每条命令上带 `--executable-path "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"`。用户级环境变量已写入，但 DSH 要重启才继承。
   profile 用 `%LOCALAPPDATA%\agent-browser-profile`（以实际生成目录为准），不要指向 MCP 的 profile 目录。
4. 大页面收窄输出：`--max-output <chars>`、`snapshot -d <深度>` / `-s <选择器>` / `-c`。
5. **2026-11-22 起本机冷启动失效**：Edge 157 不再写 `DevToolsActivePort`，`ab.ps1` 与裸跑都会快速报 `Chrome exited early ...`（快速失败，不挂死；`--no-sandbox`、升级 0.41→0.43 均无效）。要用 CLI 就先手动以可调试端口启动 Edge 再 `agent-browser connect <port>`；日常读正文优先 `web_fetch` 或 Playwright MCP。

## Playwright MCP（交互与登录态）

1. 定位优先 `browser_find`（可带 `maxResults` 与 `filename`），长列表不要拉全量 `browser_snapshot`。
2. 大快照用 `filename` 落盘后按需 `grep`，避免整棵树进上下文。
3. 登录态导出用 `browser_storage_state` 到受控目录，用完删除；`browser_cookie_*` 会把真实会话值写进会话记录，非必要不要 dump。
4. 需要第二份账号时用 `browser_tabs` 的 `isolatedContext`，不要复制 profile 目录。
5. 同一个 `--user-data-dir` 不能被两个浏览器同时占用：CLI 与 MCP 二选一，或走 storage-state 桥。

## 并发与清理（多窗口 / 多子代理，必守）

同一台机器上常常有多个窗口、多个子代理同时用**同一个** Playwright MCP 浏览器。每个 `isolatedContext` 在屏幕上就是一个窗口，不回收会越积越多（实测一晚上 58 个 context / 110 个 page，112 个渲染进程）。规则：

1. **先查再开**：动手前 `browser_tabs list`。已有同一站点、同一登录态的标签页就**复用它**；只有需要干净登录态、不同账号或隔离 storage 时才开新的 `isolatedContext`。
2. **一个任务一个 context，任务结束就关**：收尾时用 `browser_tabs close` 关掉自己开的那个（先 `list` 拿到索引，**从大索引往小关**，否则索引会漂）。别指望下一个窗口替你收。
3. **命名可辨识**：`isolatedContext` 用 `<任务名>-<日期>`（如 `scrollcue-fix-1112`），便于别人判断"这个还能不能复用/能不能关"。
4. **不留常驻无头实例**：一次性脚本不要 `--remote-debugging-port=9222` 常驻；要跑无头就用 MCP 现有 context，或在脚本里 `chromium.launch()` + 结尾 `browser.close()`。父进程已退出的无头浏览器属于无主残留，按第 6 条清。
5. **不并行抢同一标签页**：MCP 的"当前标签页"是共享状态，别的窗口一 `browser_navigate` 就会把你的页面换走。要在别人也在用的浏览器里做验证，就自己开 `isolatedContext` 并在脚本里显式 `newContext()`/`close()`，别依赖"当前页"。
6. **残留清理**（只清无主的，别动用户自己的浏览器）：
   - 进程侧：主进程（命令行不含 `--type=`）的**父进程已 GONE** 才可 kill；`--user-data-dir` 指向 `%TEMP%\playwright_chromiumdev_profile-*` 或一次性名字的，删前确认没有存活浏览器占用同一目录；
   - 目录侧：删 `%TEMP%\playwright_chromiumdev_profile-*` 里**未被存活进程引用**的那些（实测清掉 78 个无主目录释放约 445 MB）；
   - 用户自己开的 Edge/Chrome（无 `--user-data-dir` 或指向默认 User Data）**永远不杀**。

## 录屏（recordVideo）

用 `browser.newContext({ recordVideo })` 录真实操作时，**每一次录制都是一棵独立的浏览器进程树**，不 close 就是几十个进程留在内存里，整台机器会变卡（实测一晚累积 126 个 msedge/chrome 进程、10.2 GB，用户直接感知为"电脑好卡"）。四条硬规则：

1. **一次只开一个录制 context**，串行录，不要并行铺开。
2. **单次录制控制在 45 秒内**。MCP 工具调用本身有超时，超时后 `ctx.close()` 根本执行不到，视频落盘为 0 字节、进程也留住了。长流程拆成两段录。
3. **`ctx.close()` 放在 `finally` 里**，并在 close 之后校验产物：`await video.path()` 拿路径再 `stat` 大小，**0 字节就是失败**，别当成录成功了往下走。
4. **录完立刻核进程**，不只核文件：
   ```powershell
   Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" |
     Where-Object { $_.CommandLine -match "ms-playwright|--remote-debugging-pipe|playwright_chromiumdev_profile" } |
     Select-Object ProcessId, @{n='Start';e={$_.CreationDate}}
   ```
   该列表应为空。有残留就走下一节的清理（只杀命令行带 Playwright 标记的，用户自己的 Edge 永远不碰）。

录制模板（照抄结构，别省 `finally`）：

```js
const ctx = await page.context().browser().newContext({
  viewport: { width: 1920, height: 1080 },
  recordVideo: { dir, size: { width: 1920, height: 1080 } }
})
const p = await ctx.newPage()
const v = p.video()
try {
  // …操作，长时间等待 45 秒内必须结束
} finally {
  await ctx.close()          // 只有这一句才会把 webm 落盘
}
const vpath = await v.path() // close 之后才拿得到
```

> 竖屏录制（移动端适配）用 `viewport:{width:390,height:844}` + `deviceScaleFactor:2` + `isMobile:true`，`recordVideo.size` 同步给 390×844；转码时 `scale=780:1688` 才是 2 倍清晰度。

## 验收与核对

- 动作结果以页面实际状态为准（截图、`get url` / `get text`、关键元素出现），不看工具返回的“成功”字样。
- 出现验证码或风控页不等于配置错误：先换**离屏有头**（见「铁律」节，`--window-position=-10000,-10000` + 最小化）+ 真实 profile 判断，再决定是否继续。
- 版本、运行参数、产物目录只读核对：`pwsh -NoProfile -File ~/.agents/skills/browser-control/scripts/verify-browser-stack.ps1`（Windows）。

背景与踩坑以本机当前版本、实际启动参数与实测结果为准。
