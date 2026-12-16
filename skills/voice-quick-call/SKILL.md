---
name: voice-quick-call
description: 语音调用与批量生产。若目标是某个业务平台，配音必须走该平台自己的配音接口（与前端配音页同一接口，端点与鉴权见该平台项目正本）；本技能 worker 只用于无平台接入的独立音频生产，默认走已配置的远程推理节点（按本机配置 endpoints.* 解析），不可达时回退本机；提供克隆音色、语音转写（默认远程节点，可回退本机）、参考音构建、音频分析和本机 worker 管理。用于单句与批量配音、转写和语音排障。
scope: universal
---

# 语音 API 与本机调用

环境依赖：可选远程推理节点（换环境即失效；本机不依赖此项也可运行）

**要先分流选引擎**，选错了后面全是白工：

- 中文克隆、八维情绪向量控制、平台配音页那套 → 本技能（IndexTTS2）
- 要设计一个现在不存在的声音、配日韩英语或做跨语言克隆 → 使用本机已配置的对应多语言语音模型；本机未安装时先说明缺口，不自动访问远端。

**定版之后一律走克隆，不要用文字描述逐句生成**——描述接口每次重新采样，整集几十句下来音色会飘。这条对两个引擎都成立。

统一入口 [tools/voice/scripts/voice.mjs](../../tools/voice/scripts/voice.mjs)。**默认走已配置的远程推理节点**（按本机配置 `endpoints.*` 解析）：`auto` 先探活远程推理节点，可达即用；不可达且允许回退时走本机。`--backend local` 强制本机。
远程推理节点为配置键 `endpoints.compute.url`（Gradio 接口，上传参考音/下载成品；IP 与端口写在本机配置 `~/.agents/config/local.json`，取值用 `node ~/.agents/tools/lib/tool-paths.mjs get endpoints.compute.url`）。`auto` 默认指向它；`--backend remote` 强制远端（失败即报错，不静默回退）；`--backend local` 强制本机。地址优先级 `--server-url` > `TTS_SERVER_URL` / `INDEXTTS2_SERVER_URL` > 内置默认地址。
探活不可达时可回退本机（回退前不提交任务）；参数、鉴权、协议错误或提交后失败直接报告，不自动重投。`status` 默认同时报远程推理节点与本机状态。音频指标分析与参考音构建走本机脚本；转写（ASR）在远程推理节点可达时优先走其转写服务，不可达或不可用时走本机 `voice.mjs asr`（见末节）。

## 先判断：这次该走平台还是走本机

- 任务是给某个业务平台产出内容，或用户提到该平台/线上功能（如宣传片里要用平台的配音），配音**必须走平台自己的配音接口**，与前端配音页同一接口；端点与鉴权见该平台项目正本，本技能不写死；不要用本技能 worker 代替。
- 本技能 worker 只用于没有平台接入的独立音频生产、批量试音与参考音工程。
- 走平台时不要停/起本机 worker、不要查显存、不要在本机起 7860 服务：平台后端自己调度到已配置的推理节点（配置键 `endpoints.compute`，IndexTTS2 Gradio），不占本机 GPU，也不会与平台调度抢卡。
- 平台接口报「上游不可用」时，先按平台侧判定（参数分支写错 vs 真宕机），不要转去起本地服务；情绪控制方式与字段先按 [voice-direction](../voice-direction/SKILL.md) 定好再提交。
- 本节只界定平台接口与本技能 worker 的分工；本技能自身调用默认走已配置的远程推理节点。

## 路由

以下命令以本技能目录为工作目录；从其他目录调用时使用脚本完整路径。

