---
name: twelveai-video-method
description: 通过仓内 12AI 异步任务封装调用脚本允许的云端视频型号，并续查已提交任务。
scope: work
---

# 12AI 云端视频调用

脚本入口为 `../../scripts/ai12_video_call.mjs`。平台协议是 `POST /v1/task/submit`，以 `{model,input}` 提交，再通过 `GET /v1/task/{id}` 查询；与 GRS 的接口和 payload 不同。

## 何时使用

需要 12AI 支持的参考素材组合或型号，且当前账号可用时考虑此路径。常见情况包括参考视频输入，或 GRS 没有对应档位。选择前把[视频模型能力目录](../../../../knowledge/知识库/内容制作类/视频模型能力目录.md)中的原生型号与脚本接受的名称逐项核对。

能力目录登记的是厂商或平台披露的产品能力。此脚本只接受 `CONFIG.models` 中列出的 ID，并对 `online: false` 项在本地拒绝提交。`--status` 会检查 `/v1/models`，但脚本静态标记与动态目录并非同一来源。需要启用新的名字时，先修改静态表并验证对应 payload，而不是假设可以透传未知型号。例子是目录中的 `kling-4.0` 当前未列入此脚本，所以直接以 `-m kling-4.0` 会被拒绝。

## 前置与关键参数

- 凭据由 `AI12_API_KEY`、凭据库或配置的 runtime env 解析。
- 本地参考文件会转为 data URI；也接受 URL、data URI 与纯 base64。提交前注意请求体规模，较大的参考素材可使用可访问 URL。
- 脚本内提示词上限默认 5000 字符，可用 `AI12_VIDEO_PROMPT_MAX` 覆盖。需留出余量。
- `--list-models` 只列静态配置，`--status` 才访问平台 `/v1/models`。联网探测会访问外部服务并使用账号凭据，只在任务授权与通道授权范围内执行。成功的小样仍是判断账号实际能否生成的证据。

## 调用

```powershell
node <video-gen-agent>/scripts/ai12_video_call.mjs --help
node <video-gen-agent>/scripts/ai12_video_call.mjs --list-models
node <video-gen-agent>/scripts/ai12_video_call.mjs --status
node <video-gen-agent>/scripts/ai12_video_call.mjs -m MiniMax-H3 -L 5 -z 768P -r 16:9 -f prompt.txt -i first.png --json
node <video-gen-agent>/scripts/ai12_video_call.mjs --query <taskId>
```

`--dry-run` 可预览 payload，不提交生成任务。其他型号的参数以脚本表及 `--help` 为准。

## 续查与排障

成功提交后会在输出目录写入 pending JSON。拿到 `taskId` 后即使本地轮询中断，也可用 `--query` 续查并下载。不要以新的生成请求代替续查。业务终态看响应中的 `status`，`phase` 只用于展示阶段，进度变化不适合用来计算 ETA。

遇到静态型号表拒绝、当前账号无可用通道或平台错误，分别核对本地 `CONFIG.models`、授权状态和服务响应。不要把平台型号目录的存在等同于当前账号可调用。

## 边界与模型知识

脚本及静态型号表随实现更新。实现快照中的 12AI 型号与官方能力目录登记可能不一致，能力/规格以[视频模型能力目录](../../../../knowledge/知识库/内容制作类/视频模型能力目录.md)为索引，实际提交命名与字段以当前脚本为准。通道实测和续查细节见[video-gen-agent 详细操作](../../../../knowledge/知识库/内容制作类/video-gen-agent-详细操作.md)。
