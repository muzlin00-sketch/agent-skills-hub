---
name: local-comfyui-h3-method
description: 使用本机 ComfyUI 的 MiniMax H3 工作流生成 I2V 视频，需要本机服务、权重与资源满足条件。
scope: work
---

# 本机 ComfyUI H3 调用

调用脚本 `../../scripts/h3_call.mjs` 通过 ComfyUI HTTP API 提交队列任务，并读取 `/history/<prompt_id>` 等待结果。与云端按秒传时长不同，本机 `-L/--length` 的单位是帧。

## 何时使用与前置条件

适用于需要本机采样控制、默认 H3 图生视频或提交完整自定义工作流的任务。需要 ComfyUI 运行正常、配置 `tools.comfyui.root` 和 `outputs.video`，且权重与插件已安装。当前脚本的默认工作流是 I2V；它没有内建的通用文本生成、首尾帧或参考视频协议。自定义工作流需由调用者提供完整 JSON，不能只靠 `--model` 切换任务形态。

执行前先确认服务与资源状态。脚本的 `--status` 仅访问 ComfyUI 本地 `/system_stats`，不会检查所有必需权重。路径通过 `tools.comfyui.*` 与 `outputs.video` 配置解析，避免在共享正文写机器目录。

## 关键参数与命令

```powershell
node <video-gen-agent>/scripts/h3_call.mjs --help
node <video-gen-agent>/scripts/h3_call.mjs --status
node <video-gen-agent>/scripts/h3_call.mjs -i first.png --prompt-file prompt.txt -W 480 -H 608 -L 124 -s 20 --seed 123 --json
node <video-gen-agent>/scripts/h3_call.mjs -f workflow.json --json
```

默认提示词可由 `--prompt-file` 读取 UTF-8。参数包含画布宽高、帧数、采样步数、seed、sampler、scheduler 与模型文件名。`--mem-chunks N` 在 `N>1` 时启用脚本中对应的前馈分块节点，可能降低峰值显存并增加采样耗时。数值作为当前实现参数，按目标画幅、片段长度和资源状态选择。

## 续查与排障

脚本提交后会打印 ComfyUI `prompt_id`，持续通过 `/history/<prompt_id>` 轮询。本机实现没有 `--query` 或 pending JSON 机制。若脚本因等待超时退出，先确认 ComfyUI 队列和该 `prompt_id` 的历史状态，再从 ComfyUI 的输出目录检查实际文件；不要因为调用进程退出就重复投递。

连接失败时检查 `--status`、配置端口与 ComfyUI 运行状态。权重找不到时对照实际文件名及 `tools.comfyui.root` 派生目录。显存或系统内存不足时缩短片段、降低尺寸或调整分块，查[视频生成参数](../../../../knowledge/知识库/内容制作类/视频生成参数.md)和[显存预算](../../../../knowledge/知识库/运维类/显存预算与归因纪律.md)。

## 模型知识与边界

官方 H3 型号能力见[视频模型能力目录](../../../../knowledge/知识库/内容制作类/视频模型能力目录.md)。本机开放权重、采样基线和性能历史见[视频生成参数](../../../../knowledge/知识库/内容制作类/视频生成参数.md)。当前本机可用性须按配置、服务与权重实况判断；其他主机有不同条件时可采用不同路线。视频超分按[视频超分与成品归档](../../../../knowledge/知识库/内容制作类/视频超分与成品归档.md)核对，现有证据不支持把 FlashVSR 权重视为已安装。