```powershell
node ~/.agents/tools/voice/scripts/voice.mjs --help
node ~/.agents/tools/voice/scripts/voice.mjs status
node ~/.agents/tools/voice/scripts/voice.mjs chars
node ~/.agents/tools/voice/scripts/voice.mjs tts --ref "<参考音目录>/voice.wav" --text "台词" --out "<输出目录>/out.wav"
node ~/.agents/tools/voice/scripts/voice.mjs tts --char 角色 --emo 情绪 --text "台词" --vec "calm=0.5,depressed=0.2"
node ~/.agents/tools/voice/scripts/voice.mjs bg --ref "<参考音目录>/voice.wav" --text "台词" --out "<输出目录>/out.wav"
node ~/.agents/tools/voice/scripts/voice.mjs batch "<任务清单>.json" --skip-existing
node ~/.agents/tools/voice/scripts/voice.mjs asr --file "<待转写音频>.wav" --json "<转写结果>.json"
node ~/.agents/tools/voice/scripts/voice.mjs analyze --file "<输出目录>/out.wav" --text "台词"
node ~/.agents/tools/voice/scripts/voice.mjs refs --config "<参考音配置>.json"
node ~/.agents/tools/voice/scripts/voice.mjs stop
node ~/.agents/tools/voice/scripts/voice.mjs start
```

- 单句兼容入口：[tts.mjs](../../tools/voice/scripts/tts.mjs)；批量：[batch_tts.mjs](../../tools/voice/scripts/batch_tts.mjs)，任务数组字段 `out/ref/text/vec`，支持 `--skip-existing/--force/--watch-gpu`。
- **转写路由**：远程推理节点可达时优先走其语音转文本服务（主机见配置键 `peers.compute.host`），不可达或纯本机环境回退 `voice.mjs asr` / [asr_transcribe.py](../../tools/voice/scripts/asr_transcribe.py)。调用方式与开关见本技能末节。
- 参考音配置与选段用 [build_refs.py](../../tools/voice/scripts/build_refs.py)；指标用 [audio_analyze.py](../../tools/voice/scripts/audio_analyze.py)；显存记录用 [watch_gpu.mjs](../../tools/voice/scripts/watch_gpu.mjs)。各入口支持 `--help`。
- 参考音注册表 `refs.json` 是**本机私有数据（含本机角色与路径，不进共享仓库）**：共享仓库只带结构模板 [refs.example.json](../../tools/voice/scripts/refs.example.json)，首次使用把它复制为同目录 `refs.json`，再填本机真实角色名、参考音目录与文件名。`refs.json` 缺失时 `loadRefs()` 会退回模板并提示，不会崩；按角色取参考音前先核对 `refs_dir` 与角色级 `dir`。`chars` 查登记，显式 `--ref` 可覆盖。不要把当前项目角色视为通用默认。

## 操作与验收

1. 读项目配音规范，按语境选同角色干净参考音，通常 20–30s，情绪匹配优先，不硬凑时长。
2. 从原文复制正文，移除舞台指示；批量构造任务数组，保持台词和输出映射可追溯。
3. 生成前查所选服务与已有输出；本机路线再查 worker 和真实空闲显存。后台轮询输出及任务状态，文件出现后检查完整性；远端结果经过 WAV 校验后原子保存。
4. 试听核对漏字、音色、情绪与语境；ASR 标签和音高/起伏/语速指标仅作辅助证据，不能代替试听。
5. 8 维为 `happy/angry/sad/fear/disgust/depressed/surprise/calm`；单维 0–1.4、总和 ≤1.5 作为当前调参起点，音色保持需实听确认。

## 路由与生命周期

- 所有单句/后台/批量统一经过 [TTS 路由](../../tools/voice/scripts/lib/tts-router.mjs)。同一时刻只运行一个批量客户端，单句串行；远端提交后超时或断连保留 eventId，批次停止，不自动切本机重复生成。
- 远端 API 不经过该平台后端的跨引擎 GPU 租约，不保证与其它客户端互斥；不自行卸载、重启远端模型。`start/stop` 仅管理本机 worker，已停止的本机不因远端故障自动启用。以下端口和显存约束仅针对本机回退。
- worker 独占 `127.0.0.1:8731`（`TTS_SINGLETON_PORT` 可覆盖）；端口占用、ready 存活或 loading 心跳有效时只等待，不重复启动。
- 核心当前默认启动空闲显存门槛 **6500MB**（`TTS_MIN_START_FREE_MB`）；就绪等待 360s，生成等待 300s。超时先查原任务、日志和加载状态，不据此强杀或重复提交。
- 状态默认 `~/.codex/tmp/tts_direct`：`loading.json/ready.json/worker.log/queue`；任务错误为 `<id>.job.err`。保留句后缓存释放、自愈、显存护栏和默认 600s 空闲退出。
- 停止先退出批量客户端并释放锁，再 `stop`；该命令写 `disabled` 阻止残留客户端自动拉起。核对进程退出与显存回落；加载中也应检查端口、心跳和日志。
- 恢复本机前确认无残留批次，再 `start`（仅清除停止标记，下次生成才加载）；新批次不自动清除本机停止标记。只在确认锁中 PID 已死后处理残留锁。
- 修改生命周期代码后跑 [singleton 回归](../../tools/voice/scripts/tests/singleton-guard.test.mjs)；该测试使用假 worker，不加载模型。

