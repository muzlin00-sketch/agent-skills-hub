# DSH 插件与配置同步基线

本目录是 DSH（DeepSeek Harness）桌面 profile 的跨设备可移植插件基线，只做三件事：登记用户额外安装的第三方插件、提供脱敏的本机覆盖模板、保存少量自研或自定义改动插件的干净源码。

> **边界：官方内置插件随 DSH 自身更新，无需纳入本清单；本目录只同步用户额外安装的第三方插件地址与自定义改动源码。**

多数第三方或独立插件只登记安装标识（npm 包名与参考版本）或仓库地址，不复制 `node_modules`、独立仓库源码、语音包或大体积资源。只有自研、有自定义改动且没有独立上游托管的插件，才把干净源码放入 `plugins/`。

## 目录结构

```text
dsh/
├── README.md                       # 本说明
├── plugins.manifest.json           # 单一数据源：npm / Git / 自定义插件登记
├── cordis.patch.template.yml       # 脱敏的本机补丁模板（含按机覆盖占位区）
└── plugins/
    └── subagent-model-gate/        # 自定义插件干净源码
        ├── index.js                # 插件入口
        ├── README.md               # 语义、验证与回滚说明
        ├── extract-runtime.mjs     # 从本机 app.asar 提取测试运行环境
        └── test/*.mjs              # 4 个测试文件；test/runtime/ 不入库
```

## 文件职责

- **`plugins.manifest.json`**
  - `npmPlugins`：10 个第三方 npm 包，记录精确包名、参考版本、用途、安装方式，以及是否列入基线 profile bundles。
  - `gitPlugins`：独立仓库维护的插件。`dsh-whale-widget` 只登记仓库地址与 `link:<本地克隆路径>` 挂载方式，不复制其源码、语音包或资源。
  - `customPlugins`：随本仓同步的自定义插件。`subagent-model-gate` 是宿主侧子代理选模闸门，默认停用，入口为 `dsh/plugins/subagent-model-gate/index.js`。
  - `referenceVersion` 是基线机器的参考版本，不是跨设备强制锁定；新设备可安装同版本或与当前 DSH 兼容的版本。基线里 `dsh-ops` 只在依赖中声明、未列入 profile bundles，按需决定是否启用。
- **`cordis.patch.template.yml`**
  - 它是一份**合并参考**，不能整文件覆盖本机 `~/.dsh/profiles/desktop/cordis.patch.yml`。
  - 保留可移植的通用界面偏好、第三方插件启用行、通用搜索组合，以及模型 provider、权限预设、子智能体选模、远程访问/受信任 Host、`pwsh-sandbox` 路径等按机覆盖的占位区。
  - `<DSH_HUB_DIR>` 替换为本仓在目标机器上的实际绝对路径；`<LOCAL_CLONE_DIR>`、`<MODEL_PROVIDER_ID>`、`<TRUSTED_HOST>` 等同理。所有占位符都只在目标机器替换，真实值不入库。
  - patch 层的 `config` 是**整段替换**而非深合并：保留某行时，按该机器实际配置把整行抄全。
  - 搜索组合中 `searchProvider: modsearch` 由 `@liustack/modsearch` 注册，`fetchProvider: fs-quality-fetch` 由 `dsh-free-search` 注册；停用或卸载其中任一插件前，先调整或删除模板里的 `web` 行，避免指向未注册的 provider。
  - 远程访问占位区提醒：`remote-web-ui` 的 `trustedHosts` 与宿主 `connection`（`@deepseek-ai/dsh-client-connection`）的 `trustedHosts` 必须列同一组本机地址，缺一处就可能 403；具体地址与配对参数只写本机配置。
  - `subagent-model-gate` 的 insert 行默认 `disabled: true`，日志默认写在 `index.js` 同目录的 `gate.log*`；需要启用时保持日志在仓库外，或在配置里用 `logFile` 指向本机运行目录。
- **`plugins/subagent-model-gate/`**
  - 自研插件源码与测试。默认停用（基线采用「继承父模型」模式）。设计语义、验证步骤与回滚方式见目录内的 `README.md`。
  - 只有确实要按「设置 → 插件 → 子智能体 → 模型选择」的勾选清单强制校验每次子代理派发与续聊时，才把模板里的 `disabled` 改为 `false` 并重启 DSH。配套的 `subagent-model-selection-settings` 开关由本机设置页维护。
  - 运行产生的 `gate.log*`、以及测试运行环境 `test/runtime/` 不入库。

