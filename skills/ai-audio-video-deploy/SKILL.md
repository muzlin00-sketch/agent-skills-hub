---
name: ai-audio-video-deploy
description: 在本地 Windows、WSL2 与 NVIDIA GPU 环境中规划和部署 AI 音乐、视频音效模型；用于独立环境配置、小样验证、节拍分析、分轨混音与验收。
scope: work
---

# AI 音乐与视频音效本地部署

1. 记录输入时长、FPS、分辨率、音轨和目标；保留原始媒体，处理结果写独立项目目录。
2. 核对实际操作系统、GPU/显存、磁盘、已有 Python/WSL 环境。先做与任务相关的环境检查，不把历史部署成功视为当前服务就绪；安装与下载按本次任务授权执行。
3. 本机历史部署根为配置键 `deploys.ai-audio-video`（取值 `node ~/.agents/tools/lib/tool-paths.mjs get deploys.ai-audio-video`，实际路径写在本机配置 `~/.agents/config/local.json`；WSL 侧按挂载点换算成 `/mnt/<盘>/...`）；先验证路径，再按项目配置或用户路径覆盖。WSL venv、源码编译和依赖缓存优先放 Linux ext4，权重与交付可放挂载盘；按实际挂载点转换路径。
4. 根据任务评估 ACE-Step（音乐）、MMAudio（视频条件音效）、FoleyCrafter（事件音效）或 Stable Audio Open（短音效）。这是候选分工，模型安装、片长和设备能力以当前实现为准，不要求全部部署。
5. 各模型独立环境，记录仓库/权重/依赖版本；显存紧张时串行运行、低 batch、分段或使用模型支持的 offload。先生成该版本支持的短样，再检查可解码、长度、噪声、语义和同步，随后扩大处理。
6. 分别保存 music、ambience、foley 等分轨；用实际音频分析 BPM/拍点，再混音并按需要对白 ducking。按项目需要保存输入、工作文件、分轨、混音、交付和运行日志。
7. 导出保持目标分辨率与帧率，核对容器、音频长度、峰值并试听完整成片；记录版本、命令、参数、耗时、输出和失败原因。文件生成、拍点分析或峰值正常不能证明主观质量通过。

WSL/GPU 不可用时先做媒体分析与时间线；根据证据修复环境或选可用路线。OOM 时按占用归因降低负载，不保证某一模型必能兜底。同步音效不理想时可改事件级音效或素材库，保留各版本与缺口。

本机部署记录位于 `deploys.ai-audio-video` 下的 `docs/DEPLOYMENT.md`（部署根取配置键 `deploys.ai-audio-video`，实际路径写在本机配置 `~/.agents/config/local.json`；项目记录，先验证存在后读取）；其中 ACE-Step/MMAudio 的历史小样、未部署 Foley 与网络设置不直接作为当前事实或联网授权。