## 实现环境与资料

- 模型目录只认配置键 `models.indextts2.latest`（环境变量 `INDEXTTS2_MODEL_DIR`；`INDEXTTS2_DIR` 在注册表里属于安装根键 `models.indextts2.home`，不是模型目录，别再拿它当模型目录用）；直调 Python 取配置键 `models.indextts2.python`，缺省回退 `models.indextts2.v250911` 下的 `walkingwithai/python.exe`（本机取值见 `~/.agents/config/local.json`）。
- ASR/分析/参考构建沿用 PATH 的 `python`；ASR 模型按 `ASR_MODEL_DIR` → 配置键 `models.sensevoice-small` 取值（本机取值见 `~/.agents/config/local.json`），设备自动 CUDA/CPU（要固定就设配置键 `runtime.asr-device`，环境变量 `ASR_DEVICE`）。缺依赖或模型先报告，不自动安装/下载。
- 参考裁剪补丁默认前 30s 的实际行为随本地模型代码变化，核对 `INDEXTTS2_MAX_REF_SECONDS`；Gradio 回退 [tts-core.mjs](../../tools/voice/scripts/lib/tts-core.mjs) 保留，使用前核对其 Python、`GRADIO_CLIENT_DIR` 与 localhost 代理旁路。
- [API 参数与诊断](../../knowledge/知识库/内容制作类/IndexTTS2-API参数与诊断.md)；默认以当前代码与配置为准（远程推理节点优先，不可达回退本机）。
- [参考音工程](../../knowledge/知识库/内容制作类/参考音工程.md) · [念法设计](../../knowledge/知识库/内容制作类/念法设计.md) · [显存预算](../../knowledge/知识库/运维类/显存预算与归因纪律.md) · [配音指导](../voice-direction/SKILL.md)。

## 参考资料

- [IndexTTS2 接口参考](../../knowledge/知识库/内容制作类/IndexTTS2接口参考.md)：`/tts` 18 个位置参数的固定顺序、向量注入写法、常见失败分支
- [语音语境配方库](../../knowledge/知识库/内容制作类/语音语境配方库.md)：按角色与场景选参考音、定情绪语境
- [情绪调色表](../../knowledge/知识库/内容制作类/情绪调色表.md)：八维情绪向量与参考音的配合经验
- [参考音频与情绪制作记录](../../knowledge/知识库/内容制作类/参考音频与情绪制作记录.md)：参考音规格与制作流程原始记录
- [语音排障清单](../../knowledge/知识库/内容制作类/语音排障清单.md)：远程直连排障顺序，本地 worker 默认禁用

原 `voice` 技能已于 2026-10-21 拆分为本技能（调用与批量生产）与 `voice-direction`（情绪方向），实现层不再保留旧入口。

## 投递（QQ 语音条）

把生成的音频作为**语音条**（非文件卡片）发给 QQ：本机需已用 dsh-im 接入 QQ 官方 bot；NapCat 协议端与频道场景不适用。

```powershell
node "$env:USERPROFILE/.agents/tools/voice/scripts/qq-voice-send.mjs" <wav> [--openid <openid>] [--dry]
```

默认发 owner；不确定接收方先 `--dry`。三条硬约束：

1. **`file_info` 拿不到 `messageId` 就不重发**：接口返回了 `file_info` 但没有 `messageId` 属结果不确定，重发会造成重复投递；失败如实说，不假装发过。
2. **富媒体有日额度**：连续失败先查额度，不要当网络抖动反复重试。
3. **凭据每次现读、不缓存**：从 `~/.dsh/.credentials.yaml` 现读进内存，不落日志、不写盘。
## 配音之前先体检文本

