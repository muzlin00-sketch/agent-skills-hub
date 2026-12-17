---
name: grs-h3-method
description: 通过仓内 GRS H3 异步封装生成视频，适用于当前 GRS 接口和脚本实际支持的型号及参考素材类型。
scope: work
---

# GRS H3 云端调用

使用 [GRS 通道](../../../../knowledge/知识库/内容制作类/视频模型能力目录.md)提供的实现版本信息，脚本入口为 `../../scripts/grs_h3_call.mjs`。

## 何时使用

当任务适合 H3，且账号可用 GRS 通道时使用。当前脚本 `CONFIG.models` 只登记 `minimax-h3`。这与官方模型目录中的产品名称及其它平台的大小写命名并不相同。GRS 封装只构造 `images` 和 `audios`，没有参考视频参数。

## 前置与关键参数

- 凭据由 `GRS_API_KEY`、凭据库或配置的 runtime env 解析。不要在命令行、提示词文件或共享资料里写入密钥。
- 脚本把本地参考图和音频转为 data URI，URL 原样提交。
- 提示词硬限制的实测口径为小于 10000 字符，建议留余量。型号参数、分辨率及时长要以脚本 `--help`、`--list-models` 和当前平台结果为准。
- 脚本 `--list-models` 是静态配置，不代表账号当前开通。该实现没有 `--status`。

## 调用

```powershell
node <video-gen-agent>/scripts/grs_h3_call.mjs --help
node <video-gen-agent>/scripts/grs_h3_call.mjs --list-models
node <video-gen-agent>/scripts/grs_h3_call.mjs -L 5 -z 480p -r portrait -f prompt.txt --json
node <video-gen-agent>/scripts/grs_h3_call.mjs --query <taskId>
```

协议由脚本实现为 `POST /v1/api/generate`，请求使用 `replyType: async`，结果通过 `GET /v1/api/result?id=<taskId>` 轮询。

## 续查与排障

提交后脚本将 `taskId` 写入 `outputs.video` 下的 pending JSON。超时或本地中断时从该文件取任务号，使用 `--query` 续查。避免在未核对原任务终态前重新提交，以免重复计费。`failed` 或 `violation` 是服务端终态，先看返回错误和脚本日志，再决定是否修正素材或请求。

## 边界

平台目录登记的其他 H3 变体、Kling、Seedance 等，均不因官方能力存在而自动进入此封装。当前 GRS 脚本只允许 `minimax-h3`。详细规格及历史实测见[视频模型能力目录](../../../../knowledge/知识库/内容制作类/视频模型能力目录.md)和[详细操作](../../../../knowledge/知识库/内容制作类/video-gen-agent-详细操作.md)。