## 新设备接入

1. **取仓库、备份本机配置**：把本仓克隆到本机目录（即 `<DSH_HUB_DIR>`）；确认 DSH 桌面版已初始化，并备份 `~/.dsh/profiles/desktop/package.json` 与 `~/.dsh/profiles/desktop/cordis.patch.yml`。
2. **安装 npm 插件**：按 `npmPlugins` 安装需要的包（`dsh-ops` 等当前不用的可不装）。两种方式任选：
   - 在 DSH 里调用 `plugin_manager`（`action: "install_bundle"`，`target` 为 `<包名>@<参考版本>`），或用桌面端插件管理器安装；
   - 在 DSH 退出后执行 `dsh plugin --profile desktop add --save-exact <包名>@<参考版本>`，并把包名加入该 profile `package.json` 的 `dsh.profile.bundles`。

   装完回读 `package.json`，确认依赖与 profile bundles 都符合预期。桌面版正在运行时优先走插件管理器，避免与运行中的宿主争用 profile。
3. **挂载 Git 插件**：按 `gitPlugins` 的 `repo` 地址把独立仓库克隆到本机任意独立目录 `<LOCAL_CLONE_DIR>`，再以 `link:<LOCAL_CLONE_DIR>` 作为安装 spec 挂载（`plugin_manager` 的 `install_bundle`，或在依赖中写 `"dsh-whale-widget": "link:<LOCAL_CLONE_DIR>"` 后把 `dsh-whale-widget` 列入 profile bundles）。不要把它拷进本仓。
4. **合并补丁模板**：以本机现有 patch 为底，只把模板里需要的条目合并进去；把用到的占位符替换为目标机器的真实值。模型 provider、权限预设、子智能体选模、远程访问与受信任 Host 等占位区按需取消注释，凭据只放本机凭据库或本机环境。合并后先做 `--dump-config` 校验，再按当前平台方式重启（校验与安全重启流程见 `../skills/dsh-platform/SKILL.md`；桌面 profile 被运行中的应用独占时，不要直接再启动一个桌面实例）。
5. **可选：启用自定义闸门**：默认保持模板里 `subagent-model-gate` 的 `disabled: true`。确认需要后，把 `<DSH_HUB_DIR>` 换成实际路径、把 `disabled` 改为 `false`，重启 DSH；若同时启用「子智能体 → 模型选择」开关，闸门才会参与校验。
6. **验证**：确认 DSH 正常启动、已装插件按预期出现，搜索与抓取可用。启用闸门的机器按 `plugins/subagent-model-gate/README.md` 的加载与验证步骤核对运行日志和实际路由。

## 自定义插件测试

```powershell
Set-Location plugins/subagent-model-gate

# 只跑不依赖宿主运行环境的单测（无需 test/runtime）
node --test test/gate.test.mjs

# 真实依赖用例需要先从本机 DSH 的 app.asar 提取运行环境（结果不入库）
node extract-runtime.mjs "<DSH_INSTALL_DIR>/resources/app.asar" "test/runtime/node_modules"

# 四个测试文件全部运行
node --test
```

测试运行环境与日志可能由 `extract-runtime.mjs` 和运行时重新生成本地文件，二者都不要提交。

## 什么不入库

- 任何密钥、令牌、cookie、口令或凭据文件，以及真实邮箱等个人身份信息。
- 含用户名或盘符的本机绝对路径、内网地址、私有组网域名、私有或公网服务域名，以及各类本机连接/覆盖地址字段的真实取值。
- 会话、运行日志、截图、构建产物与测试运行环境（如 `node_modules`、`test/runtime/`、`gate.log*`）。
- 第三方包的依赖树与源码副本、独立仓库的整仓拷贝、语音包等大体积资源。
- 未经授权同步的本机维护副本。

提交前应对 `dsh/` 全目录做敏感词与路径扫描，确认无真实凭据、个人路径、内网地址或私有域名；同时确认没有上述运行产物混入暂存区。