模型读的是字面，不是你的意思。有些字它读不出来、有些搭配它会读糊，等生成完再靠 ASR 发现，就得返工。所以开配之前先扫一遍稿子。

**一、汉字数字只用「零」不用「〇」。**
「二〇一三」这种写法模型读不出来，会糊成「耶森」「基森」「苦马某年」；改成「二零一三」当场就读对。年份、编号、页码一律写「二零一三」「二零一零」。

**二、专名逐个对一遍。**
译名、地名、机构名、法案名等低频专名是读错的重灾区——开配前先确认写法，能换成常见好读译名就换，不能换的在配完后作为重点复核项逐个听/对。

**三、生僻搭配考虑改写。**
「退回了事」「借读费」这类词，模型容易吞音或换字。意思不变的前提下改成更口语的说法：「退回就算了」。

**四、数字后面跟量词。**
「148 名」「六千 人」比孤零零的「148」好读。阿拉伯数字和汉字数字不要混着写。

**五、过长句子按气息与语义边界切分。**
旁白解说中单句过长（例如连续十多秒无停顿）容易导致气息发虚或尾段吞字，宜在语义边界切开；但角色情绪独白或刻意设计的连珠炮台词以表演连贯性为准，不机械按秒数硬拆。

这五条做完再进配音，能省掉大半返工。

## 转写：默认走已配置的远程推理节点，关闭内置纠错

### 走哪条路

**远程推理节点可达时优先用其语音转文本服务**：主机取配置键 `peers.compute.host`（访问前核对目标、端口与授权；Gradio `transcribe` 服务端口与契约以本机配置及对应接口文档为准，不在本技能写死 IP 与端口；涉及私密、不可上传到远程节点的音频则直接走本机 `voice.mjs asr`）。

调用三步：`POST /gradio_api/upload` 传文件拿远端路径 → `POST /gradio_api/call/transcribe` 拿 event_id → `GET /gradio_api/call/transcribe/<event_id>` 读事件流。

语言参数传中文名 `中文`（选项是 `自动识别 / 中文 / 粤语 / 英语 / 日语 / 韩语`），传 `zh` 会被拒。

**不可达时回退本机**：`voice.mjs asr --file <音频> --json <结果>` 单条，`asr_transcribe.py <音频...> --json <结果>` 批量，模型读配置键 `models.sensevoice-small`。`status` 报 `local.ready: false` 是探测误报，先发一条真请求再判断。

### 三个开关全部关掉

`use_punc`、`use_correct`、`deepseek_enabled` 一律 false。服务端挂着 Qwen 做标点补全和错别字纠正，开了它会把原始转写的错误抹平——而你要看的恰恰是它原始听成了什么。

### 转写结果只到同音字级别

SenseVoice 给的是**音**，不是**词**。它只能保证同音字写对，写不对同义词：「制宪」听成「至县」、「诉贝尔」听成「素贝尔」、「合宪」听成「河县」、「席位」听成「席胃」。

所以**不能拿转写结果直接当文本用，也不能因为转写不通就判配音读错了**。正确的做法是：

1. 把转写和原文并排看，判断差异是「同音误听」还是「真读错」
2. 疑似同音误听 → 大概率是 ASR 没识别出词形（关键词处快速试听一眼即可放行）
3. 声母韵母明显对不上（「了事」听成「了趁」、「算进」听成「钻进」）或整词缺失 → 回听原音确认，属真读错/吞字则定点补配
4. 专有名词、术语、数字与生僻搭配一律对照原文回听核实，不单凭 ASR 字面定罪或放行

判断词汇对错要靠语境，不能靠相似度。相似度只用来排序，不用来定罪。

### 配音读错了怎么补

只定点补配出错的那一句，不整集重配：可单句多出几个候选版本（如 2–3 版参考起点）并各自转写试听，取关键词与语气都对的那版替换 wav。若连续重抽仍读错同一处，说明是文本字面搭配让模型拗口，微调口语写法通常比继续盲抽有效。
