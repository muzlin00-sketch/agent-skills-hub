# subagent-model-gate

Host-side gate that keeps every subagent on a route checked in **设置 → 插件 → 子智能体 → 模型选择**
(`@deepseek-ai/dsh-tool-subagent` 的 `subagentModelSelection` 服务), instead of silently
inheriting the main session's model.

> **运行状态（2026-11-12 14:14 起）**：**已停用**。`cordis.patch.yml` 的 insert 置
> `disabled: true`，HMR 已热卸载（`gate.log` 有 `unmount`，无需重启 DSH）。
> 用户改走「继承父模型」模式：官方试点开关 `subagent-model-selection-settings.config.enabled`
> 同时为 `false`，子代理省略 `provider/model` 即继承父会话路由。实测子代理实际路由
> `api12/deepseek-v4.1-flash`，闸门不再参与。
>
> 为什么整块摘掉而不留作 `optout`：开关关闭后闸门只剩 `optout` 日志（不拦截），但日后一旦
> 重新勾选并打开开关，它会静默复活 `CHOOSE_EXPLICITLY` 拦截——正是本次踩的坑。
> 代码、测试与备份仍在本目录；恢复 = 删掉 insert 里的 `disabled: true` 并把开关打开。
> 原有验证步骤见 [加载与验证](#加载与验证需要重启)；注意“改 patch 必须重启”已被证伪：
> HMR 会监听 profile patch 并热重组组合（本轮 14:14:19 改文件、14:14:21 出现 `unmount`）。

## Why

`@deepseek-ai/dsh-tool-subagent` 0.2.2-rc.1 只在模型显式传 `provider`/`model`/`reasoning_effort`
时才校验勾选清单：

```js
function assertAllowedModelSelection(policy, parentOptions, requested, request) {
  if (!hasDelegationModelRequest(request)) return;   // <-- omission skips the allowlist
  ...
}
```

省略这些字段的派发会继承父会话路由，而 `subagent_fork` / `workflow` 根本没有 provider/model 参数。
本插件把所有后端都会经过的接缝补上校验。

## Rule — creation (`startActivation`)

| selection | backend can switch | checked list | outcome |
|---|---|---|---|
| explicit `provider`+`model` | yes | contains the route | pass through |
| explicit `provider`+`model` | yes | does not contain it | reject, list the allowed routes, never substitute |
| only `provider` or only `model` | any | any | reject (it would fall back to inheritance) |
| omitted | yes | exactly 1 route | child is pinned to that route |
| omitted | yes | more than 1 route | reject, ask for an explicit choice |
| omitted | yes | 0 routes, switch on | configuration error pointing at the settings page |
| omitted | **no** (route-locked) | seed records a checked route | pass through untouched |
| omitted | **no** | seed records an unchecked route | reject: the child would really run on it |
| explicit ≠ seeded route | **no** | any | reject: that route could not take effect |
| omitted | **no**, but no seed | 1 route / explicit | pinned: with an empty seed the creation options really decide |
| any | any | settings service missing / unreadable | reject (`POLICY_UNAVAILABLE` / `CONFIG_ERROR`) |
| any | unknown backend (`getProvider` throws/undefined/no declaration) | any | reject (`BACKEND_UNKNOWN`), never fail open |
| any | any | switch off (`enabled:false`) | no enforcement (explicit opt-out, logged) |

## Rule — continuation (`send_message` / UI prompt / cold resume)

Continuations never start an activation, so they get their own check against the route the child
will *really* run on:

| target | route source | outcome if unchecked |
|---|---|---|
| live child | `agent.model.current()` (pending ?? lastUsed ?? creation options) | message rejected (`NOT_ALLOWED_CONTINUATION`) |
| evicted child | persisted `modelSelection` projection, else `subagent/descriptor` | message rejected (`NOT_ALLOWED_CONTINUATION`) |
| target that cannot continue at all (one-shot / no descriptor) | — | left to the runtime's own `NOT_RESUMABLE` rejection |
| route unreadable (no `sessionQuery`, torn log, no selection) | — | rejected (`UNKNOWN_ROUTE`), never assumed |
| child → direct parent | not a delegation | delivered untouched |
| switch off | — | delivered, logged as `optout` |

The resolved route is never rewritten for a continuation: a cold resume reuses the durable
descriptor, so the only honest options are "allow" and "reject with an explanation".

## Seams

- `ctx.subagents.startActivation(spec)` — the one place every **creation** funnels through
  (`SubagentRuntime.startActivation` → `manager.startLocal` → `resolveChildAgentOptions` →
  `agents.create`). It runs before `resolveChildAgentOptions` reads `spec.request.agentOptions`,
  which is why the gate can pin a route there; the provider hook (`prepareContinuable`) runs too
  late for local starts.
- `ctx.subagents.sendMessage(sender, targetId, content, options)` — the real `send_message` tool
  calls exactly this.
- `ctx.subagents.prompt(request, signal)` — the UI/remote path
  (`deliverSubagentPrompt` → `deliverToChild` → `coldResume`). The remote face resolves the
  implementation on the live service at call time, so a decoration on the instance is on the path
  the UI takes.

Not wrapped (documented scope): the symbol-keyed `[Symbol.for('dsh.subagent.deliverPrompt')]`
internal host adapter (no caller in the shipped app — `prompt` is the only shipped path into it),
and `queuePrompt`/`steerPrompt`, which are manager methods reached through those seams.

## How the decoration is installed

cordis 4.1 does not hand out the service object. `getTraceable()` builds a **new tracing Proxy on
every read** (`ctx.subagents !== ctx.subagents`) and wraps every function read in a fresh
shadow-method Proxy, so identity through it is never stable:

```
ctx.subagents.startActivation !== ctx.subagents.startActivation     // always true
```

The gate therefore never decorates the proxy. It resolves the raw instance once and decorates
that:

1. `rawOf(value)` — one unwrap through `Symbol.for('cordis.original')`, the escape hatch
   `createTraceable()` returns for exactly this purpose. A value that exposes no original, or
   whose original is itself another tracing layer, is *not* usable: one unwrap must reach the
   registered instance, and the gate refuses instead of guessing.
2. `decorationTarget(value)` — the resolved instance must not already carry
   `Symbol.for('dsh.subagent-model-gate')` and must have a callable `startActivation`. No write
   happens before this point.
3. `decorate()` — writes the three wrappers **and** the install marker inside one `try`, then
   verifies twice: `raw[key] === wrapper`, and the context's own resolution
   (`Reflect.getOwnPropertyDescriptor(ctx.subagents, key).value === wrapper`). Any failure runs
   `releaseState()` and rethrows, so a half-mounted service is impossible.
4. `record({event:'mount', fingerprint, methods})` — only after the payload above succeeded.

`apply()` throws on failure. The gate fiber then ends FAILED and `mount-failed` is in the log; the
`subagents` service keeps working undecorated. It never fails open and never leaves a wrapper
behind.

### Single install, cordis owns the lifecycle

There is no counting, no reuse, no takeover and no service watcher. The plugin declares
`inject = ['subagents']`, so cordis itself unloads the fiber when the implementation goes away
(the disposer restores the methods it still owns) and re-applies it when another instance is
provided. A second install on an instance that still carries the install marker is refused
(`MOUNT_ALREADY_INSTALLED`) rather than wrapping on top of itself.

Restoring is exact: a seam that was an own property of the instance gets its previous value back,
a seam inherited from the prototype is deleted again. If something else replaced a seam in the
meantime, that seam is left alone and listed in the `unmount` line (`overlaid: [...]`) — the gate
does not overwrite another plugin's wrapper.

## Audit log

One JSON line per event to `gate.log` beside `index.js` (or `config.logFile`), rotated at 1 MiB;
no prompt body, no credentials, session ids truncated to the last 8 characters.

| event | when | key fields |
|---|---|---|
| `mount` | the install was written **and verified** | `fingerprint`, `methods` |
| `mount-failed` | the install refused or rolled back | `code`, `message` (gate message only) |
| `unmount` | the fiber unloaded and the seams were restored | `overlaid` (seams someone else had replaced) |
| `attempt` | after the route decision, **before** the runtime starts | `backend`, `probe`, `kind`, `route`, `changed`, `inherited`, `seedless`, optional `currentRoute` |
| `activated` | only after `startActivation` resolves | `backend`, `child` (id tail) |
| `failed` | the runtime rejected after an attempted activation | `backend`, `code`, `name`, `gate` |
| `reject` | the gate itself rejected a creation | `backend`, `probe`, `code`, `message` |
| `policy-error` | the settings read threw / returned garbage | `code`, `message` |
| `optout` | `enabled:false` | `backend` or `kind` |
| `continue` / `continue-reject` / `continue-skip` / `continue-failed` | continuation | `kind`, `child`, `route`, `source`, `code` |
| `skip` | no delegating parent (non-standard call) | `reason` |

An `activated` line means "the runtime accepted the activation". It does **not** prove the route
the child ran on — that evidence is the child's own `request/header`. A `route` in `attempt` is the
gate's resolution, not a measurement. `mount` is the only line that proves this build is loaded:
it carries the fingerprint of the code that installed it.

## Fail-safe boundary and dependency risk

The gate depends on one private cordis contract: **`Symbol.for('cordis.original')` on a traceable
value returns the underlying instance** (`@deepseek-ai/cordis` 4.1 `createTraceable()`; the symbol
is `symbols.original`). Everything else uses documented service APIs.

If that contract changes, or if the host puts another tracing layer between the context and the
instance, `rawOf()` reports the reason (`no-cordis-original`,
`cordis-original-is-another-traceable-layer`, …) and `apply()` fails with `code: MOUNT_TARGET`
before writing anything: enforcement is absent and visible, never silently degraded to "looks
installed". The failure mode is the safe one — subagent delegation behaves exactly as the shipped
package does, and `gate.log` says why.

Two smaller assumptions, both verified by `test/cordis-mount.test.mjs` against the real packages:

- the wrappers must not read `ctx.subagents` at call time. A failed or unloaded gate fiber cannot
  resolve its own injected service (`cannot get required service "subagents" in inactive
  context`), so the wrappers close over the raw instance captured at mount, and
  `probeRouteOwnership(service, backend, parent)` takes the service instead of a context.
- the instance keeps inherited methods on its prototype, so own-property wrappers are removed
  with `delete` on unmount.

## Tests

```powershell
node --test test/gate.test.mjs            # 68: A resolution, B mount, C seed/route-locked, D continuation, E lifecycle/fail-safe/audit
node --test test/cordis-mount.test.mjs    #  6: real cordis 4.1 + real SubagentRuntime (mount, fingerprint, pinning, service replacement, dispose, no-raw fail-safe)
node --test test/real-settings.test.mjs   #  5: the real host settings service
node --test test/real-tool.test.mjs       # 16: the real dsh-tool-subagent + subagent-control tools, both real in-process backends
```

`node --test` (all four) is the gate to accept a change.

`test/runtime/` holds the real packages extracted from the installed `app.asar`; the two real-*
suites and `cordis-mount` skip when it is absent. Regenerate it with the checked-in regenerator
(kept at the plugin root, not under `test/`, so `node --test` does not treat it as a suite):

```powershell
node extract-runtime.mjs "<…>\DeepSeek Harness\resources\app.asar" test/runtime/node_modules
```

`gate.test.mjs` runs the real `apply()` on a stand-in host whose `ctx.subagents` mimics cordis's
tracing proxy (a fresh Proxy per read, `cordis.original` returns the raw instance) and whose other
services are documented at the top of the file. `cordis-mount.test.mjs` is the suite that runs the
same contract against the real cordis and the real `SubagentRuntime`: it stubs only the unrelated
services (the settings list and the SubagentManager that materializes Agents/Sessions), so
`startActivation`, `getProvider`, `assertCapabilities` and the exact-live-parent check are the
shipped implementation.

## 加载与验证（需要重启）

插件是普通 ESM 模块，宿主按 URL 缓存 import，`cordis.patch.yml` 也只在启动时读取一次。
因此：**改代码或改 patch 之后必须重启 DSH**，热路径没有别的可靠加载方式。

1. `~/.dsh/profiles/desktop/cordis.patch.yml` 末尾的 insert 块 `disabled: true` 删掉（启用点只有这一处）。
2. 重启 DSH。
3. 验证（按顺序）：
   1. `gate.log` 出现新的 `mount` 行且带 `"fingerprint"` 字段——证明确实是新模块装上了；
      若看到 `mount-failed`，看 `code`（`MOUNT_TARGET` = 拿不到原始实例，见上文风险）。
   2. 系统提示里出现 “Subagent model gate (host-enforced, not a suggestion)” 段落。
   3. 派发一次普通 `subagent`（省略 provider/model）→ 日志应是 `attempt` 后跟 `activated`，且
      `route` 为唯一勾选项；取消勾选后再派发 → `reject/NOT_ALLOWED`，运行时未启动。
   4. 派发一次 `subagent_fork` → `attempt` 行应带 `probe:"seed"`；若父会话上一轮路由未勾选则
      `reject/NOT_ALLOWED`。
   5. 对一个已存在子代理发 `send_message`（其当前路由未勾选）→ `continue-reject`，消息未送达。
   6. 对照子代理会话里的 `request/header`：这才是实际执行路由的原始证据。

## Rollback

- `backup-20261111-1914/` 是这一轮改动前的完整副本（`index.js`、`README.md`、`gate.log`、
  `cordis.patch.yml`，以及 `test/` 下三个测试文件的 `.bak` 副本——加 `.bak` 是为了不让
  `node --test` 把备份当成测试再跑一遍）。回滚 = 用备份覆盖回去，重启 DSH。
- `backup-20261111-002101/` 只保留更早的 `index.js` 与旧 `gate.log` 作对照。
- 停用而不删块：给 insert 加回 `disabled: true`，重启 DSH。设置页关掉开关也会让闸门变成明确
  opt-out（记录 `optout`），不需要改文件。
- 历史日志在 `gate.log.20261111-archive`（三轮 schema 混在一起，仅供追溯，不要再往里写）。

## Known limits / scope

- **UI 手动改模型**：用户可以在会话里手动切换模型，这条路径不经过 `startActivation`。闸门能保证的是
  「每次派发/续聊入口按将被使用的路由校验」，不能声称「所有子请求都被强制在勾选路由上」。运行中的
  一轮不会被打断；已取消勾选的路由要等下一次续聊/派发才会被拒绝。
- **冷恢复的 descriptor**：`coldResume` 只从持久化 descriptor 重建选项，且会话自己的 `modelSelection`
  会覆盖它；闸门按同一优先级读（投影 → descriptor）再决定放行/拒绝，不改写。
- 已取消勾选后再用 `send_message` 会拒绝；想继续必须重新勾选该模型，或新建子代理。
- 从 UI 往子会话发消息走的是 `subagents.prompt`（远程接口）。闸门在 `prompt` 之前拒绝时抛出的是
  普通 `GateError`，远程层会包成 `gateway/internal` 并把闸门的说明放进 message；它不会变成
  `subagent/*` 的专用错误码（那套码表是封闭枚举，伪造标记风险更大）。要结构化错误码需要改官方包。
- 冷恢复按 `modelSelection` 投影 → descriptor 的顺序取路由；投影存在但为 `null` 时才回退 descriptor。
  descriptor 版本高于闸门认识的 v3 时按 `UNKNOWN_ROUTE` 拒绝，而不是当“不可续聊”放过去。
- 官方工具在会话创建时快照允许清单（`subagent/model-selection-policy` 写一次），会话中途新勾选的
  模型对显式选择要等新会话；闸门无法绕过（官方校验先跑）。取消勾选立即生效（闸门读实时清单）。
- `provider`/`model` 只给一个仍按 `INCOMPLETE_ROUTE` 拒绝；不存在“只给 provider 让它继承 model”的
  模糊路径。
- 装饰是对**活实例**打 own property：如果将来有别的插件也在同一个实例上包装这三个方法，闸门的
  校验会发现并在 `unmount` 里报告 `overlaid`，但不会替它做交接。
